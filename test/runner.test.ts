import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  runDeskScript,
  type ScriptDeskApi,
  type ScriptDesktopApi,
} from "../src/browser/runner.ts";
import {
  DESKTOP_SCRIPT_API_METHODS,
  SCRIPT_API_METHODS,
} from "../src/browser/script-api.ts";
import { DeskError } from "../src/shared/errors.ts";
import { sleep } from "../src/shared/util.ts";

function fakeApi(calls: string[]): ScriptDeskApi {
  const api: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  for (const name of SCRIPT_API_METHODS) {
    api[name] = async (...args: unknown[]) => {
      calls.push(name);
      if (name === "click") throw new DeskError("STALE_REF", "stale");
      return { method: name, args };
    };
  }
  return api as unknown as ScriptDeskApi;
}

const meta = { space: "s", mode: "workspace" as const };

describe("runDeskScript", () => {
  it("returns results and logs and forwards API calls", async () => {
    const calls: string[] = [];
    const out = await runDeskScript(
      `const r = await desk.open("https://a.test", { newTab: true });
       console.log("opened", r.args[0]);
       try { await page.click("@e1"); } catch (e) { console.log("click failed", e.code); }
       return { space, mode, r };`,
      fakeApi(calls),
      meta,
    );
    assert.deepEqual(calls, ["open", "click"]);
    assert.deepEqual(out.logs, ["opened https://a.test", "click failed STALE_REF"]);
    assert.deepEqual(out.result, {
      space: "s",
      mode: "workspace",
      r: { method: "open", args: ["https://a.test", { newTab: true }] },
    });
  });

  it("reports script exceptions as SCRIPT_ERROR", async () => {
    await assert.rejects(
      runDeskScript(`throw new Error("nope")`, fakeApi([]), meta),
      (e: unknown) => e instanceof DeskError && e.code === "SCRIPT_ERROR" && /nope/.test(e.message),
    );
  });

  it("kills a synchronous infinite loop after await without blocking the daemon", async () => {
    let ticks = 0;
    const ticker = setInterval(() => ticks++, 10);
    try {
      await assert.rejects(
        runDeskScript(`await desk.tabs(); while (true) {}`, fakeApi([]), { ...meta, timeoutMs: 300 }),
        (e: unknown) => e instanceof DeskError && e.code === "SCRIPT_TIMEOUT",
      );
      assert.ok(ticks > 5, `event loop stayed responsive (ticks=${ticks})`);
    } finally {
      clearInterval(ticker);
    }
  });

  it("serves no further API calls after timing out", async () => {
    const calls: string[] = [];
    await assert.rejects(
      runDeskScript(`for (;;) { await desk.open("x"); await sleep(20); }`, fakeApi(calls), { ...meta, timeoutMs: 150 }),
      (e: unknown) => e instanceof DeskError && e.code === "SCRIPT_TIMEOUT",
    );
    const after = calls.length;
    await sleep(150);
    assert.equal(calls.length, after);
  });

  it("supports function arguments in page.eval and unwraps ActionResult.data", async () => {
    const captured: string[] = [];
    const api = fakeApi([]);
    api.eval = async (expression: string) => {
      captured.push(expression);
      return { outcome: "delivered", tabId: "t1", url: "https://a.test", title: "A", data: { sum: 7 } };
    };
    const out = await runDeskScript(
      `const res = await page.eval((a, b) => a + b, 3, 4);
       return res;`,
      api,
      meta,
    );
    assert.deepEqual(out.result, { sum: 7 });
    assert.equal(captured.length, 1);
    assert.match(captured[0], /^\(\(a, b\) => a \+ b\)\(3,4\)$/);
  });

  it("throws on outcome === 'refused' and rejects unknown option keys with suggestions", async () => {
    const api = fakeApi([]);
    api.click = async () => ({
      outcome: "refused",
      tabId: "t1",
      url: "https://a.test",
      title: "A",
      code: "COVERED",
      detail: "Target is covered by div.modal",
    });

    const out = await runDeskScript(
      `const errs = [];
       try { await page.click("@e1"); } catch (e) { errs.push({ code: e.code, msg: e.message }); }
       try { await page.read({ max: 100 }); } catch (e) { errs.push({ code: e.code, msg: e.message }); }
       try { await page.console({ errorsOnly: true }); } catch (e) { errs.push({ code: e.code, msg: e.message }); }
       try { await page.read("not-an-object"); } catch (e) { errs.push({ code: e.code, msg: e.message }); }
       return errs;`,
      api,
      meta,
    );
    const errs = out.result as Array<{ code: string; msg: string }>;
    assert.equal(errs.length, 4);
    assert.equal(errs[0].code, "COVERED");
    assert.match(errs[0].msg, /div\.modal/);
    assert.equal(errs[1].code, "INVALID_PARAMS");
    assert.match(errs[1].msg, /Did you mean 'maxChars'\?/);
    assert.equal(errs[2].code, "INVALID_PARAMS");
    assert.match(errs[2].msg, /Did you mean 'onlyErrors'\?/);
    assert.equal(errs[3].code, "INVALID_PARAMS");
    assert.match(errs[3].msg, /expected an object/);
  });

  it("isolates desktop.* from page.* in the same script and validates desktop option keys", async () => {
    const pageCalls: string[] = [];
    const desktopCalls: Array<{ name: string; args: unknown[] }> = [];
    const desktopApi: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
    for (const name of DESKTOP_SCRIPT_API_METHODS) {
      desktopApi[name] = async (...args: unknown[]) => {
        desktopCalls.push({ name, args });
        if (name === "type" && args[0] === "你好") {
          return {
            outcome: "refused",
            winId: "w1",
            title: "App",
            method: "wtype",
            code: "UNICODE_REQUIRES_FOCUS",
            detail: "Pass focus=true",
          };
        }
        if (name === "click" && args[0] === "@u9") {
          return {
            outcome: "refused",
            winId: "w1",
            title: "App",
            ref: "@u9",
            code: "DISABLED",
            detail: "Button is disabled",
          };
        }
        return { outcome: "delivered", method: `desktop.${name}`, args };
      };
    }

    const out = await runDeskScript(
      `await page.type("web-text");
       await desktop.launch("foot", { float: true, size: [800, 600] });
       await desktop.snapshot({ interactiveOnly: true, maxNodes: 50 });
       await desktop.read({ maxChars: 2000 });
       await desktop.fill("@u1", "你好 Omarchy", { clear: true, submit: true });
       await desktop.wait({ text: "已完成", role: "label", timeoutMs: 3000 });
       await desktop.type("ascii-text", { submit: true });
       const errs = [];
       try { await desktop.type("你好"); } catch (e) { errs.push(e.code); }
       try { await desktop.click("@u9"); } catch (e) { errs.push(e.code); }
       try { await desktop.snapshot({ max: 20 }); } catch (e) { errs.push(e.message); }
       try { await desktop.wait({ class: "foot" }); } catch (e) { errs.push(e.message); }
       await desktop.close({ force: true });
       return errs;`,
      fakeApi(pageCalls),
      meta,
      desktopApi as unknown as ScriptDesktopApi,
    );

    assert.deepEqual(pageCalls, ["type"]);
    assert.equal(desktopCalls[0].name, "launch");
    assert.deepEqual(desktopCalls[0].args, ["foot", [], { float: true, size: [800, 600] }]);
    assert.equal(desktopCalls[1].name, "snapshot");
    assert.deepEqual(desktopCalls[1].args, [{ interactiveOnly: true, maxNodes: 50 }]);
    assert.equal(desktopCalls[2].name, "read");
    assert.deepEqual(desktopCalls[2].args, [{ maxChars: 2000 }]);
    assert.equal(desktopCalls[3].name, "fill");
    assert.deepEqual(desktopCalls[3].args, ["@u1", "你好 Omarchy", { clear: true, submit: true }]);
    assert.equal(desktopCalls[4].name, "wait");
    assert.deepEqual(desktopCalls[4].args, [{ text: "已完成", role: "label", timeoutMs: 3000 }]);
    assert.equal(desktopCalls[5].name, "type");
    assert.deepEqual(desktopCalls[5].args, ["ascii-text", { submit: true }]);
    assert.equal(desktopCalls[8].name, "close");
    assert.deepEqual(desktopCalls[8].args, [undefined, { force: true }]);

    const errs = out.result as string[];
    assert.equal(errs[0], "UNICODE_REQUIRES_FOCUS");
    assert.equal(errs[1], "DISABLED");
    assert.match(errs[2], /Unknown option 'max' for desktop\.snapshot\(\)\. Did you mean 'maxNodes'\?/);
    assert.match(errs[3], /Unknown option 'class' for desktop\.wait\(\)\. Did you mean 'appClass'\?/);
  });
});
