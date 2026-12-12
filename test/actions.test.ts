import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureScreenshot,
  clickNode,
  fillNode,
  navigatePage,
  pressKey,
  waitForCondition,
} from "../src/browser/actions.ts";
import type { CdpClient, CdpEvent } from "../src/browser/cdp.ts";

interface SentCall {
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

type SendHandler = (
  method: string,
  params: Record<string, unknown>,
  sessionId?: string,
) => Promise<Record<string, unknown>> | Record<string, unknown>;

class FakeCdp {
  calls: SentCall[] = [];
  private listeners = new Set<(ev: CdpEvent) => void>();
  private handler: SendHandler;

  constructor(handler: SendHandler = () => ({})) {
    this.handler = handler;
  }

  onEvent(listener: (ev: CdpEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: CdpEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  async send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<T> {
    this.calls.push({ method, params, sessionId });
    return (await this.handler(method, params, sessionId)) as T;
  }

  asClient(): CdpClient {
    return this as unknown as CdpClient;
  }
}

// Minimal DOM classes for executing fillNode's real Runtime.callFunctionOn scripts in-process.
class FakeEvent {
  type: string;
  bubbles: boolean;
  constructor(type: string, init?: { bubbles?: boolean }) {
    this.type = type;
    this.bubbles = Boolean(init?.bubbles);
  }
}

class FakeInputEvent extends FakeEvent {
  data: string | null;
  inputType: string;
  constructor(type: string, init?: { bubbles?: boolean; data?: string; inputType?: string }) {
    super(type, init);
    this.data = init?.data ?? null;
    this.inputType = init?.inputType ?? "";
  }
}

class FakeElement {
  isConnected = true;
  disabled = false;
  isContentEditable = false;
  focused = false;
  scrolled = false;
  events: FakeEvent[] = [];
  tagName = "DIV";

  scrollIntoView(): void {
    this.scrolled = true;
  }

  focus(): void {
    this.focused = true;
  }

  dispatchEvent(ev: FakeEvent): boolean {
    this.events.push(ev);
    return true;
  }
}

class FakeHTMLInputElement extends FakeElement {
  type: string;
  private _value: string;
  setterCalls: string[] = [];
  selectionStart = 0;
  selectionEnd = 0;
  throwOnSetSelectionRange = false;

  constructor(initialValue = "", type = "text") {
    super();
    this.tagName = "INPUT";
    this.type = type;
    this._value = initialValue;
  }

  get value(): string {
    return this._value;
  }

  set value(v: string) {
    if (!(this instanceof FakeHTMLInputElement)) {
      throw new TypeError("Illegal invocation");
    }
    this._value = String(v);
    this.setterCalls.push(this._value);
  }

  setSelectionRange(start: number, end: number): void {
    if (this.throwOnSetSelectionRange) {
      throw new Error("InvalidStateError: setSelectionRange not supported");
    }
    this.selectionStart = start;
    this.selectionEnd = end;
  }
}

class FakeHTMLTextAreaElement extends FakeElement {
  private _value: string;
  setterCalls: string[] = [];
  selectionStart = 0;
  selectionEnd = 0;

  constructor(initialValue = "") {
    super();
    this.tagName = "TEXTAREA";
    this._value = initialValue;
  }

  get value(): string {
    return this._value;
  }

  set value(v: string) {
    if (!(this instanceof FakeHTMLTextAreaElement)) {
      throw new TypeError("Illegal invocation");
    }
    this._value = String(v);
    this.setterCalls.push(this._value);
  }

  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
}

class FakeHTMLButtonElement extends FakeElement {
  value = "submit-val";
  constructor() {
    super();
    this.tagName = "BUTTON";
  }
}

function runCallFunctionOn(el: FakeElement, declaration: string, rawArgs: Array<{ value: unknown }> = []): unknown {
  const fn = new Function(
    "HTMLInputElement",
    "HTMLTextAreaElement",
    "Event",
    "InputEvent",
    "document",
    `return (${declaration});`,
  )(FakeHTMLInputElement, FakeHTMLTextAreaElement, FakeEvent, FakeInputEvent, {
    execCommand: () => true,
  }) as (...args: unknown[]) => unknown;
  return fn.apply(
    el,
    rawArgs.map((a) => a.value),
  );
}

describe("navigatePage", () => {
  it("completes normally when Page.loadEventFired arrives after Page.navigate", async () => {
    let url = "about:blank";
    const fake = new FakeCdp((method, params, sessionId) => {
      if (method === "Page.navigate") {
        url = String(params.url);
        setTimeout(() => {
          fake.emit({
            method: "Page.frameNavigated",
            params: { frame: { id: "F1", loaderId: "L1", url } },
            sessionId,
          });
          fake.emit({ method: "Page.loadEventFired", params: {}, sessionId });
        }, 15);
        return { frameId: "F1", loaderId: "L1" };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url, title: "Loaded" } } };
      }
      return {};
    });

    const t0 = Date.now();
    const res = await navigatePage(fake.asClient(), "S1", "t1", "https://example.test/page");
    const elapsed = Date.now() - t0;

    assert.equal(res.outcome, "delivered");
    assert.equal(res.url, "https://example.test/page");
    assert.equal(res.title, "Loaded");
    assert.ok(elapsed < 1500, `expected fast completion, took ${elapsed}ms`);
  });

  it("does not stall when Page.loadEventFired arrives before Page.navigate resolves (with frameNavigated)", async () => {
    let url = "about:blank";
    const fake = new FakeCdp(async (method, params, sessionId) => {
      if (method === "Page.navigate") {
        url = String(params.url);
        // Simulate fast data:/localhost navigation where events arrive before the RPC response resolves.
        fake.emit({
          method: "Page.frameNavigated",
          params: { frame: { id: "F1", loaderId: "L-fast", url } },
          sessionId,
        });
        fake.emit({ method: "Page.loadEventFired", params: {}, sessionId });
        return { frameId: "F1", loaderId: "L-fast" };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url, title: "Fast" } } };
      }
      return {};
    });

    const t0 = Date.now();
    const res = await navigatePage(fake.asClient(), "S1", "t1", "data:text/html,<h1>Hi</h1>");
    const elapsed = Date.now() - t0;

    assert.equal(res.outcome, "delivered");
    assert.equal(res.url, "data:text/html,<h1>Hi</h1>");
    assert.ok(elapsed < 1000, `early loadEventFired should not stall 10s (took ${elapsed}ms)`);
  });

  it("does not stall when early Page.loadEventFired arrives without frameNavigated (verified via Page.getFrameTree, including redirects)", async () => {
    let url = "about:blank";
    const fake = new FakeCdp(async (method, params, sessionId) => {
      if (method === "Page.navigate") {
        // Simulate HTTP redirect to a different final URL
        url = "http://localhost:3000/redirected-dashboard";
        fake.emit({ method: "Page.loadEventFired", params: {}, sessionId });
        return { frameId: "F1", loaderId: "L-early" };
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "F1", loaderId: "L-early" } } };
      }
      if (method === "Runtime.evaluate") {
        const expr = String(params.expression);
        if (expr.includes("readyState")) {
          return { result: { value: { readyState: "complete" } } };
        }
        return { result: { value: { url, title: "Early" } } };
      }
      return {};
    });

    const t0 = Date.now();
    const res = await navigatePage(fake.asClient(), "S1", "t1", "http://localhost:3000/app");
    const elapsed = Date.now() - t0;

    assert.equal(res.outcome, "delivered");
    assert.equal(res.url, "http://localhost:3000/redirected-dashboard");
    assert.ok(elapsed < 1000, `expected early complete detection, took ${elapsed}ms`);
  });

  it("does not finish on stale Page.loadEventFired or old-document readyState after Page.navigate returns a new loaderId", async () => {
    let currentUrl = "https://old.test/";
    let currentLoaderId = "L-old";
    let newLoadFiredAt = 0;

    const fake = new FakeCdp(async (method, params, sessionId) => {
      if (method === "Page.navigate") {
        const targetUrl = String(params.url);
        // Stale loadEventFired from old document arrives AFTER Page.navigate resolves, BEFORE new doc commits.
        setTimeout(() => {
          fake.emit({ method: "Page.loadEventFired", params: {}, sessionId });
        }, 20);

        // New document commits and loads 160ms later.
        setTimeout(() => {
          currentUrl = targetUrl;
          currentLoaderId = "L-new";
          fake.emit({
            method: "Page.frameNavigated",
            params: { frame: { id: "F1", loaderId: "L-new", url: targetUrl } },
            sessionId,
          });
          newLoadFiredAt = Date.now();
          fake.emit({ method: "Page.loadEventFired", params: {}, sessionId });
        }, 160);

        return { frameId: "F1", loaderId: "L-new" };
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "F1", loaderId: currentLoaderId } } };
      }
      if (method === "Runtime.evaluate") {
        const expr = String(params.expression);
        if (expr.includes("readyState")) {
          return { result: { value: { readyState: "complete" } } };
        }
        return { result: { value: { url: currentUrl, title: currentLoaderId } } };
      }
      return {};
    });

    const res = await navigatePage(fake.asClient(), "S1", "t1", "https://new.test/home");
    assert.equal(res.outcome, "delivered");
    assert.equal(res.url, "https://new.test/home");
    assert.ok(newLoadFiredAt > 0 && Date.now() >= newLoadFiredAt);
  });

  it("refuses with NAVIGATION_TIMEOUT when getFrameTree fails and only an unattributed old loadEventFired arrives", async () => {
    const fake = new FakeCdp(async (method, _params, sessionId) => {
      if (method === "Page.navigate") {
        setTimeout(() => {
          fake.emit({ method: "Page.loadEventFired", params: {}, sessionId });
        }, 10);
        return { frameId: "F1", loaderId: "L-never" };
      }
      if (method === "Page.getFrameTree") {
        throw new Error("transient frame tree failure");
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: "https://old.test/", title: "Old" } } };
      }
      return {};
    });

    const res = await navigatePage(fake.asClient(), "S1", "t1", "https://new.test/stuck", 150);
    assert.equal(res.outcome, "refused");
    assert.equal(res.code, "NAVIGATION_TIMEOUT");
  });

  it("refuses with NAVIGATION_TIMEOUT when target document commits but never finishes loading", async () => {
    const fake = new FakeCdp(async (method, params, sessionId) => {
      if (method === "Page.navigate") {
        const targetUrl = String(params.url);
        setTimeout(() => {
          fake.emit({
            method: "Page.frameNavigated",
            params: { frame: { id: "F1", loaderId: "L-loading", url: targetUrl } },
            sessionId,
          });
        }, 10);
        return { frameId: "F1", loaderId: "L-loading" };
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "F1", loaderId: "L-loading" } } };
      }
      if (method === "Runtime.evaluate") {
        const expr = String(params.expression);
        if (expr.includes("readyState")) {
          return { result: { value: { readyState: "loading" } } };
        }
        return { result: { value: { url: "https://new.test/slow", title: "" } } };
      }
      return {};
    });

    const res = await navigatePage(fake.asClient(), "S1", "t1", "https://new.test/slow", 150);
    assert.equal(res.outcome, "refused");
    assert.equal(res.code, "NAVIGATION_TIMEOUT");
  });

  it("ignores stale Page.loadEventFired from the previous document until the new navigation loads", async () => {
    let currentUrl = "https://old.test/";
    let readyState = "complete";
    let newLoadFiredAt = 0;

    const fake = new FakeCdp(async (method, params, sessionId) => {
      if (method === "Page.navigate") {
        const targetUrl = String(params.url);
        // Stale load event from previous document fires during Page.navigate before new doc commits.
        fake.emit({ method: "Page.loadEventFired", params: {}, sessionId });

        // New document commits and finishes loading 180ms later.
        setTimeout(() => {
          currentUrl = targetUrl;
          readyState = "complete";
          fake.emit({
            method: "Page.frameNavigated",
            params: { frame: { id: "F1", loaderId: "L-new", url: targetUrl } },
            sessionId,
          });
          newLoadFiredAt = Date.now();
          fake.emit({ method: "Page.loadEventFired", params: {}, sessionId });
        }, 180);

        return { frameId: "F1", loaderId: "L-new" };
      }
      if (method === "Runtime.evaluate") {
        const expr = String(params.expression);
        if (expr.includes("readyState")) {
          return { result: { value: { readyState, href: currentUrl } } };
        }
        return { result: { value: { url: currentUrl, title: "New" } } };
      }
      return {};
    });

    const res = await navigatePage(fake.asClient(), "S1", "t1", "https://new.test/home");
    const finishedAt = Date.now();

    assert.equal(res.outcome, "delivered");
    assert.equal(res.url, "https://new.test/home");
    assert.ok(newLoadFiredAt > 0, "should wait for new document load");
    assert.ok(finishedAt >= newLoadFiredAt, "must not resolve before the new document loadEventFired");
  });

  it("handles same-document navigation (no loaderId) fast without waiting", async () => {
    const url = "https://example.test/page#section";
    const fake = new FakeCdp((method) => {
      if (method === "Page.navigate") return { frameId: "F1" };
      if (method === "Runtime.evaluate") return { result: { value: { url, title: "SameDoc" } } };
      return {};
    });

    const t0 = Date.now();
    const res = await navigatePage(fake.asClient(), "S1", "t1", url);
    const elapsed = Date.now() - t0;

    assert.equal(res.outcome, "delivered");
    assert.equal(res.url, url);
    assert.ok(elapsed < 100, `same-document nav should skip wait loop (took ${elapsed}ms)`);
  });

  it("refuses navigation when Page.navigate returns errorText", async () => {
    const fake = new FakeCdp((method) => {
      if (method === "Page.navigate") return { errorText: "net::ERR_NAME_NOT_RESOLVED" };
      if (method === "Runtime.evaluate") return { result: { value: { url: "about:blank", title: "" } } };
      return {};
    });

    const res = await navigatePage(fake.asClient(), "S1", "t1", "https://nonexistent.invalid");
    assert.equal(res.outcome, "refused");
    assert.equal(res.code, "NAVIGATION_FAILED");
    assert.equal(res.detail, "net::ERR_NAME_NOT_RESOLVED");
  });
});

describe("fillNode", () => {
  function makeDomFake(
    el: FakeElement,
    onInsertText?: (text: string) => void,
  ): FakeCdp {
    return new FakeCdp((method, params) => {
      if (method === "DOM.resolveNode") return { object: { objectId: "OBJ-1" } };
      if (method === "Runtime.callFunctionOn") {
        const value = runCallFunctionOn(
          el,
          String(params.functionDeclaration),
          (params.arguments as Array<{ value: unknown }>) || [],
        );
        return { result: { value } };
      }
      if (method === "Input.insertText") {
        onInsertText?.(String(params.text));
        return {};
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: "https://form.test/", title: "Form" } } };
      }
      return {};
    });
  }

  it("refuses <button> and non-text <input> with NOT_FILLABLE (not FOCUS_FAILED)", async () => {
    const btn = new FakeHTMLButtonElement();
    const fakeBtn = makeDomFake(btn);
    const resBtn = await fillNode(fakeBtn.asClient(), "S1", "t1", 10, "hello");
    assert.equal(resBtn.outcome, "refused");
    assert.equal(resBtn.code, "NOT_FILLABLE");

    const checkbox = new FakeHTMLInputElement("on", "checkbox");
    const fakeChk = makeDomFake(checkbox);
    const resChk = await fillNode(fakeChk.asClient(), "S1", "t1", 11, "hello");
    assert.equal(resChk.outcome, "refused");
    assert.equal(resChk.code, "NOT_FILLABLE");
  });

  it("supports clear: true happy path via Input.insertText without unnecessary fallback setter", async () => {
    const input = new FakeHTMLInputElement("old text");
    const fake = makeDomFake(input, (text) => {
      // Simulate Chromium committing insertText into the cleared input
      input.value = input.value + text;
    });

    const res = await fillNode(fake.asClient(), "S1", "t1", 12, "new value", { clear: true });
    assert.equal(res.outcome, "delivered");
    assert.equal(input.value, "new value");
    // Setter was called once during clear (''), once by our simulated insertText, NOT a third time by fallback
    assert.deepEqual(input.setterCalls, ["", "new value"]);
    assert.ok(input.events.some((e) => e.type === "change"));
  });

  it("uses native fallback setter on clear: true when Input.insertText is dropped", async () => {
    const input = new FakeHTMLInputElement("old text");
    // Simulate dropped Input.insertText (no-op)
    const fake = makeDomFake(input, () => {});

    const res = await fillNode(fake.asClient(), "S1", "t1", 13, "fallback text", { clear: true });
    assert.equal(res.outcome, "delivered");
    assert.equal(input.value, "fallback text");
    assert.deepEqual(input.setterCalls, ["", "fallback text"]);
    assert.ok(input.events.some((e) => e instanceof FakeInputEvent && e.type === "input"));
    assert.ok(input.events.some((e) => e.type === "change"));
  });

  it("preserves beforeValue + text on clear: false without duplicating text even when caret is not at end", async () => {
    // Case 1: email input where setSelectionRange throws and insertText prepends at index 0
    const emailInput = new FakeHTMLInputElement("alice", "email");
    emailInput.throwOnSetSelectionRange = true;
    const fakePrepend = makeDomFake(emailInput, (text) => {
      // Simulate caret stuck at index 0: insertText produces "@example.comalice"
      emailInput.value = text + emailInput.value;
    });

    const res1 = await fillNode(fakePrepend.asClient(), "S1", "t1", 14, "@example.com", { clear: false });
    assert.equal(res1.outcome, "delivered");
    assert.equal(emailInput.value, "alice@example.com");

    // Case 2: normal text input where setSelectionRange puts caret at end and insertText appends cleanly
    const textInput = new FakeHTMLInputElement("hello");
    const fakeAppend = makeDomFake(textInput, (text) => {
      const s = textInput.selectionStart;
      textInput.value = textInput.value.slice(0, s) + text + textInput.value.slice(s);
    });

    const res2 = await fillNode(fakeAppend.asClient(), "S1", "t1", 15, " world", { clear: false });
    assert.equal(res2.outcome, "delivered");
    assert.equal(textInput.selectionStart, 5);
    assert.equal(textInput.value, "hello world");

    // Case 3: textarea with CRLF normalization does not falsely trigger fallback
    const textarea = new FakeHTMLTextAreaElement("line1\n");
    const fakeTa = makeDomFake(textarea, (text) => {
      textarea.value = textarea.value + text.replace(/\r\n/g, "\n");
    });
    const res3 = await fillNode(fakeTa.asClient(), "S1", "t1", 16, "line2\r\nline3", { clear: false });
    assert.equal(res3.outcome, "delivered");
    assert.equal(textarea.value, "line1\nline2\nline3");
    assert.equal(textarea.setterCalls.length, 1);
  });

  it("presses Enter when submit: true", async () => {
    const input = new FakeHTMLInputElement("");
    const fake = makeDomFake(input, (text) => {
      input.value = text;
    });

    const res = await fillNode(fake.asClient(), "S1", "t1", 17, "query", { submit: true, targetId: "TAB-17" });
    assert.equal(res.outcome, "delivered");
    const activateCalls = fake.calls.filter((c) => c.method === "Target.activateTarget");
    assert.equal(activateCalls.length, 2, "must re-activate target before Enter in case a concurrent Space switched tabs");
    const keyCalls = fake.calls.filter((c) => c.method === "Input.dispatchKeyEvent");
    assert.equal(keyCalls.length, 2);
    assert.equal(keyCalls[0].params.type, "keyDown");
    assert.equal(keyCalls[0].params.key, "Enter");
    assert.equal(keyCalls[0].params.windowsVirtualKeyCode, 13);
    assert.equal(keyCalls[1].params.type, "keyUp");
    assert.equal(keyCalls[1].params.key, "Enter");
  });

  it("reads merged page metadata AFTER change event handlers run", async () => {
    const input = new FakeHTMLInputElement("");
    const origDispatch = input.dispatchEvent.bind(input);
    const fakeLocation = { href: "https://a.test/old" };
    const fakeDoc = { title: "Old" };
    input.dispatchEvent = (ev: FakeEvent) => {
      const ok = origDispatch(ev);
      if (ev.type === "change") {
        fakeLocation.href = "https://a.test/updated";
        fakeDoc.title = "Updated";
      }
      return ok;
    };

    const fake = new FakeCdp((method, params) => {
      if (method === "DOM.resolveNode") return { object: { objectId: "OBJ-META" } };
      if (method === "Input.insertText") {
        input.value = String(params.text);
        return {};
      }
      if (method === "Runtime.callFunctionOn") {
        const fn = new Function(
          "HTMLInputElement",
          "HTMLTextAreaElement",
          "Event",
          "InputEvent",
          "location",
          "document",
          `return (${String(params.functionDeclaration)});`,
        )(FakeHTMLInputElement, FakeHTMLTextAreaElement, FakeEvent, FakeInputEvent, fakeLocation, fakeDoc) as (
          ...a: unknown[]
        ) => unknown;
        const args = ((params.arguments as Array<{ value: unknown }>) || []).map((a) => a.value);
        return { result: { value: fn.apply(input, args) } };
      }
      return {};
    });

    const res = await fillNode(fake.asClient(), "S1", "t1", 18, "hello");
    assert.equal(res.outcome, "delivered");
    assert.equal(res.url, "https://a.test/updated");
    assert.equal(res.title, "Updated");
    assert.equal(
      fake.calls.filter((c) => c.method === "Runtime.evaluate").length,
      0,
      "should reuse post-change metadata without extra getPageMeta round-trip",
    );
  });

  it("refuses readOnly / range inputs and refuses without submitting when verification fails", async () => {
    const roInput = new FakeHTMLInputElement("locked", "text") as FakeHTMLInputElement & { readOnly?: boolean };
    roInput.readOnly = true;
    const fakeRo = new FakeCdp((method, params) => {
      if (method === "DOM.resolveNode") return { object: { objectId: "OBJ-RO" } };
      if (method === "Runtime.callFunctionOn") {
        return {
          result: {
            value: runCallFunctionOn(
              roInput,
              String(params.functionDeclaration),
              (params.arguments as Array<{ value: unknown }>) || [],
            ),
          },
        };
      }
      if (method === "Runtime.evaluate") return { result: { value: { url: "https://ro.test", title: "" } } };
      return {};
    });
    const roRes = await fillNode(fakeRo.asClient(), "S1", "t1", 1, "hack");
    assert.equal(roRes.outcome, "refused");
    assert.equal(roRes.code, "READONLY");
    assert.equal(roInput.value, "locked");

    const rangeInput = new FakeHTMLInputElement("50", "range");
    const fakeRange = new FakeCdp((method, params) => {
      if (method === "DOM.resolveNode") return { object: { objectId: "OBJ-RANGE" } };
      if (method === "Runtime.callFunctionOn") {
        return {
          result: {
            value: runCallFunctionOn(
              rangeInput,
              String(params.functionDeclaration),
              (params.arguments as Array<{ value: unknown }>) || [],
            ),
          },
        };
      }
      if (method === "Runtime.evaluate") return { result: { value: { url: "https://ro.test", title: "" } } };
      return {};
    });
    const rangeRes = await fillNode(fakeRange.asClient(), "S1", "t1", 1, "99");
    assert.equal(rangeRes.outcome, "refused");
    assert.equal(rangeRes.code, "NOT_FILLABLE");

    // Verify failure must refuse and NEVER press Enter even when submit: true
    let callIdx = 0;
    const input = new FakeHTMLInputElement("", "text");
    const fakeFailVerify = new FakeCdp((method, params) => {
      if (method === "DOM.resolveNode") return { object: { objectId: "OBJ-FV" } };
      if (method === "Runtime.callFunctionOn") {
        callIdx++;
        if (callIdx === 1) {
          return {
            result: {
              value: runCallFunctionOn(
                input,
                String(params.functionDeclaration),
                (params.arguments as Array<{ value: unknown }>) || [],
              ),
            },
          };
        }
        throw new Error("verify crashed");
      }
      if (method === "Runtime.evaluate") return { result: { value: { url: "https://fv.test", title: "" } } };
      return {};
    });
    const fvRes = await fillNode(fakeFailVerify.asClient(), "S1", "t1", 1, "abc", { submit: true });
    assert.equal(fvRes.outcome, "refused");
    assert.equal(fvRes.code, "VALUE_MISMATCH");
    assert.equal(fakeFailVerify.calls.filter((c) => c.method === "Input.dispatchKeyEvent").length, 0);

    // Empty string fill with submit: true must ALSO verify and refuse without pressing Enter if verify fails
    let emptyCallIdx = 0;
    const emptyInput = new FakeHTMLInputElement("old", "text");
    const fakeEmptyFail = new FakeCdp((method, params) => {
      if (method === "DOM.resolveNode") return { object: { objectId: "OBJ-EF" } };
      if (method === "Runtime.callFunctionOn") {
        emptyCallIdx++;
        if (emptyCallIdx === 1) {
          return {
            result: {
              value: runCallFunctionOn(
                emptyInput,
                String(params.functionDeclaration),
                (params.arguments as Array<{ value: unknown }>) || [],
              ),
            },
          };
        }
        throw new Error("empty verify failed");
      }
      if (method === "Runtime.evaluate") return { result: { value: { url: "https://ef.test", title: "" } } };
      return {};
    });
    const efRes = await fillNode(fakeEmptyFail.asClient(), "S1", "t1", 1, "", { submit: true });
    assert.equal(efRes.outcome, "refused");
    assert.equal(efRes.code, "VALUE_MISMATCH");
    assert.equal(fakeEmptyFail.calls.filter((c) => c.method === "Input.dispatchKeyEvent").length, 0);

    // Contenteditable that refuses execCommand('delete') must refuse empty fill without submitting
    const ceEl = new FakeElement() as FakeElement & { textContent?: string };
    ceEl.isContentEditable = true;
    ceEl.textContent = "old";
    const fakeCeFail = new FakeCdp((method, params) => {
      if (method === "DOM.resolveNode") return { object: { objectId: "OBJ-CE" } };
      if (method === "Runtime.callFunctionOn") {
        return {
          result: {
            value: runCallFunctionOn(
              ceEl,
              String(params.functionDeclaration),
              (params.arguments as Array<{ value: unknown }>) || [],
            ),
          },
        };
      }
      if (method === "Runtime.evaluate") return { result: { value: { url: "https://ce.test", title: "" } } };
      return {};
    });
    const ceRes = await fillNode(fakeCeFail.asClient(), "S1", "t1", 1, "", { submit: true });
    assert.equal(ceRes.outcome, "refused");
    assert.equal(ceRes.code, "VALUE_MISMATCH");
    assert.equal(fakeCeFail.calls.filter((c) => c.method === "Input.dispatchKeyEvent").length, 0);
  });
});

describe("pressKey", () => {
  async function sendChord(chord: string) {
    const fake = new FakeCdp((method) => {
      if (method === "Runtime.evaluate") return { result: { value: { url: "https://k.test", title: "" } } };
      return {};
    });
    const res = await pressKey(fake.asClient(), "S1", "t1", chord);
    assert.equal(res.outcome, "delivered");
    const keys = fake.calls.filter((c) => c.method === "Input.dispatchKeyEvent");
    assert.equal(keys.length, 2);
    return { down: keys[0].params, up: keys[1].params };
  }

  it("matches lowercase key names and aliases case-insensitively", async () => {
    const enter = await sendChord("enter");
    assert.equal(enter.down.key, "Enter");
    assert.equal(enter.down.code, "Enter");
    assert.equal(enter.down.windowsVirtualKeyCode, 13);
    assert.equal(enter.down.text, "\r");
    assert.equal(enter.down.type, "keyDown");

    const ret = await sendChord("return");
    assert.equal(ret.down.key, "Enter");
    assert.equal(ret.down.windowsVirtualKeyCode, 13);

    const escape = await sendChord("escape");
    assert.equal(escape.down.key, "Escape");
    assert.equal(escape.down.windowsVirtualKeyCode, 27);

    const esc = await sendChord("esc");
    assert.equal(esc.down.key, "Escape");
    assert.equal(esc.down.code, "Escape");
    assert.equal(esc.down.windowsVirtualKeyCode, 27);

    const up = await sendChord("up");
    assert.equal(up.down.key, "ArrowUp");
    assert.equal(up.down.windowsVirtualKeyCode, 38);
  });

  it("handles modifier chords, '+' keys, trailing '++', and Space", async () => {
    const ctrlA = await sendChord("Control+a");
    assert.equal(ctrlA.down.modifiers, 2);
    assert.equal(ctrlA.down.key, "a");
    assert.equal(ctrlA.down.code, "KeyA");
    assert.equal(ctrlA.down.type, "rawKeyDown");
    assert.equal(ctrlA.down.text, undefined);

    const ctrlPlus = await sendChord("Control++");
    assert.equal(ctrlPlus.down.modifiers, 2);
    assert.equal(ctrlPlus.down.key, "+");
    assert.equal(ctrlPlus.down.type, "rawKeyDown");

    const shiftPlus = await sendChord("Shift++");
    assert.equal(shiftPlus.down.modifiers, 8);
    assert.equal(shiftPlus.down.key, "+");

    const plus = await sendChord("+");
    assert.equal(plus.down.modifiers, 0);
    assert.equal(plus.down.key, "+");
    assert.equal(plus.down.text, "+");
    assert.equal(plus.down.type, "keyDown");

    const space = await sendChord(" ");
    assert.equal(space.down.modifiers, 0);
    assert.equal(space.down.key, " ");
    assert.equal(space.down.code, "Space");
    assert.equal(space.down.windowsVirtualKeyCode, 32);
    assert.equal(space.down.text, " ");
    assert.equal(space.down.type, "keyDown");

    const shiftA = await sendChord("Shift+a");
    assert.equal(shiftA.down.modifiers, 8);
    assert.equal(shiftA.down.key, "A");
    assert.equal(shiftA.down.code, "KeyA");
    assert.equal(shiftA.down.type, "keyDown");
    assert.equal(shiftA.down.text, "A");
    assert.equal(shiftA.down.unmodifiedText, "a");

    const ctrlSpace = await sendChord("Control+ ");
    assert.equal(ctrlSpace.down.modifiers, 2);
    assert.equal(ctrlSpace.down.key, " ");
    assert.equal(ctrlSpace.down.code, "Space");
    assert.equal(ctrlSpace.down.text, undefined);
    assert.equal(ctrlSpace.down.type, "rawKeyDown");
  });
});

describe("waitForCondition", () => {
  it("fails fast with WAIT_CONDITION_ERROR on invalid CSS selector", async () => {
    let evalCalls = 0;
    const fake = new FakeCdp((method, params) => {
      if (method === "Runtime.evaluate") {
        const expr = String(params.expression);
        if (expr.includes("document.querySelector")) {
          evalCalls++;
          return {
            exceptionDetails: {
              text: "Uncaught",
              exception: { description: "SyntaxError: Failed to execute 'querySelector'" },
            },
          };
        }
        return { result: { value: { url: "https://w.test", title: "" } } };
      }
      return {};
    });

    const t0 = Date.now();
    const res = await waitForCondition(fake.asClient(), "S1", "t1", {
      selector: "[bad selector",
      timeoutMs: 5000,
    });
    const elapsed = Date.now() - t0;

    assert.equal(res.outcome, "refused");
    assert.equal(res.code, "WAIT_CONDITION_ERROR");
    assert.equal(evalCalls, 1);
    assert.ok(elapsed < 500, `should fail fast, took ${elapsed}ms`);
  });

  it("clamps negative and NaN timeoutMs so it still polls cleanly", async () => {
    let checks = 0;
    const fake = new FakeCdp((method, params) => {
      if (method === "Runtime.evaluate") {
        const expr = String(params.expression);
        if (expr.includes("textNeed")) {
          checks++;
          return { result: { value: { matched: true, url: "https://w.test", title: "" } } };
        }
        return { result: { value: { url: "https://w.test", title: "" } } };
      }
      return {};
    });

    const resNeg = await waitForCondition(fake.asClient(), "S1", "t1", {
      text: "Ready",
      timeoutMs: -500,
    });
    assert.equal(resNeg.outcome, "delivered");

    const resNaN = await waitForCondition(fake.asClient(), "S1", "t1", {
      text: "Ready",
      timeoutMs: Number.NaN,
    });
    assert.equal(resNaN.outcome, "delivered");
    assert.equal(checks, 2);
  });

  it("sleeps for valid timeMs and ignores non-positive/NaN timeMs", async () => {
    const fake = new FakeCdp((method, params) => {
      if (method === "Runtime.evaluate") {
        const expr = String(params.expression);
        if (expr.includes("textNeed")) return { result: { value: { matched: true, url: "https://w.test", title: "" } } };
        return { result: { value: { url: "https://w.test", title: "" } } };
      }
      return {};
    });

    const t0 = Date.now();
    const res = await waitForCondition(fake.asClient(), "S1", "t1", { timeMs: 60 });
    const elapsed = Date.now() - t0;
    assert.equal(res.outcome, "delivered");
    assert.ok(elapsed >= 45, `expected >=45ms sleep, got ${elapsed}ms`);

    // Invalid timeMs falls through to polling cleanly without throwing or hanging
    const resInvalid = await waitForCondition(fake.asClient(), "S1", "t1", {
      timeMs: Number.NaN,
      timeoutMs: 100,
    });
    assert.equal(resInvalid.outcome, "delivered");
  });
});

describe("captureScreenshot", () => {
  it("creates missing parent directories for outPath and writes valid PNG bytes", async () => {
    // 1x1 transparent PNG
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    const fake = new FakeCdp((method) => {
      if (method === "Page.captureScreenshot") return { data: pngBase64 };
      if (method === "Runtime.evaluate") return { result: { value: { url: "https://s.test", title: "Shot" } } };
      return {};
    });

    const root = mkdtempSync(join(tmpdir(), "agent-desk-actions-"));
    try {
      const shotsDir = join(root, "shots");
      const outPath = join(root, "nested", "deep", "capture.png");
      const res = await captureScreenshot(fake.asClient(), "S1", "t1", shotsDir, { outPath });

      assert.equal(res.outcome, "delivered");
      assert.equal(res.path, outPath);
      assert.ok(existsSync(outPath), "screenshot file must exist");

      const bytes = readFileSync(outPath);
      assert.deepEqual(bytes, Buffer.from(pngBase64, "base64"));
      // Verify PNG signature header
      assert.deepEqual(bytes.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("clickNode", () => {
  it("refuses covered element unless force: true", async () => {
    const makeCoveredFake = () =>
      new FakeCdp((method, params) => {
        if (method === "DOM.resolveNode") return { object: { objectId: "OBJ-C" } };
        if (method === "Runtime.callFunctionOn") {
          const decl = String(params.functionDeclaration);
          if (decl.includes("elementFromPoint")) {
            const args = (params.arguments as Array<{ value: unknown }>) || [];
            const probeInstalled = Boolean(args[0]?.value && args[1]?.value);
            return {
              result: {
                value: {
                  ok: false,
                  reason: "COVERED",
                  coveredBy: "div#modal.backdrop",
                  x: 120,
                  y: 80,
                  width: 50,
                  height: 20,
                  probeInstalled,
                },
              },
            };
          }
          if (decl.includes("__deskClickSeen")) {
            return { result: { value: { seen: true, fallback: false } } };
          }
        }
        if (method === "Runtime.evaluate") {
          return { result: { value: { url: "https://c.test", title: "Click" } } };
        }
        return {};
      });

    const fake1 = makeCoveredFake();
    const refused = await clickNode(fake1.asClient(), "S1", "t1", 42);
    assert.equal(refused.outcome, "refused");
    assert.equal(refused.code, "COVERED");
    assert.match(refused.detail || "", /div#modal\.backdrop/);
    assert.equal(
      fake1.calls.filter((c) => c.method === "Input.dispatchMouseEvent").length,
      0,
      "must not dispatch mouse events when refused",
    );

    const fake2 = makeCoveredFake();
    const forced = await clickNode(fake2.asClient(), "S1", "t1", 42, { force: true });
    assert.equal(forced.outcome, "delivered");
    assert.deepEqual(forced.data, { x: 120, y: 80 });
    const mouseEvents = fake2.calls.filter((c) => c.method === "Input.dispatchMouseEvent");
    assert.deepEqual(
      mouseEvents.map((e) => e.params.type),
      ["mouseMoved", "mousePressed", "mouseReleased"],
    );
    assert.equal(
      fake2.calls.filter(
        (c) => c.method === "Runtime.evaluate" && String(c.params.expression || "").includes("__deskClickHandler"),
      ).length,
      0,
      "click probe should be installed inside scrollAndMeasure without an extra Runtime.evaluate",
    );
  });

  it("falls back to DOM el.click() and reports via: 'dom' when trusted click was not seen", async () => {
    const fake = new FakeCdp((method, params) => {
      if (method === "DOM.resolveNode") return { object: { objectId: "OBJ-D" } };
      if (method === "Runtime.callFunctionOn") {
        const decl = String(params.functionDeclaration);
        if (decl.includes("elementFromPoint")) {
          return { result: { value: { ok: true, x: 50, y: 60, width: 40, height: 20, probeInstalled: true } } };
        }
        if (decl.includes("__deskClickSeen")) {
          // Simulate trusted click not observed -> fallback executed
          return { result: { value: { seen: false, fallback: true } } };
        }
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: "https://c.test", title: "Click" } } };
      }
      return {};
    });

    const res = await clickNode(fake.asClient(), "S1", "t1", 99);
    assert.equal(res.outcome, "delivered");
    assert.deepEqual(res.data, { x: 50, y: 60, via: "dom" });
    assert.equal(
      fake.calls.filter(
        (c) => c.method === "Runtime.evaluate" && String(c.params.expression || "").includes("__deskClickHandler"),
      ).length,
      0,
    );
  });
});
