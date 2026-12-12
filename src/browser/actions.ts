import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CdpClient } from "./cdp.ts";
import type { ActionResult } from "../shared/protocol.ts";
import { DeskError } from "../shared/errors.ts";
import { ensureDir, pruneOldShots, sanitizeFilename, sleep } from "../shared/util.ts";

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

const KEY_LOOKUP: Record<string, KeySpec> = {
  ...Object.fromEntries(Object.entries(KEY_MAP).map(([k, v]) => [k.toLowerCase(), v])),
  return: KEY_MAP.Enter,
  esc: KEY_MAP.Escape,
  del: KEY_MAP.Delete,
  up: KEY_MAP.ArrowUp,
  down: KEY_MAP.ArrowDown,
  left: KEY_MAP.ArrowLeft,
  right: KEY_MAP.ArrowRight,
  " ": KEY_MAP.Space,
  "+": { key: "+", code: "Equal", windowsVirtualKeyCode: 187, text: "+" },
};

function parseKeyChord(chord: string): { modifiers: number; mainKey: string } {
  let modifiers = 0;
  let rest = chord;

  if (rest === "+" || rest === " ") {
    return { modifiers: 0, mainKey: rest };
  }

  while (true) {
    const plusIdx = rest.indexOf("+");
    if (plusIdx === -1) break;
    const head = rest.slice(0, plusIdx).trim().toLowerCase();
    const tail = rest.slice(plusIdx + 1);
    if (tail.length === 0) break;
    if (head === "alt") modifiers |= 1;
    else if (head === "ctrl" || head === "control") modifiers |= 2;
    else if (head === "meta" || head === "cmd" || head === "super") modifiers |= 4;
    else if (head === "shift") modifiers |= 8;
    else break;
    rest = tail;
  }

  const trimmed = rest.trim();
  const mainKey = trimmed === "" && rest.length > 0 ? " " : trimmed;
  return { modifiers, mainKey };
}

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

  // Track navigation/load event order from before Page.navigate starts so fast pages (data:,
  // localhost, cached) whose Page.loadEventFired arrives before Page.navigate resolves are not
  // dropped, while stale load events from the previous document cannot prematurely finish load.
  let seq = 0;
  let navigated = false;
  let loaded = false;
  let targetLoaderId: string | undefined;
  let targetFrameId: string | undefined;
  let lastTopLoaderId: string | undefined;
  let lastLoadSeq = -1;
  const frameNavSeq = new Map<string, number>();
  const frameIdByLoader = new Map<string, string>();
  const frameStopSeq = new Map<string, number>();
  let wakeLoad: (() => void) | null = null;

  const markLoaded = () => {
    loaded = true;
    if (wakeLoad) {
      const fn = wakeLoad;
      wakeLoad = null;
      fn();
    }
  };

  const off = cdp.onEvent((ev) => {
    if (ev.sessionId !== sessionId) return;
    if (ev.method === "Page.frameNavigated") {
      const frame = ev.params.frame as { id?: string; parentId?: string; loaderId?: string } | undefined;
      if (frame && !frame.parentId && typeof frame.loaderId === "string") {
        lastTopLoaderId = frame.loaderId;
        frameNavSeq.set(frame.loaderId, ++seq);
        if (typeof frame.id === "string") frameIdByLoader.set(frame.loaderId, frame.id);
      }
      return;
    }
    if (ev.method === "Page.frameStoppedLoading") {
      const fid = typeof ev.params.frameId === "string" ? ev.params.frameId : undefined;
      if (fid) {
        frameStopSeq.set(fid, ++seq);
        if (
          navigated &&
          targetLoaderId &&
          targetFrameId &&
          fid === targetFrameId &&
          lastTopLoaderId === targetLoaderId &&
          frameNavSeq.has(targetLoaderId)
        ) {
          markLoaded();
        }
      }
      return;
    }
    if (ev.method === "Page.loadEventFired") {
      lastLoadSeq = ++seq;
      if (navigated) {
        if (!targetLoaderId || (frameNavSeq.has(targetLoaderId) && lastTopLoaderId === targetLoaderId)) {
          markLoaded();
        } else if (wakeLoad) {
          const fn = wakeLoad;
          wakeLoad = null;
          fn();
        }
      }
    }
  });

  try {
    const nav = await cdp.send<{ errorText?: string; loaderId?: string; frameId?: string }>(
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

    targetLoaderId = nav.loaderId;
    targetFrameId = nav.frameId ?? (targetLoaderId ? frameIdByLoader.get(targetLoaderId) : undefined);
    navigated = true;

    if (targetLoaderId) {
      const navSeq = frameNavSeq.get(targetLoaderId);
      const stopSeq = targetFrameId ? frameStopSeq.get(targetFrameId) : undefined;
      if (
        navSeq !== undefined &&
        lastTopLoaderId === targetLoaderId &&
        (lastLoadSeq > navSeq || (stopSeq !== undefined && stopSeq > navSeq))
      ) {
        loaded = true;
      }

      const deadline = Date.now() + Math.min(waitMs, 10_000);
      while (!loaded && Date.now() < deadline) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const stepMs = lastLoadSeq > 0 ? Math.min(20, remaining) : Math.min(100, remaining);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (wakeLoad === done) wakeLoad = null;
            resolve();
          }, stepMs);
          const done = () => {
            clearTimeout(timer);
            resolve();
          };
          wakeLoad = done;
        });
        if (loaded) break;

        // Verify current top-level document identity via Page.getFrameTree (loaderId + frameId)
        // so stale load events / old-document readyState can never finish a new navigation,
        // while fast commits or HTTP redirects still complete without relying on URL equality.
        let isCurrentTargetDoc =
          frameNavSeq.has(targetLoaderId) && lastTopLoaderId === targetLoaderId;
        if (!isCurrentTargetDoc) {
          const tree = await cdp
            .send<{ frameTree?: { frame?: { id?: string; loaderId?: string } } }>(
              "Page.getFrameTree",
              {},
              sessionId,
              2000,
            )
            .catch(() => null);
          const topFrame = tree?.frameTree?.frame;
          if (topFrame && typeof topFrame.loaderId === "string") {
            const frameMatches = !targetFrameId || !topFrame.id || topFrame.id === targetFrameId;
            if (frameMatches && topFrame.loaderId === targetLoaderId) {
              isCurrentTargetDoc = true;
            }
          }
        }

        if (isCurrentTargetDoc) {
          const state = await cdp
            .send<{ result?: { value?: { readyState?: string } } }>(
              "Runtime.evaluate",
              {
                expression: `({ readyState: document.readyState })`,
                returnByValue: true,
              },
              sessionId,
              2000,
            )
            .catch(() => null);
          if (state?.result?.value?.readyState === "complete") {
            loaded = true;
            break;
          }
        }
      }
      if (!loaded) {
        const meta = await getPageMeta(cdp, sessionId);
        return {
          outcome: "refused",
          tabId,
          ...meta,
          code: "NAVIGATION_TIMEOUT",
          detail: `Navigation to '${normalizedUrl}' did not finish loading within ${Math.min(waitMs, 10_000)}ms`,
        };
      }
    }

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

function releaseObjectAsync(cdp: CdpClient, sessionId: string, objectId: string | null): void {
  if (!objectId) return;
  void cdp.send("Runtime.releaseObject", { objectId }, sessionId, 2000).catch(() => {});
}

async function ensureFocusEmulation(cdp: CdpClient, sessionId: string): Promise<void> {
  if (typeof cdp.ensureFocusEmulation === "function") {
    await cdp.ensureFocusEmulation(sessionId);
    return;
  }
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId, 2000).catch(() => {});
}

interface ElementGeom {
  ok: boolean;
  reason?: string;
  coveredBy?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  probeInstalled?: boolean;
}

async function scrollAndMeasure(
  cdp: CdpClient,
  sessionId: string,
  objectId: string,
  opts: { installClickProbe?: boolean; allowCoveredForce?: boolean } = {},
): Promise<ElementGeom> {
  const res = await cdp.send<{ result?: { value?: ElementGeom } }>(
    "Runtime.callFunctionOn",
    {
      objectId,
      returnByValue: true,
      arguments: [
        { value: Boolean(opts.installClickProbe) },
        { value: Boolean(opts.allowCoveredForce) },
      ],
      functionDeclaration: `function(installClickProbe, allowCoveredForce) {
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
        const armProbe = () => {
          if (window.__deskClickHandler) window.removeEventListener('click', window.__deskClickHandler, true);
          window.__deskClickSeen = false;
          window.__deskClickHandler = (e) => { if (e && e.isTrusted) window.__deskClickSeen = true; };
          window.addEventListener('click', window.__deskClickHandler, true);
          return true;
        };
        if (hit && !composedContains(el, hit) && !composedContains(hit, el)) {
          const label = hit.tagName.toLowerCase() + (hit.id ? '#' + hit.id : '') +
            (typeof hit.className === 'string' && hit.className ? '.' + hit.className.trim().split(/\\s+/).slice(0, 2).join('.') : '');
          const probeInstalled = installClickProbe && allowCoveredForce ? armProbe() : false;
          return { ok: false, reason: 'COVERED', coveredBy: label, x, y, width: r.width, height: r.height, probeInstalled };
        }
        const probeInstalled = installClickProbe ? armProbe() : false;
        return { ok: true, x, y, width: r.width, height: r.height, probeInstalled };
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
  await ensureFocusEmulation(cdp, sessionId);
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

  try {
    const button = opts.button || "left";
    const clickCount = opts.clickCount || 1;
    const buttonsMask = button === "right" ? 2 : button === "middle" ? 4 : 1;
    const probeDomFallback = button === "left" && clickCount === 1;

    const geom = await scrollAndMeasure(cdp, sessionId, objectId, {
      installClickProbe: probeDomFallback,
      allowCoveredForce: opts.force === true,
    });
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
    await sleep(25);

    const meta = await getPageMeta(cdp, sessionId);
    return { outcome: "delivered", tabId, ...meta, data: via === "dom" ? { x, y, via } : { x, y } };
  } finally {
    releaseObjectAsync(cdp, sessionId, objectId);
  }
}

export async function hoverNode(
  cdp: CdpClient,
  sessionId: string,
  tabId: string,
  backendNodeId: number,
  opts: { targetId?: string } = {},
): Promise<ActionResult> {
  await ensureTargetActive(cdp, opts.targetId);
  await ensureFocusEmulation(cdp, sessionId);
  const objectId = await resolveObjectId(cdp, sessionId, backendNodeId);
  if (!objectId) {
    const meta = await getPageMeta(cdp, sessionId);
    return { outcome: "refused", tabId, ...meta, code: "STALE_REF", detail: "Element detached; re-snapshot." };
  }
  try {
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
  } finally {
    releaseObjectAsync(cdp, sessionId, objectId);
  }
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
  await ensureFocusEmulation(cdp, sessionId);
  const objectId = await resolveObjectId(cdp, sessionId, backendNodeId);
  if (!objectId) {
    const meta = await getPageMeta(cdp, sessionId);
    return { outcome: "refused", tabId, ...meta, code: "STALE_REF", detail: "Element detached; re-snapshot." };
  }

  try {
    const clear = opts.clear !== false;
    const prep = await cdp.send<{ result?: { value?: { ok: boolean; reason?: string; beforeValue?: string } } }>(
      "Runtime.callFunctionOn",
      {
        objectId,
        returnByValue: true,
        arguments: [{ value: clear }],
        functionDeclaration: `function(shouldClear) {
          const el = this;
          if (!el || !el.isConnected) return { ok: false, reason: 'DETACHED' };
          if (el.disabled) return { ok: false, reason: 'DISABLED' };
          if (el.readOnly) return { ok: false, reason: 'READONLY' };
          const nonTextTypes = ['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'hidden', 'range', 'color'];
          const fillable =
            el.isContentEditable ||
            el instanceof HTMLTextAreaElement ||
            (el instanceof HTMLInputElement && !nonTextTypes.includes((el.type || 'text').toLowerCase()));
          if (!fillable) return { ok: false, reason: 'NOT_FILLABLE' };
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          el.focus();
          let beforeValue = '';
          if (shouldClear) {
            if (el.isContentEditable) {
              document.execCommand('selectAll', false);
              document.execCommand('delete', false);
            } else {
              const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
              if (setter) setter.call(el, '');
              else el.value = '';
              el.dispatchEvent(new Event('input', { bubbles: true }));
            }
          } else if (!el.isContentEditable) {
            beforeValue = String(el.value ?? '');
            try {
              el.setSelectionRange(el.value.length, el.value.length);
            } catch {}
          }
          return { ok: true, beforeValue };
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

    const beforeValue = typeof prep.result.value.beforeValue === "string" ? prep.result.value.beforeValue : "";

    // CDP Input.insertText supports full Unicode/Chinese cleanly and emits native input events.
    // If the Wayland surface is unmapped and insertText didn't commit to a standard input/textarea,
    // fall back to native value setter + InputEvent so React/Vue/vanilla forms still receive the text.
    // Run the same readback verification for both non-empty and empty text before allowing submit.
    if (text.length > 0) {
      await cdp.send("Input.insertText", { text }, sessionId);
    }
    const verify = await cdp
      .send<{ result?: { value?: { ok: boolean; value?: string; url?: string; title?: string } } }>(
        "Runtime.callFunctionOn",
        {
          objectId,
          returnByValue: true,
          arguments: [{ value: text }, { value: clear }, { value: beforeValue }],
          functionDeclaration: `function(val, wasCleared, prevVal) {
            const el = this;
            const readMeta = () =>
              (typeof location !== 'undefined' && typeof document !== 'undefined')
                ? { url: location.href, title: document.title || '' }
                : {};
            if (!el.isContentEditable && (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement)) {
              const norm = (s) => String(s ?? '').replace(/\\r\\n/g, '\\n');
              const normVal = norm(val);
              const expectedVal = wasCleared ? normVal : (norm(prevVal) + normVal);
              const actualNorm = norm(el.value);
              if (actualNorm !== expectedVal) {
                const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
                if (setter) setter.call(el, expectedVal);
                else el.value = expectedVal;
                el.dispatchEvent(new InputEvent('input', { bubbles: true, data: val, inputType: val.length > 0 ? 'insertText' : 'deleteContentBackward' }));
              }
              el.dispatchEvent(new Event('change', { bubbles: true }));
              const actual = String(el.value ?? '');
              const finalNorm = norm(actual);
              return { ok: finalNorm === expectedVal, value: actual, ...readMeta() };
            }
            el.dispatchEvent(new Event('change', { bubbles: true }));
            if (el.isContentEditable && wasCleared && val.length === 0) {
              const currentText = String(el.textContent ?? el.innerText ?? '').replace(/\\u200B/g, '');
              return { ok: currentText.length === 0, value: currentText, ...readMeta() };
            }
            return { ok: true, ...readMeta() };
          }`,
        },
        sessionId,
        3000,
      )
      .catch(() => null);
    if (!verify?.result?.value || !verify.result.value.ok) {
      const meta =
        typeof verify?.result?.value?.url === "string"
          ? { url: verify.result.value.url, title: verify.result.value.title || "" }
          : await getPageMeta(cdp, sessionId);
      return {
        outcome: "refused",
        tabId,
        ...meta,
        code: "VALUE_MISMATCH",
        detail: verify?.result?.value
          ? `Input did not accept value (current value: ${JSON.stringify(verify.result.value.value ?? "")})`
          : "Could not verify input value after fill",
      };
    }

    if (opts.submit) {
      // Re-activate before Enter in case a concurrent Space activated another tab mid-fill (Invariant 3).
      await ensureTargetActive(cdp, opts.targetId);
      await dispatchKeyChordEvents(cdp, sessionId, "Enter");
      const meta = await getPageMeta(cdp, sessionId);
      return { outcome: "delivered", tabId, ...meta };
    }

    const meta =
      typeof verify.result.value.url === "string"
        ? { url: verify.result.value.url, title: verify.result.value.title || "" }
        : await getPageMeta(cdp, sessionId);
    return { outcome: "delivered", tabId, ...meta };
  } finally {
    releaseObjectAsync(cdp, sessionId, objectId);
  }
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

  try {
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
  } finally {
    releaseObjectAsync(cdp, sessionId, objectId);
  }
}

async function dispatchKeyChordEvents(
  cdp: CdpClient,
  sessionId: string,
  chord: string,
): Promise<void> {
  const { modifiers, mainKey } = parseKeyChord(chord);

  const mapped = KEY_LOOKUP[mainKey.toLowerCase()];
  const shiftOnly = modifiers === 8;
  const noCtrlAltMeta = (modifiers & 7) === 0;
  const isSingleAsciiLetter = /^[a-z]$/i.test(mainKey);
  const key = mapped?.key ?? (shiftOnly && isSingleAsciiLetter ? mainKey.toUpperCase() : mainKey);
  const code =
    mapped?.code ??
    (isSingleAsciiLetter
      ? `Key${mainKey.toUpperCase()}`
      : /^[0-9]$/.test(mainKey)
        ? `Digit${mainKey}`
        : mainKey);
  const vk = mapped?.windowsVirtualKeyCode ?? (mainKey.length === 1 ? mainKey.toUpperCase().charCodeAt(0) : 0);
  const text = noCtrlAltMeta
    ? (mapped?.text ?? (mainKey.length === 1 ? (shiftOnly && isSingleAsciiLetter ? mainKey.toUpperCase() : mainKey) : undefined))
    : undefined;
  const unmodifiedText = text
    ? (shiftOnly && isSingleAsciiLetter ? mainKey.toLowerCase() : text)
    : undefined;

  await cdp.send(
    "Input.dispatchKeyEvent",
    {
      type: text ? "keyDown" : "rawKeyDown",
      modifiers,
      key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      ...(text ? { text, unmodifiedText } : {}),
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
}

export async function pressKey(
  cdp: CdpClient,
  sessionId: string,
  tabId: string,
  chord: string,
  opts: { targetId?: string } = {},
): Promise<ActionResult> {
  await ensureTargetActive(cdp, opts.targetId);
  await dispatchKeyChordEvents(cdp, sessionId, chord);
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
    try {
      await cdp.send(
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration: `function() { this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); }`,
        },
        sessionId,
      );
    } finally {
      releaseObjectAsync(cdp, sessionId, objectId);
    }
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
    signal?: AbortSignal;
    runCheck?: <T>(fn: () => Promise<T>) => Promise<T>;
  },
): Promise<ActionResult> {
  const runCheck = opts.runCheck ?? (<T>(fn: () => Promise<T>) => fn());
  const rawTimeout = typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 15_000;
  const timeoutMs = Math.max(100, Math.min(rawTimeout, 60_000));
  if (
    typeof opts.timeMs === "number" &&
    Number.isFinite(opts.timeMs) &&
    opts.timeMs > 0 &&
    !opts.text &&
    !opts.urlContains &&
    !opts.selector
  ) {
    await sleep(Math.min(opts.timeMs, 30_000));
    if (opts.signal?.aborted) {
      throw new DeskError("CANCELLED", "Wait aborted");
    }
    const meta = await runCheck(() => getPageMeta(cdp, sessionId));
    return { outcome: "delivered", tabId, ...meta };
  }

  const pollStepsMs = [30, 60, 120, 200];
  let pollIdx = 0;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (opts.signal?.aborted) {
      throw new DeskError("CANCELLED", "Wait aborted");
    }
    const step = await runCheck(async (): Promise<ActionResult | null> => {
      const check = await cdp.send<{
        result?: { value?: { matched: boolean; url?: string; title?: string } };
        exceptionDetails?: { exception?: { description?: string }; text?: string };
      }>(
        "Runtime.evaluate",
        {
          expression: `(() => {
            const textNeed = ${JSON.stringify(opts.text ?? null)};
            const urlNeed = ${JSON.stringify(opts.urlContains ?? null)};
            const selNeed = ${JSON.stringify(opts.selector ?? null)};
            if (urlNeed && !location.href.includes(urlNeed)) return { matched: false };
            if (selNeed && !document.querySelector(selNeed)) return { matched: false };
            if (textNeed && !(document.body?.innerText || '').includes(textNeed)) return { matched: false };
            return { matched: true, url: location.href, title: document.title || '' };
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
      if (check.result?.value?.matched === true) {
        return {
          outcome: "delivered",
          tabId,
          url: check.result.value.url || "",
          title: check.result.value.title || "",
        };
      }
      return null;
    });
    if (step) return step;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const stepDelay = pollStepsMs[Math.min(pollIdx++, pollStepsMs.length - 1)];
    await sleep(Math.min(stepDelay, remaining));
  }

  const meta = await runCheck(() => getPageMeta(cdp, sessionId));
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
  opts: {
    targetId?: string;
    outPath?: string;
    fullPage?: boolean;
    includeBase64?: boolean;
    skipActivateWait?: boolean;
  } = {},
): Promise<ActionResult & { path?: string; base64?: string }> {
  ensureDir(shotsDir, 0o700);
  if (opts.targetId) {
    // Activate tab inside Chrome so hidden Wayland compositor flushes fresh surface frames
    // without stealing Hyprland OS focus (suppressed by window rule).
    await cdp.send("Target.activateTarget", { targetId: opts.targetId }, undefined, 3000).catch(() => {});
    if (!opts.skipActivateWait) {
      await sleep(80);
    }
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

  if (opts.outPath) {
    ensureDir(dirname(opts.outPath), 0o755);
  } else {
    pruneOldShots(shotsDir);
  }
  const filePath =
    opts.outPath ||
    join(shotsDir, `${Date.now()}-${sanitizeFilename(tabId)}.png`);
  const [, meta] = await Promise.all([
    writeFile(filePath, Buffer.from(res.data, "base64")),
    getPageMeta(cdp, sessionId),
  ]);
  return {
    outcome: "delivered",
    tabId,
    ...meta,
    path: filePath,
    ...(opts.includeBase64 ? { base64: res.data } : {}),
  };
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
