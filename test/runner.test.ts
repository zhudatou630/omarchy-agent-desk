import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runDeskScript, type ScriptDeskApi } from "../src/browser/runner.ts";
import { SCRIPT_API_METHODS } from "../src/browser/script-api.ts";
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
});
