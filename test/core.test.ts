import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeskCore } from "../src/daemon/core.ts";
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
        for (const l of this.listeners) l({ method: "Page.loadEventFired", params: {}, sessionId });
      }, 1);
      return { loaderId: "L1" };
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
});
