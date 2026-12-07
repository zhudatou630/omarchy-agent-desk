import { readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CdpClient } from "./cdp.ts";
import type { ActionResult } from "../shared/protocol.ts";
import { ensureDir, sanitizeFilename, sleep } from "../shared/util.ts";

interface KeySpec {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  text?: string;
}

const KEY_MAP: Record<string, KeySpec> = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  Home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  End: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
};

export async function getPageMeta(
  cdp: CdpClient,
  sessionId: string,
): Promise<{ url: string; title: string }> {
  try {
    const res = await cdp.send<{ result?: { value?: { url: string; title: string } } }>(
      "Runtime.evaluate",
      {
        expression: `({ url: location.href, title: document.title || '' })`,
        returnByValue: true,
      },
      sessionId,
      5000,
    );
    return res.result?.value || { url: "", title: "" };
  } catch {
    return { url: "", title: "" };
  }
}

const PASSTHROUGH_SCHEMES = /^(about|data|blob|javascript|file|chrome|chrome-extension|view-source|mailto):/i;

/**
 * Add a scheme to bare inputs: local hosts (localhost, *.localhost, IPv4, [IPv6]) get http://,
 * everything else https://. Note "localhost:3000" looks like a scheme to a naive regex.
 */
export function normalizeUrl(input: string): string {
  const url = input.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url) || PASSTHROUGH_SCHEMES.test(url)) return url;
  const host = (url.startsWith("[") ? url.slice(0, url.indexOf("]") + 1) : url.split(/[/:?#]/, 1)[0]).toLowerCase();
  const isLocal =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(host) ||
    host.startsWith("[");
  return `${isLocal ? "http" : "https"}://${url}`;
}

export async function navigatePage(
  cdp: CdpClient,
  sessionId: string,
  tabId: string,
  url: string,
  waitMs = 15_000,
): Promise<ActionResult> {
  const normalizedUrl = normalizeUrl(url);

  // Only count load events that arrive after Page.navigate answered, so a late event from the
  // previous document cannot mark the new one as loaded.
  let navigated = false;
  let loaded = false;
  const off = cdp.onEvent((ev) => {
    if (navigated && ev.sessionId === sessionId && ev.method === "Page.loadEventFired") {
      loaded = true;
    }
  });

  try {
    const nav = await cdp.send<{ errorText?: string; loaderId?: string }>(
      "Page.navigate",
      { url: normalizedUrl },
      sessionId,
      waitMs,
    );
    if (nav.errorText) {
      const meta = await getPageMeta(cdp, sessionId);
      return {
        outcome: "refused",
        tabId,
        ...meta,
        code: "NAVIGATION_FAILED",
        detail: nav.errorText,
      };
    }

    navigated = true;
    // Same-document navigations (e.g. #hash changes) have no loaderId and fire no load event.
    const deadline = nav.loaderId ? Date.now() + Math.min(waitMs, 10_000) : 0;
    while (!loaded && Date.now() < deadline) {
      await sleep(100);
    }
    await sleep(150);

    const meta = await getPageMeta(cdp, sessionId);
    return { outcome: "delivered", tabId, ...meta };
  } finally {
    off();
  }
}

async function resolveObjectId(
  cdp: CdpClient,
  sessionId: string,
  backendNodeId: number,
): Promise<string | null> {
  try {
    const res = await cdp.send<{ object?: { objectId?: string } }>(
      "DOM.resolveNode",
      { backendNodeId },
      sessionId,
      5000,
    );
    return res.object?.objectId ?? null;
  } catch {
    return null;
  }
}

interface ElementGeom {
  ok: boolean;
  reason?: string;
  coveredBy?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

async function scrollAndMeasure(
  cdp: CdpClient,
  sessionId: string,
  objectId: string,
): Promise<ElementGeom> {
  const res = await cdp.send<{ result?: { value?: ElementGeom } }>(
    "Runtime.callFunctionOn",
    {
      objectId,
      returnByValue: true,
      functionDeclaration: `function() {
        const el = this;
        if (!el || !el.isConnected) return { ok: false, reason: 'DETACHED' };
        if (typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        }
        const r = el.getBoundingClientRect();
        if (!r || r.width <= 0 || r.height <= 0) return { ok: false, reason: 'NOT_VISIBLE' };
        const x = Math.max(1, Math.min(window.innerWidth - 1, r.left + r.width / 2));
        const y = Math.max(1, Math.min(window.innerHeight - 1, r.top + r.height / 2));
        // Hit-test in el's own (shadow) root and compare through shadow boundaries; a plain
        // document.elementFromPoint returns the shadow host and would report web components as covered.
        const root = el.getRootNode();
        const hit = (typeof root.elementFromPoint === 'function' ? root : document).elementFromPoint(x, y);
        const composedContains = (outer, inner) => {
          for (let n = inner; n; n = n.parentNode || n.host) if (n === outer) return true;
          return false;
        };
        if (hit && !composedContains(el, hit) && !composedContains(hit, el)) {
          const label = hit.tagName.toLowerCase() + (hit.id ? '#' + hit.id : '') +
            (typeof hit.className === 'string' && hit.className ? '.' + hit.className.trim().split(/\\s+/).slice(0, 2).join('.') : '');
          return { ok: false, reason: 'COVERED', coveredBy: label, x, y, width: r.width, height: r.height };
        }
        return { ok: true, x, y, width: r.width, height: r.height };
      }`,
    },
    sessionId,
    5000,
  );
  return res.result?.value || { ok: false, reason: "MEASURE_FAILED" };
}

async function ensureTargetActive(cdp: CdpClient, targetId?: string): Promise<void> {
  if (!targetId) return;
  await cdp.send("Target.activateTarget", { targetId }, undefined, 3000).catch(() => {});
}

export async function clickNode(
  cdp: CdpClient,
  sessionId: string,
  tabId: string,
  backendNodeId: number,
  opts: { targetId?: string; button?: "left" | "right" | "middle"; clickCount?: number; force?: boolean } = {},
): Promise<ActionResult> {
  await ensureTargetActive(cdp, opts.targetId);
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId, 2000).catch(() => {});
  const objectId = await resolveObjectId(cdp, sessionId, backendNodeId);
  if (!objectId) {
    const meta = await getPageMeta(cdp, sessionId);
    return {
      outcome: "refused",
      tabId,
      ...meta,
      code: "STALE_REF",
      detail: "Element is no longer in the DOM; run snapshot again.",
    };
  }

  const geom = await scrollAndMeasure(cdp, sessionId, objectId);
  if (!geom.ok && !(opts.force && geom.reason === "COVERED" && geom.x !== undefined && geom.y !== undefined)) {
    const meta = await getPageMeta(cdp, sessionId);
    return {
      outcome: "refused",
      tabId,
      ...meta,
      code: geom.reason || "NOT_INTERACTABLE",
      detail: geom.coveredBy
        ? `Target is covered by ${geom.coveredBy}. Dismiss overlay, scroll, or pass force: true.`
        : `Target is not clickable (${geom.reason}).`,
    };
  }

  const x = Math.round(geom.x!);
  const y = Math.round(geom.y!);
  const button = opts.button || "left";
  const clickCount = opts.clickCount || 1;

  const buttonsMask = button === "right" ? 2 : button === "middle" ? 4 : 1;
  const probeDomFallback = button === "left" && clickCount === 1;
  if (probeDomFallback) {
    await cdp.send(
      "Runtime.evaluate",
      {
        expression: `(() => {
          if (window.__deskClickHandler) window.removeEventListener('click', window.__deskClickHandler, true);
          window.__deskClickSeen = false;
          window.__deskClickHandler = (e) => { if (e && e.isTrusted) window.__deskClickSeen = true; };
          window.addEventListener('click', window.__deskClickHandler, true);
        })()`,
      },
      sessionId,
      2000,
    ).catch(() => {});
  }

  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sessionId);
  for (let i = 1; i <= clickCount; i++) {
    await cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x, y, button, buttons: buttonsMask, clickCount: i },
      sessionId,
    );
    await sleep(25);
    await cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mouseReleased", x, y, button, buttons: 0, clickCount: i },
      sessionId,
    );
  }

  let via: "cdp" | "dom" = "cdp";
  if (probeDomFallback) {
    // If Chromium/Wayland dropped the synthetic mouse input (no trusted click observed while
    // the element is still connected), fall back to el.click() without risking double-clicks.
    const check = await cdp.send<{ result?: { value?: { seen: boolean; fallback: boolean } } }>(
      "Runtime.callFunctionOn",
      {
        objectId,
        returnByValue: true,
        functionDeclaration: `function() {
          if (window.__deskClickHandler) {
            window.removeEventListener('click', window.__deskClickHandler, true);
            delete window.__deskClickHandler;
          }
          const seen = Boolean(window.__deskClickSeen);
          delete window.__deskClickSeen;
          if (!seen && this && this.isConnected && typeof this.click === 'function') {
            this.click();
            return { seen: false, fallback: true };
          }
          return { seen, fallback: false };
        }`,
      },
      sessionId,
      3000,
    ).catch(() => null);
    if (check?.result?.value?.fallback) {
      via = "dom";
    }
  }
  await sleep(100);

  const meta = await getPageMeta(cdp, sessionId);
  return { outcome: "delivered", tabId, ...meta, data: via === "dom" ? { x, y, via } : { x, y } };
}

export async function hoverNode(
  cdp: CdpClient,
  sessionId: string,
  tabId: string,
  backendNodeId: number,
  opts: { targetId?: string } = {},
): Promise<ActionResult> {
  await ensureTargetActive(cdp, opts.targetId);
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId, 2000).catch(() => {});
  const objectId = await resolveObjectId(cdp, sessionId, backendNodeId);
  if (!objectId) {
    const meta = await getPageMeta(cdp, sessionId);
    return { outcome: "refused", tabId, ...meta, code: "STALE_REF", detail: "Element detached; re-snapshot." };
  }
  const geom = await scrollAndMeasure(cdp, sessionId, objectId);
  if (geom.x === undefined || geom.y === undefined) {
    const meta = await getPageMeta(cdp, sessionId);
    return { outcome: "refused", tabId, ...meta, code: geom.reason || "NOT_VISIBLE" };
  }
  await cdp.send(
    "Input.dispatchMouseEvent",
    { type: "mouseMoved", x: Math.round(geom.x), y: Math.round(geom.y) },
    sessionId,
  );
  const meta = await getPageMeta(cdp, sessionId);
  return { outcome: "delivered", tabId, ...meta, data: { x: Math.round(geom.x), y: Math.round(geom.y) } };
}

export async function fillNode(
  cdp: CdpClient,
  sessionId: string,
  tabId: string,
  backendNodeId: number,
  text: string,
  opts: { targetId?: string; clear?: boolean; submit?: boolean } = {},
): Promise<ActionResult> {
  await ensureTargetActive(cdp, opts.targetId);
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId, 2000).catch(() => {});
  const objectId = await resolveObjectId(cdp, sessionId, backendNodeId);
  if (!objectId) {
    const meta = await getPageMeta(cdp, sessionId);
    return { outcome: "refused", tabId, ...meta, code: "STALE_REF", detail: "Element detached; re-snapshot." };
  }

  const clear = opts.clear !== false;
  const prep = await cdp.send<{ result?: { value?: { ok: boolean; reason?: string } } }>(
    "Runtime.callFunctionOn",
    {
      objectId,
      returnByValue: true,
      arguments: [{ value: clear }],
      functionDeclaration: `function(shouldClear) {
        const el = this;
        if (!el || !el.isConnected) return { ok: false, reason: 'DETACHED' };
        if (el.disabled) return { ok: false, reason: 'DISABLED' };
        if (!el.isContentEditable && !('value' in el)) return { ok: false, reason: 'NOT_FILLABLE' };
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        el.focus();
        if (shouldClear) {
          if (el.isContentEditable) {
            document.execCommand('selectAll', false);
            document.execCommand('delete', false);
          } else if ('value' in el) {
            const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(el, '');
            else el.value = '';
            el.dispatchEvent(new Event('input', { bubbles: true }));
          }
        }
        return { ok: true };
      }`,
    },
    sessionId,
    5000,
  );

  if (!prep.result?.value?.ok) {
    const meta = await getPageMeta(cdp, sessionId);
    return {
      outcome: "refused",
      tabId,
      ...meta,
      code: prep.result?.value?.reason || "FOCUS_FAILED",
      detail: `Cannot fill target (${prep.result?.value?.reason || "unknown"})`,
    };
  }

  // CDP Input.insertText supports full Unicode/Chinese cleanly and emits native input events.
  // If the Wayland surface is unmapped and insertText didn't commit to a standard input/textarea,
  // fall back to native value setter + InputEvent so React/Vue/vanilla forms still receive the text.
  if (text.length > 0) {
    await cdp.send("Input.insertText", { text }, sessionId);
    const verify = await cdp.send<{ result?: { value?: { ok: boolean; value?: string } } }>(
      "Runtime.callFunctionOn",
      {
        objectId,
        returnByValue: true,
        arguments: [{ value: text }, { value: clear }],
        functionDeclaration: `function(val, wasCleared) {
          const el = this;
          if (!el.isContentEditable && 'value' in el) {
            const matches = wasCleared ? el.value === val : el.value.endsWith(val);
            if (!matches) {
              const nextVal = wasCleared ? val : (el.value + val);
              const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
              if (setter) setter.call(el, nextVal);
              else el.value = nextVal;
              el.dispatchEvent(new InputEvent('input', { bubbles: true, data: val, inputType: 'insertText' }));
            }
            el.dispatchEvent(new Event('change', { bubbles: true }));
            const actual = String(el.value ?? '');
            return { ok: actual.length > 0, value: actual };
          }
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: true };
        }`,
      },
      sessionId,
      3000,
    ).catch(() => null);
    if (verify?.result?.value && !verify.result.value.ok) {
      const meta = await getPageMeta(cdp, sessionId);
      return {
        outcome: "refused",
        tabId,
        ...meta,
        code: "VALUE_MISMATCH",
        detail: `Input did not accept value (current value: ${JSON.stringify(verify.result.value.value ?? "")})`,
      };
    }
  } else {
    await cdp.send(
      "Runtime.callFunctionOn",
      {
        objectId,
        functionDeclaration: `function() { this.dispatchEvent(new Event('change', { bubbles: true })); }`,
      },
      sessionId,
      3000,
    ).catch(() => {});
  }

  if (opts.submit) {
    await pressKey(cdp, sessionId, tabId, "Enter", { targetId: opts.targetId });
  }

  const meta = await getPageMeta(cdp, sessionId);
  return { outcome: "delivered", tabId, ...meta };
}

export async function selectOptionNode(
  cdp: CdpClient,
  sessionId: string,
  tabId: string,
  backendNodeId: number,
  valueOrLabel: string,
): Promise<ActionResult> {
  const objectId = await resolveObjectId(cdp, sessionId, backendNodeId);
  if (!objectId) {
    const meta = await getPageMeta(cdp, sessionId);
    return { outcome: "refused", tabId, ...meta, code: "STALE_REF" };
  }

  const res = await cdp.send<{ result?: { value?: { ok: boolean; selected?: string; reason?: string } } }>(
    "Runtime.callFunctionOn",
    {
      objectId,
      returnByValue: true,
      arguments: [{ value: valueOrLabel }],
      functionDeclaration: `function(target) {
        const el = this;
        if (!el || el.tagName !== 'SELECT') return { ok: false, reason: 'NOT_SELECT' };
        const opts = Array.from(el.options || []);
        const match = opts.find(o => o.value === target || o.text.trim() === target);
        if (!match) return { ok: false, reason: 'OPTION_NOT_FOUND' };
        el.value = match.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, selected: match.value };
      }`,
    },
    sessionId,
    5000,
  );

  const meta = await getPageMeta(cdp, sessionId);
  if (!res.result?.value?.ok) {
    return { outcome: "refused", tabId, ...meta, code: res.result?.value?.reason || "SELECT_FAILED" };
  }
  return { outcome: "delivered", tabId, ...meta, data: { selected: res.result.value.selected } };
}

export async function pressKey(
  cdp: CdpClient,
  sessionId: string,
  tabId: string,
  chord: string,
  opts: { targetId?: string } = {},
): Promise<ActionResult> {
  await ensureTargetActive(cdp, opts.targetId);
  const parts = chord.split("+").map((p) => p.trim()).filter(Boolean);
  let modifiers = 0;
  let mainKey = parts[parts.length - 1] || chord;

  for (const mod of parts.slice(0, -1)) {
    const lower = mod.toLowerCase();
    if (lower === "alt") modifiers |= 1;
    else if (lower === "ctrl" || lower === "control") modifiers |= 2;
    else if (lower === "meta" || lower === "cmd" || lower === "super") modifiers |= 4;
    else if (lower === "shift") modifiers |= 8;
  }

  const mapped = KEY_MAP[mainKey];
  const key = mapped?.key ?? mainKey;
  const code = mapped?.code ?? (mainKey.length === 1 ? `Key${mainKey.toUpperCase()}` : mainKey);
  const vk = mapped?.windowsVirtualKeyCode ?? (mainKey.length === 1 ? mainKey.toUpperCase().charCodeAt(0) : 0);
  const text = modifiers === 0 ? (mapped?.text ?? (mainKey.length === 1 ? mainKey : undefined)) : undefined;

  await cdp.send(
    "Input.dispatchKeyEvent",
    {
      type: text ? "keyDown" : "rawKeyDown",
      modifiers,
      key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      ...(text ? { text, unmodifiedText: text } : {}),
    },
    sessionId,
  );
  await cdp.send(
    "Input.dispatchKeyEvent",
    {
      type: "keyUp",
      modifiers,
      key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
    },
    sessionId,
  );

  const meta = await getPageMeta(cdp, sessionId);
  return { outcome: "delivered", tabId, ...meta };
}

export async function typeText(
  cdp: CdpClient,
  sessionId: string,
  tabId: string,
  text: string,
  opts: { targetId?: string } = {},
): Promise<ActionResult> {
  await ensureTargetActive(cdp, opts.targetId);
  await cdp.send("Input.insertText", { text }, sessionId);
  const meta = await getPageMeta(cdp, sessionId);
  return { outcome: "delivered", tabId, ...meta };
}

export async function scrollPage(
  cdp: CdpClient,
  sessionId: string,
  tabId: string,
  opts: { deltaY?: number; deltaX?: number; backendNodeId?: number } = {},
): Promise<ActionResult> {
  if (opts.backendNodeId !== undefined) {
    const objectId = await resolveObjectId(cdp, sessionId, opts.backendNodeId);
    if (!objectId) {
      const meta = await getPageMeta(cdp, sessionId);
      return { outcome: "refused", tabId, ...meta, code: "STALE_REF" };
    }
    await cdp.send(
      "Runtime.callFunctionOn",
      {
        objectId,
        functionDeclaration: `function() { this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); }`,
      },
      sessionId,
    );
  } else {
    const dx = opts.deltaX ?? 0;
    const dy = opts.deltaY ?? 600;
    await cdp.send(
      "Runtime.evaluate",
      { expression: `window.scrollBy(${dx}, ${dy})` },
      sessionId,
    );
  }
  const meta = await getPageMeta(cdp, sessionId);
  return { outcome: "delivered", tabId, ...meta };
}

export async function evalPage(
  cdp: CdpClient,
  sessionId: string,
  tabId: string,
  expression: string,
): Promise<ActionResult> {
  const res = await cdp.send<{
    result?: { value?: unknown; description?: string; type?: string };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  }>(
    "Runtime.evaluate",
    {
      expression,
      awaitPromise: true,
      returnByValue: true,
    },
    sessionId,
    20_000,
  );

  const meta = await getPageMeta(cdp, sessionId);
  if (res.exceptionDetails) {
    return {
      outcome: "refused",
      tabId,
      ...meta,
      code: "EVAL_EXCEPTION",
      detail: res.exceptionDetails.exception?.description || res.exceptionDetails.text || "JS exception",
    };
  }
  return {
    outcome: "delivered",
    tabId,
    ...meta,
    data: res.result?.value !== undefined ? res.result.value : res.result?.description,
  };
}

export async function waitForCondition(
  cdp: CdpClient,
  sessionId: string,
  tabId: string,
  opts: {
    timeMs?: number;
    text?: string;
    urlContains?: string;
    selector?: string;
    timeoutMs?: number;
  },
): Promise<ActionResult> {
  const timeoutMs = Math.min(opts.timeoutMs ?? 15_000, 60_000);
  if (opts.timeMs && !opts.text && !opts.urlContains && !opts.selector) {
    await sleep(Math.min(opts.timeMs, 30_000));
    const meta = await getPageMeta(cdp, sessionId);
    return { outcome: "delivered", tabId, ...meta };
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const check = await cdp.send<{ result?: { value?: boolean }; exceptionDetails?: { exception?: { description?: string }; text?: string } }>(
      "Runtime.evaluate",
      {
        expression: `(() => {
          const textNeed = ${JSON.stringify(opts.text ?? null)};
          const urlNeed = ${JSON.stringify(opts.urlContains ?? null)};
          const selNeed = ${JSON.stringify(opts.selector ?? null)};
          if (urlNeed && !location.href.includes(urlNeed)) return false;
          if (selNeed && !document.querySelector(selNeed)) return false;
          if (textNeed && !(document.body?.innerText || '').includes(textNeed)) return false;
          return true;
        })()`,
        returnByValue: true,
      },
      sessionId,
      5000,
    );
    if (check.exceptionDetails) {
      // e.g. an invalid CSS selector: fail now instead of polling until the timeout.
      const meta = await getPageMeta(cdp, sessionId);
      return {
        outcome: "refused",
        tabId,
        ...meta,
        code: "WAIT_CONDITION_ERROR",
        detail: check.exceptionDetails.exception?.description || check.exceptionDetails.text || "Condition threw",
      };
    }
    if (check.result?.value === true) {
      const meta = await getPageMeta(cdp, sessionId);
      return { outcome: "delivered", tabId, ...meta };
    }
    await sleep(200);
  }

  const meta = await getPageMeta(cdp, sessionId);
  return {
    outcome: "refused",
    tabId,
    ...meta,
    code: "WAIT_TIMEOUT",
    detail: `Condition not met within ${timeoutMs}ms`,
  };
}

export async function captureScreenshot(
  cdp: CdpClient,
  sessionId: string,
  tabId: string,
  shotsDir: string,
  opts: { targetId?: string; outPath?: string; fullPage?: boolean; includeBase64?: boolean } = {},
): Promise<ActionResult & { path?: string; base64?: string }> {
  ensureDir(shotsDir, 0o700);
  if (opts.targetId) {
    // Activate tab inside Chrome so hidden Wayland compositor flushes fresh surface frames
    // without stealing Hyprland OS focus (suppressed by window rule).
    await cdp.send("Target.activateTarget", { targetId: opts.targetId }, undefined, 3000).catch(() => {});
    await sleep(80);
  }
  // captureBeyondViewport alone still captures only the viewport; full page needs an explicit clip.
  let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
  if (opts.fullPage) {
    const metrics = await cdp.send<{ cssContentSize?: { width: number; height: number } }>(
      "Page.getLayoutMetrics",
      {},
      sessionId,
      5000,
    );
    const size = metrics.cssContentSize;
    if (size && size.width > 0 && size.height > 0) {
      clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: 1 };
    }
  }
  const shotParams = {
    format: "png",
    fromSurface: true,
    captureBeyondViewport: Boolean(opts.fullPage),
    ...(clip ? { clip } : {}),
  };
  let res: { data: string };
  try {
    res = await cdp.send<{ data: string }>("Page.captureScreenshot", shotParams, sessionId, 8000);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/timed out/i.test(msg)) {
      const meta = await getPageMeta(cdp, sessionId);
      return {
        outcome: "refused",
        tabId,
        ...meta,
        code: "SCREENSHOT_TIMEOUT",
        detail:
          "Page.captureScreenshot timed out after 8000ms (the hidden special:agent window may not be producing compositor frames; toggle Super+Alt+A or retry).",
      };
    }
    throw err;
  }

  if (!opts.outPath) pruneOldShots(shotsDir);
  const filePath =
    opts.outPath ||
    join(shotsDir, `${Date.now()}-${sanitizeFilename(tabId)}.png`);
  writeFileSync(filePath, Buffer.from(res.data, "base64"));

  const meta = await getPageMeta(cdp, sessionId);
  return {
    outcome: "delivered",
    tabId,
    ...meta,
    path: filePath,
    ...(opts.includeBase64 ? { base64: res.data } : {}),
  };
}

const SHOT_MAX_AGE_MS = 24 * 3_600_000;

function pruneOldShots(shotsDir: string): void {
  const cutoff = Date.now() - SHOT_MAX_AGE_MS;
  try {
    for (const name of readdirSync(shotsDir)) {
      // Only our own auto-named files (`<epochMs>-<tabId>.png`), in case shotsDir points at a user folder.
      if (!/^\d{13}-[A-Za-z0-9._-]+\.png$/.test(name)) continue;
      const file = join(shotsDir, name);
      try {
        if (statSync(file).mtimeMs < cutoff) unlinkSync(file);
      } catch {}
    }
  } catch {}
}

export async function setViewport(
  cdp: CdpClient,
  sessionId: string,
  tabId: string,
  opts: { width: number; height: number; deviceScaleFactor?: number; mobile?: boolean },
): Promise<ActionResult> {
  await cdp.send(
    "Emulation.setDeviceMetricsOverride",
    {
      width: opts.width,
      height: opts.height,
      deviceScaleFactor: opts.deviceScaleFactor ?? 1,
      mobile: Boolean(opts.mobile),
    },
    sessionId,
    5000,
  );
  const meta = await getPageMeta(cdp, sessionId);
  return { outcome: "delivered", tabId, ...meta, data: opts };
}
