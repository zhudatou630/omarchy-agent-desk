import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeskCore, optFiniteNumber } from "../src/daemon/core.ts";
import { UNOWNED_SPACE } from "../src/daemon/spaces.ts";
import { loadConfig } from "../src/shared/config.ts";
import { DeskError } from "../src/shared/errors.ts";
import { sleep } from "../src/shared/util.ts";
import type { CdpClient, CdpEvent, CdpTargetInfo } from "../src/browser/cdp.ts";

/** Minimal in-memory stand-in for CdpClient covering what DeskCore/actions use. */
class FakeCdp {
  targets: CdpTargetInfo[] = [];
  createDelayMs = 0;
  closeLagMs = 0; // real Chrome may still list a target briefly after closeTarget returns
  evalCount = 0;
  isConnected = true;
  private n = 0;
  private listeners = new Set<(ev: CdpEvent) => void>();

  constructor(initialUrls: string[] = []) {
    for (const url of initialUrls) this.targets.push(this.make(url));
  }

  private make(url: string): CdpTargetInfo {
    return { targetId: `T${++this.n}`, type: "page", url, title: "" };
  }

  async getPageTargets() {
    return this.targets.map((t) => ({ ...t }));
  }

  async createTarget(url = "about:blank") {
    const t = this.make(url);
    this.targets.push(t); // visible to getTargets before createTarget returns, like real Chrome
    if (this.createDelayMs) await sleep(this.createDelayMs);
    return t.targetId;
  }

  async closeTarget(id: string) {
    const remove = () => (this.targets = this.targets.filter((t) => t.targetId !== id));
    if (this.closeLagMs) setTimeout(remove, this.closeLagMs);
    else remove();
    return true;
  }

  async attachTarget(id: string) {
    return `S-${id}`;
  }

  getTargetIdForSession(s: string) {
    return s.slice(2);
  }

  onEvent(l: (ev: CdpEvent) => void) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  async send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    const target = this.targets.find((t) => `S-${t.targetId}` === sessionId);
    if (method === "Page.navigate") {
      if (target) target.url = String(params.url);
      setTimeout(() => {
        for (const l of this.listeners) {
          l({
            method: "Page.frameNavigated",
            params: { frame: { id: "F1", loaderId: "L1", url: target?.url ?? "" } },
            sessionId,
          });
          l({ method: "Page.loadEventFired", params: {}, sessionId });
        }
      }, 1);
      return { frameId: "F1", loaderId: "L1" };
    }
    if (method === "Runtime.evaluate") {
      const expr = String(params.expression);
      if (expr.includes("location.href")) return { result: { value: { url: target?.url ?? "", title: "" } } };
      this.evalCount++;
      return { result: { value: 42 } };
    }
    return {};
  }
}

function makeCore(fake: FakeCdp) {
  const dir = mkdtempSync(join(tmpdir(), "agent-desk-core-"));
  const core = new DeskCore({
    ...loadConfig(),
    workspaceCdpPort: 1,
    ephemeralCdpPort: 1,
    runtimeDir: dir,
    dataDir: dir,
    shotsDir: join(dir, "shots"),
  });
  const cdp = fake as unknown as CdpClient;
  core.lifecycle.ensureBrowser = async () => cdp;
  core.lifecycle.getClientIfConnected = () => cdp;
  return {
    core,
    cleanup: async () => {
      await core.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const tabsOf = (core: DeskCore, space: string) =>
  core.spaces.getSpaceTabs("workspace", space).map((t) => t.targetId).sort();

describe("DeskCore", () => {
  it("rejects invalid mode and the reserved unowned Space name", async () => {
    const { core, cleanup } = makeCore(new FakeCdp(["about:blank"]));
    try {
      await assert.rejects(core.invoke("tab.list", { mode: "ephemral" }), (e: unknown) => e instanceof DeskError && e.code === "INVALID_PARAMS");
      await assert.rejects(core.invoke("tab.list", { space: UNOWNED_SPACE }), (e: unknown) => e instanceof DeskError && e.code === "INVALID_PARAMS");
    } finally {
      await cleanup();
    }
  });

  it("gives concurrent Spaces distinct tabs (one claims the blank tab, one creates)", async () => {
    const fake = new FakeCdp(["about:blank"]);
    fake.createDelayMs = 30;
    const { core, cleanup } = makeCore(fake);
    try {
      await Promise.all([
        core.invoke("page.open", { space: "A", url: "https://a.test" }),
        core.invoke("page.open", { space: "B", url: "https://b.test" }),
      ]);
      const a = tabsOf(core, "A");
      const b = tabsOf(core, "B");
      assert.equal(a.length, 1);
      assert.equal(b.length, 1);
      assert.notEqual(a[0], b[0]);
    } finally {
      await cleanup();
    }
  });

  it("a tab created by Space A cannot be claimed by Space B mid-creation", async () => {
    const fake = new FakeCdp(["https://user.test"]); // no reusable blank tab
    fake.createDelayMs = 40;
    const { core, cleanup } = makeCore(fake);
    try {
      const aNew = core.invoke("tab.new", { space: "A" });
      await sleep(10); // A's target now exists in Chrome but createTarget hasn't returned
      const bOpen = core.invoke("page.open", { space: "B", url: "https://b.test" });
      await Promise.all([aNew, bOpen]);
      const a = tabsOf(core, "A");
      const b = tabsOf(core, "B");
      assert.equal(a.length, 1);
      assert.equal(b.length, 1);
      assert.notEqual(a[0], b[0]);
      assert.equal(core.spaces.getActiveTab("workspace", "A")?.targetId, a[0]);
    } finally {
      await cleanup();
    }
  });

  it("never closes the last workspace tab (creates an unowned placeholder first)", async () => {
    const fake = new FakeCdp(["about:blank"]);
    const { core, cleanup } = makeCore(fake);
    try {
      await core.invoke("page.open", { space: "A", url: "https://a.test" });
      await core.invoke("tab.close", { space: "A" });
      assert.equal(fake.targets.length, 1);
      assert.equal(fake.targets[0].url, "about:blank");
      assert.equal(core.spaces.getSpaceTabs("workspace", UNOWNED_SPACE).length, 1);

      await core.invoke("page.open", { space: "A", url: "https://a.test" });
      await core.invoke("space.close", { space: "A" });
      assert.equal(fake.targets.length, 1);
    } finally {
      await cleanup();
    }
  });

  it("concurrent space.close of the last two Spaces keeps workspace Chrome alive", async () => {
    const fake = new FakeCdp(["about:blank"]);
    const { core, cleanup } = makeCore(fake);
    try {
      await core.invoke("page.open", { space: "A", url: "https://a.test" });
      await core.invoke("page.open", { space: "B", url: "https://b.test" });
      assert.equal(fake.targets.length, 2);
      fake.closeLagMs = 30;
      await Promise.all([
        core.invoke("space.close", { space: "A" }),
        core.invoke("space.close", { space: "B" }),
      ]);
      await sleep(60);
      assert.equal(fake.targets.length, 1);
      assert.equal(fake.targets[0].url, "about:blank");
    } finally {
      await cleanup();
    }
  });

  it("a timed-out desk run never executes its queued actions later", async () => {
    const fake = new FakeCdp(["about:blank"]);
    const { core, cleanup } = makeCore(fake);
    try {
      await core.invoke("page.open", { space: "A", url: "https://a.test" });
      core.invoke("human.pause", {});
      await assert.rejects(
        core.invoke("script.run", { space: "A", code: "await desk.eval('1')", timeoutMs: 100 }),
        (e: unknown) => e instanceof DeskError && e.code === "SCRIPT_TIMEOUT",
      );
      core.invoke("human.resume", {});
      await sleep(50);
      assert.equal(fake.evalCount, 0);
    } finally {
      await cleanup();
    }
  });

  it("holds page.eval while paused", async () => {
    const { core, cleanup } = makeCore(new FakeCdp(["about:blank"]));
    try {
      await core.invoke("page.open", { space: "A", url: "https://a.test" });
      core.invoke("human.pause", {});
      let done = false;
      const p = core.invoke("page.eval", { space: "A", expression: "1" }).then(() => (done = true));
      await sleep(40);
      assert.equal(done, false);
      core.invoke("human.resume", {});
      await p;
      assert.equal(done, true);
    } finally {
      await cleanup();
    }
  });

  it("rejects relative screenshot paths and does not launch Chrome for tab.list", async () => {
    const { core, cleanup } = makeCore(new FakeCdp(["about:blank"]));
    try {
      await assert.rejects(
        core.invoke("page.screenshot", { space: "A", outPath: "out.png" }),
        (e: unknown) => e instanceof DeskError && e.code === "INVALID_PARAMS",
      );
      core.lifecycle.getClientIfConnected = () => null;
      core.lifecycle.ensureBrowser = async () => {
        throw new Error("must not launch");
      };
      const res = (await core.invoke("tab.list", { space: "A" })) as { tabs: unknown[] };
      assert.deepEqual(res.tabs, []);
    } finally {
      await cleanup();
    }
  });

  it("preserves AXTree state fields in snapshot refs and keeps refs stable across snapshots", async () => {
    const fake = new FakeCdp(["about:blank"]);
    let axCall = 0;
    const origSend = fake.send.bind(fake);
    fake.send = async (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
      if (method === "Accessibility.getFullAXTree") {
        axCall++;
        if (axCall === 1) {
          return {
            nodes: [
              { nodeId: "1", role: { value: "RootWebArea" }, childIds: ["2", "3"] },
              {
                nodeId: "2",
                role: { value: "option" },
                name: { value: "Agent Platform API" },
                description: { value: "Restricted by org policy" },
                properties: [
                  { name: "disabled", value: { value: true } },
                  { name: "selected", value: { value: false } },
                ],
                backendDOMNodeId: 701,
              },
              {
                nodeId: "3",
                role: { value: "checkbox" },
                name: { value: "Include credits" },
                properties: [{ name: "checked", value: { value: "true" } }],
                backendDOMNodeId: 702,
              },
            ],
          };
        }
        // Second snapshot removes node 701 and inserts node 703 before 702: 702 must keep @e2, 703 gets @e3.
        return {
          nodes: [
            { nodeId: "1", role: { value: "RootWebArea" }, childIds: ["4", "3"] },
            { nodeId: "4", role: { value: "button" }, name: { value: "Delete" }, backendDOMNodeId: 703 },
            {
              nodeId: "3",
              role: { value: "checkbox" },
              name: { value: "Include credits" },
              properties: [{ name: "checked", value: { value: "true" } }],
              backendDOMNodeId: 702,
            },
          ],
        };
      }
      return await origSend(method, params, sessionId);
    };

    const { core, cleanup } = makeCore(fake);
    try {
      await core.invoke("page.open", { space: "A", url: "https://a.test" });
      const s1 = (await core.invoke("page.snapshot", { space: "A", interactiveOnly: true })) as {
        refs: Array<{ ref: string; name: string; disabled?: boolean; checked?: boolean; description?: string }>;
      };
      assert.equal(s1.refs[0].ref, "@e1");
      assert.equal(s1.refs[0].disabled, true);
      assert.equal(s1.refs[0].description, "Restricted by org policy");
      assert.equal(s1.refs[1].ref, "@e2");
      assert.equal(s1.refs[1].checked, true);

      const s2 = (await core.invoke("page.snapshot", { space: "A", interactiveOnly: true })) as {
        refs: Array<{ ref: string; name: string }>;
      };
      const del = s2.refs.find((r) => r.name === "Delete");
      const chk = s2.refs.find((r) => r.name === "Include credits");
      assert.equal(del?.ref, "@e3");
      assert.equal(chk?.ref, "@e2");
    } finally {
      await cleanup();
    }
  });

  it("tab.use throws DeskError codes and respects pause only when claim=true", async () => {
    const fake = new FakeCdp(["https://human.test"]);
    const { core, cleanup } = makeCore(fake);
    try {
      const opened = (await core.invoke("page.open", { space: "A", url: "https://a.test" })) as { tabId: string };
      const allTabs = (await core.invoke("tab.list", { space: "B", all: true })) as {
        tabs: Array<{ tabId: string; space: string; url: string }>;
      };
      const humanTab = allTabs.tabs.find((t) => t.space === UNOWNED_SPACE)!;
      assert.ok(humanTab);

      await assert.rejects(
        core.invoke("tab.use", { space: "B", tabId: "t9999" }),
        (e: unknown) => e instanceof DeskError && e.code === "TAB_NOT_FOUND",
      );
      await assert.rejects(
        core.invoke("tab.use", { space: "B", tabId: opened.tabId }),
        (e: unknown) => e instanceof DeskError && e.code === "TAB_OWNED_BY_OTHER_SPACE",
      );

      // Pause desk: non-claiming tab.use completes immediately, claiming tab.use waits for resume.
      await core.invoke("human.pause", { reason: "2FA" });
      const viewRes = (await core.invoke("tab.use", { space: "B", tabId: humanTab.tabId })) as {
        tabId: string;
        space: string;
      };
      assert.equal(viewRes.tabId, humanTab.tabId);
      assert.equal(viewRes.space, UNOWNED_SPACE);

      let claimed = false;
      const claimPromise = core
        .invoke("tab.use", { space: "B", tabId: humanTab.tabId, claim: true })
        .then((r) => {
          claimed = true;
          return r as { tabId: string; space: string };
        });
      await sleep(40);
      assert.equal(claimed, false);
      assert.equal(core.spaces.getTab(humanTab.tabId)?.space, UNOWNED_SPACE);

      await core.invoke("human.resume", {});
      const claimRes = await claimPromise;
      assert.equal(claimed, true);
      assert.equal(claimRes.space, "B");
    } finally {
      await cleanup();
    }
  });

  it("ensureTab refuses mutating a human or foreign tab unless claimed or allowForeign=true", async () => {
    const fake = new FakeCdp(["https://human.test"]);
    const { core, cleanup } = makeCore(fake);
    try {
      const aTab = (await core.invoke("page.open", { space: "A", url: "https://a.test" })) as { tabId: string };
      const allTabs = (await core.invoke("tab.list", { space: "B", all: true })) as {
        tabs: Array<{ tabId: string; space: string }>;
      };
      const humanTab = allTabs.tabs.find((t) => t.space === UNOWNED_SPACE)!;

      // Explicit human tabId: read-only succeeds, mutation denied without allowForeign
      const consoleRes = (await core.invoke("page.console", { space: "B", tabId: humanTab.tabId })) as {
        tabId: string;
      };
      assert.equal(consoleRes.tabId, humanTab.tabId);
      await assert.rejects(
        core.invoke("page.eval", { space: "B", tabId: humanTab.tabId, expression: "1" }),
        (e: unknown) => e instanceof DeskError && e.code === "FOREIGN_TAB_DENIED",
      );

      // Active tab pointed at human tab via tab.use (without claim): mutation, screenshot, and console --clear denied
      await core.invoke("tab.use", { space: "B", tabId: humanTab.tabId });
      await assert.rejects(
        core.invoke("page.eval", { space: "B", expression: "1" }),
        (e: unknown) => e instanceof DeskError && e.code === "FOREIGN_TAB_DENIED",
      );
      await assert.rejects(
        core.invoke("page.screenshot", { space: "B" }),
        (e: unknown) => e instanceof DeskError && e.code === "FOREIGN_TAB_DENIED",
      );
      await assert.rejects(
        core.invoke("page.console", { space: "B", clear: true }),
        (e: unknown) => e instanceof DeskError && e.code === "FOREIGN_TAB_DENIED",
      );
      // With allowForeign=true: mutation succeeds while leaving tab unowned
      await core.invoke("page.eval", { space: "B", expression: "1", allowForeign: true });
      assert.equal(core.spaces.getTab(humanTab.tabId)?.space, UNOWNED_SPACE);

      // Explicit foreign Space tabId: denied without allowForeign
      await assert.rejects(
        core.invoke("page.eval", { space: "B", tabId: aTab.tabId, expression: "1" }),
        (e: unknown) => e instanceof DeskError && e.code === "TAB_OWNED_BY_OTHER_SPACE",
      );
      // Point B's activeTab at A's tab with allowForeign, then try BOTH reading and mutating without allowForeign
      await core.invoke("tab.use", { space: "B", tabId: aTab.tabId, allowForeign: true });
      await assert.rejects(
        core.invoke("page.eval", { space: "B", expression: "1" }),
        (e: unknown) => e instanceof DeskError && e.code === "TAB_OWNED_BY_OTHER_SPACE",
      );
      await assert.rejects(
        core.invoke("page.console", { space: "B" }),
        (e: unknown) => e instanceof DeskError && e.code === "TAB_OWNED_BY_OTHER_SPACE",
      );
      // Also: if B held human tab as active and A claims it, B's implicit read must be refused
      await core.invoke("tab.use", { space: "B", tabId: humanTab.tabId });
      await core.invoke("tab.use", { space: "A", tabId: humanTab.tabId, claim: true });
      await assert.rejects(
        core.invoke("page.console", { space: "B" }),
        (e: unknown) => e instanceof DeskError && e.code === "TAB_OWNED_BY_OTHER_SPACE",
      );
      // A now owns humanTab, so normal eval for A works
      await core.invoke("page.eval", { space: "A", tabId: humanTab.tabId, expression: "1" });
      assert.equal(fake.evalCount, 2);

      // Invalid clickCount values (0, -1, 5, 1.5) are rejected before queuing
      for (const badCount of [0, -1, 5, 1.5]) {
        await assert.rejects(
          core.invoke("page.click", { space: "A", ref: "@e1", clickCount: badCount }),
          (e: unknown) => e instanceof DeskError && e.code === "INVALID_PARAMS",
        );
      }

      // script.run rejects top-level tabId and winId (even empty strings) instead of silently ignoring them
      for (const badTarget of [{ tabId: aTab.tabId }, { tabId: "" }, { winId: "w1" }, { winId: "" }]) {
        await assert.rejects(
          core.invoke("script.run", { space: "A", ...badTarget, code: "return 1" }),
          (e: unknown) => e instanceof DeskError && e.code === "INVALID_PARAMS",
        );
      }
    } finally {
      await cleanup();
    }
  });

  it("re-checks tab ownership after attachTarget so concurrent claim blocks in-flight reads", async () => {
    const fake = new FakeCdp(["https://human.test"]);
    let releaseAttach!: () => void;
    let attachStarted!: () => void;
    const attachReady = new Promise<void>((r) => (attachStarted = r));
    const attachGate = new Promise<void>((r) => (releaseAttach = r));
    const origAttach = fake.attachTarget.bind(fake);
    let blockNext = true;
    fake.attachTarget = async (id: string) => {
      if (blockNext) {
        blockNext = false;
        attachStarted();
        await attachGate;
      }
      return await origAttach(id);
    };

    const { core, cleanup } = makeCore(fake);
    try {
      const list = (await core.invoke("tab.list", { space: "B", all: true })) as {
        tabs: Array<{ tabId: string; space: string }>;
      };
      const humanTab = list.tabs[0];

      // B starts reading humanTab; attachTarget pauses before completing
      const readP = core.invoke("page.console", { space: "B", tabId: humanTab.tabId });
      await attachReady;

      // A claims humanTab while B is awaiting attachTarget
      await core.invoke("tab.use", { space: "A", tabId: humanTab.tabId, claim: true });
      releaseAttach();

      // B must now be refused with TAB_OWNED_BY_OTHER_SPACE instead of reading A's tab
      await assert.rejects(
        readP,
        (e: unknown) => e instanceof DeskError && e.code === "TAB_OWNED_BY_OTHER_SPACE",
      );
    } finally {
      await cleanup();
    }
  });

  it("does not hold the target lock across page.wait sleeps so the owner Space can satisfy the condition", async () => {
    const fake = new FakeCdp(["about:blank"]);
    let ready = false;
    const origSend = fake.send.bind(fake);
    fake.send = async (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
      if (method === "Runtime.evaluate") {
        const expr = String(params.expression || "");
        if (expr.includes("document.querySelector")) {
          return {
            result: {
              value: ready ? { matched: true, url: "https://a.test", title: "" } : { matched: false },
            },
          };
        }
        if (expr === "window.__triggerReady = true") {
          ready = true;
          return { result: { value: true } };
        }
      }
      return await origSend(method, params, sessionId);
    };

    const { core, cleanup } = makeCore(fake);
    try {
      const aTab = (await core.invoke("page.open", { space: "A", url: "https://a.test" })) as { tabId: string };

      // Space B starts waiting on Space A's tab with allowForeign: true
      const waitP = core.invoke("page.wait", {
        space: "B",
        tabId: aTab.tabId,
        selector: "#ready",
        allowForeign: true,
        timeoutMs: 1500,
      }) as Promise<{ outcome: string }>;

      await new Promise((r) => setTimeout(r, 40));

      // Space A must be able to mutate its tab while B is between wait polls
      const evalRes = (await core.invoke("page.eval", {
        space: "A",
        tabId: aTab.tabId,
        expression: "window.__triggerReady = true",
      })) as { outcome: string };
      assert.equal(evalRes.outcome, "delivered");

      const waitRes = await waitP;
      assert.equal(waitRes.outcome, "delivered");
    } finally {
      await cleanup();
    }
  });

  it("preserves tab ownership when getPageTargets fails transiently during status/space.list", async () => {
    const fake = new FakeCdp(["about:blank"]);
    const { core, cleanup } = makeCore(fake);
    try {
      const aTab = (await core.invoke("page.open", { space: "A", url: "https://a.test" })) as { tabId: string };
      core.lifecycle.connectIfRunning = async () => fake as unknown as CdpClient;
      const origGet = fake.getPageTargets.bind(fake);
      fake.getPageTargets = async () => {
        throw new Error("transient CDP error");
      };
      await core.invoke("space.list", {});
      assert.equal(core.spaces.getTab(aTab.tabId)?.space, "A");
      fake.getPageTargets = origGet;
    } finally {
      await cleanup();
    }
  });

  it("serializes cross-Space mutations targeting the same tab on target:<targetId>", async () => {
    const fake = new FakeCdp(["about:blank"]);
    const events: string[] = [];
    const origSend = fake.send.bind(fake);
    fake.send = async (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
      if (method === "Runtime.evaluate" && !String(params.expression).includes("location.href")) {
        const tag = String(params.expression);
        events.push(`start:${tag}`);
        await sleep(30);
        events.push(`end:${tag}`);
        return { result: { value: tag } };
      }
      return await origSend(method, params, sessionId);
    };

    const { core, cleanup } = makeCore(fake);
    try {
      const aTab = (await core.invoke("page.open", { space: "A", url: "https://a.test" })) as { tabId: string };
      await Promise.all([
        core.invoke("page.eval", { space: "A", tabId: aTab.tabId, expression: "A" }),
        core.invoke("page.eval", { space: "B", tabId: aTab.tabId, expression: "B", allowForeign: true }),
      ]);
      // Strict non-interleaving: first op must end before second op starts
      assert.equal(events.length, 4);
      assert.equal(events[0].replace("start:", ""), events[1].replace("end:", ""));
      assert.equal(events[2].replace("start:", ""), events[3].replace("end:", ""));
    } finally {
      await cleanup();
    }
  });

  it("optFiniteNumber ignores NaN, Infinity, and non-numbers safely", async () => {
    assert.equal(optFiniteNumber(42), 42);
    assert.equal(optFiniteNumber(0), 0);
    assert.equal(optFiniteNumber(-3.5), -3.5);
    assert.equal(optFiniteNumber(Number.NaN), undefined);
    assert.equal(optFiniteNumber(Number.POSITIVE_INFINITY), undefined);
    assert.equal(optFiniteNumber(Number.NEGATIVE_INFINITY), undefined);
    assert.equal(optFiniteNumber("42"), undefined);
    assert.equal(optFiniteNumber(undefined), undefined);
    assert.equal(optFiniteNumber(null), undefined);

    const fake = new FakeCdp(["about:blank"]);
    const { core, cleanup } = makeCore(fake);
    try {
      await core.invoke("page.open", { space: "A", url: "https://a.test" });
      const res = (await core.invoke("page.console", {
        space: "A",
        limit: Number.NaN,
      })) as { count: number; entries: unknown[] };
      assert.equal(res.count, 0);
      assert.deepEqual(res.entries, []);
    } finally {
      await cleanup();
    }
  });

  it("browser.open ensures workspace Chrome, opens optional URL as human tab, and shows special:agent idempotently", async () => {
    const fake = new FakeCdp(["about:blank"]);
    const { core, cleanup } = makeCore(fake);
    const evalCalls: string[] = [];
    let specialVisible = false;
    core.desktop.getExec = () => ({
      isHyprlandAvailable: async () => true,
      runFile: async (_file: string, args: string[]) => {
        if (args[0] === "clients") {
          return { stdout: JSON.stringify([{ pid: 123, class: "omarchy-agent-chrome", initialClass: "omarchy-agent-chrome", title: "Chrome", workspace: { id: -99, name: "special:agent" } }]), stderr: "" };
        }
        if (args[0] === "activewindow") {
          return { stdout: JSON.stringify({}), stderr: "" };
        }
        if (args[0] === "monitors") {
          return { stdout: JSON.stringify([{ specialWorkspace: specialVisible ? { id: -99, name: "special:agent" } : { id: 0, name: "" } }]), stderr: "" };
        }
        if (args[0] === "eval") {
          evalCalls.push(args[1]);
          if (args[1].includes("toggle_special")) specialVisible = !specialVisible;
          return { stdout: "ok\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      runFileSync: () => ({ status: 0, stdout: "", stderr: "" }),
      spawnStdin: async () => ({ exitCode: 0 }),
      readProcessCgroup: () => null,
    });

    try {
      // Ephemeral mode is rejected
      await assert.rejects(
        core.invoke("browser.open", { mode: "ephemeral" }),
        (e: unknown) => e instanceof DeskError && e.code === "INVALID_PARAMS",
      );

      // First call reveals hidden drawer and focuses Agent Chrome without creating an extra tab
      const first = (await core.invoke("browser.open", {})) as {
        connected: boolean;
        shown: boolean;
        tabId?: string;
      };
      assert.equal(first.connected, true);
      assert.equal(first.shown, true);
      assert.equal(first.tabId, undefined);
      assert.equal(evalCalls.filter((c) => c.includes("toggle_special")).length, 1);
      assert.equal(evalCalls.filter((c) => c.includes("hl.dsp.focus")).length, 1);

      // Second call while drawer is already visible does NOT toggle it closed, and opens URL in human pool
      const second = (await core.invoke("browser.open", { url: "github.com" })) as {
        connected: boolean;
        shown: boolean;
        tabId?: string;
        url?: string;
      };
      assert.equal(second.connected, true);
      assert.equal(second.shown, true);
      assert.equal(second.url, "https://github.com");
      assert.ok(second.tabId);
      assert.equal(core.spaces.getTab(second.tabId)?.space, UNOWNED_SPACE);
      assert.equal(evalCalls.filter((c) => c.includes("toggle_special")).length, 1);
    } finally {
      await cleanup();
    }
  });
});
