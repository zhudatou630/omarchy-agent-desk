import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MAX_TAB_REF_CACHE, SpaceManager, UNOWNED_SPACE } from "../src/daemon/spaces.ts";
import { SpaceQueue } from "../src/daemon/queue.ts";
import { DeskError } from "../src/shared/errors.ts";
import { sleep } from "../src/shared/util.ts";

describe("SpaceManager", () => {
  it("isolates tabs per Space and tracks human tabs separately", () => {
    const sm = new SpaceManager();
    const t1 = sm.registerTarget("workspace", "alpha", { targetId: "tgt-1", url: "https://a.test", title: "A" });
    const t2 = sm.registerTarget("workspace", "beta", { targetId: "tgt-2", url: "https://b.test", title: "B" });

    sm.syncTargets("workspace", [
      { targetId: "tgt-1", type: "page", url: "https://a.test", title: "A" },
      { targetId: "tgt-2", type: "page", url: "https://b.test", title: "B" },
      { targetId: "tgt-3", type: "page", url: "https://human.test", title: "Human" },
    ]);

    assert.equal(sm.listTabs("workspace", "alpha").length, 1);
    assert.equal(sm.listTabs("workspace", "beta").length, 1);
    assert.equal(sm.listTabs("workspace", undefined, true).length, 3);

    // Space beta cannot switch to space alpha's tab unless allowForeign=true
    assert.throws(
      () => sm.setActiveTab("workspace", "beta", t1.tabId),
      (e: unknown) => e instanceof DeskError && e.code === "TAB_OWNED_BY_OTHER_SPACE" && /belongs to space 'alpha'/.test(e.message),
    );
    assert.throws(
      () => sm.setActiveTab("workspace", "beta", "t999"),
      (e: unknown) => e instanceof DeskError && e.code === "TAB_NOT_FOUND",
    );
    assert.equal(sm.getActiveTab("workspace", "beta")?.tabId, t2.tabId);

    // Snapshot refs store & resolve cleanly
    sm.storeSnapshotRefs(t1.tabId, new Map([["@e1", 555]]));
    assert.equal(sm.resolveRef(t1.tabId, "@e1"), 555);
    assert.equal(sm.resolveRef(t1.tabId, "e1"), 555);
    assert.equal(sm.resolveRef(t1.tabId, "@e99"), undefined);
  });

  it("allocates stable monotonic refs per tab and never remaps stale refs on navigation", () => {
    const sm = new SpaceManager();
    const t = sm.registerTarget("workspace", "alpha", { targetId: "tgt-1", url: "https://a.test" });

    // Same DOM node keeps its ref across snapshots; new nodes get monotonic refs.
    const r1 = sm.allocateRef(t.tabId, 100);
    const r2 = sm.allocateRef(t.tabId, 200);
    assert.equal(r1, "@e1");
    assert.equal(r2, "@e2");
    assert.equal(sm.allocateRef(t.tabId, 200), "@e2");
    assert.equal(sm.allocateRef(t.tabId, 300), "@e3");
    assert.equal(sm.resolveRef(t.tabId, "@e1"), 100);
    assert.equal(sm.resolveRef(t.tabId, "@e2"), 200);

    // After navigation clearRefs, old refs fail cleanly and new refs do not reuse old numbers.
    sm.clearRefs(t.tabId);
    assert.equal(sm.resolveRef(t.tabId, "@e1"), undefined);
    const rAfterNav = sm.allocateRef(t.tabId, 999);
    assert.equal(rAfterNav, "@e4");
    assert.equal(sm.resolveRef(t.tabId, "@e4"), 999);
  });

  it("files unknown targets as unowned in both modes (never as an agent Space)", () => {
    const sm = new SpaceManager();
    sm.syncTargets("ephemeral", [{ targetId: "e-1", type: "page", url: "about:blank", title: "" }]);
    assert.equal(sm.getSpaceTabs("ephemeral", "default").length, 0);
    assert.equal(sm.getSpaceTabs("ephemeral", UNOWNED_SPACE).length, 1);
  });

  it("claiming a tab removes it from the previous owner's active slot", () => {
    const sm = new SpaceManager();
    const t = sm.registerTarget("ephemeral", "default", { targetId: "e-1", url: "about:blank" });
    assert.equal(sm.getActiveTab("ephemeral", "default")?.tabId, t.tabId);
    sm.claimTabForSpace(t.tabId, "foo");
    assert.equal(sm.getActiveTab("ephemeral", "default"), undefined);
    assert.equal(sm.getActiveTab("ephemeral", "foo")?.tabId, t.tabId);
  });

  it("registerTarget reclaims a target a concurrent sync filed as unowned", () => {
    const sm = new SpaceManager();
    // Space A created tgt-9, but Space B's syncTargets saw it first.
    sm.syncTargets("workspace", [{ targetId: "tgt-9", type: "page", url: "about:blank", title: "" }]);
    assert.equal(sm.getSpaceTabs("workspace", UNOWNED_SPACE).length, 1);
    const tab = sm.registerTarget("workspace", "A", { targetId: "tgt-9", url: "about:blank" });
    assert.equal(tab.space, "A");
    assert.equal(sm.getActiveTab("workspace", "A")?.tabId, tab.tabId);
    assert.equal(sm.getSpaceTabs("workspace", UNOWNED_SPACE).length, 0);
  });

  it("popups inherit their opener's Space", () => {
    const sm = new SpaceManager();
    const opener = sm.registerTarget("workspace", "A", { targetId: "tgt-1", url: "https://a.test" });
    sm.syncTargets("workspace", [
      { targetId: "tgt-1", type: "page", url: "https://a.test", title: "" },
      { targetId: "tgt-2", type: "page", url: "https://sso.test", title: "", openerId: "tgt-1" },
    ]);
    const popup = sm.getSpaceTabs("workspace", "A").find((t) => t.targetId === "tgt-2");
    assert.ok(popup);
    // Popup does not steal the active slot.
    assert.equal(sm.getActiveTab("workspace", "A")?.tabId, opener.tabId);
  });

  it("reports idle agent Spaces but never the unowned pool", () => {
    const sm = new SpaceManager();
    sm.registerTarget("workspace", "A", { targetId: "a" });
    sm.registerTarget("workspace", UNOWNED_SPACE, { targetId: "h" });
    const later = Date.now() + 10_000;
    assert.deepEqual(sm.getIdleSpaces(5_000, later), [{ mode: "workspace", name: "A" }]);
    assert.deepEqual(sm.getIdleSpaces(60_000, later), []);
  });

  it("storeSnapshotRefs evicts stale refs once per-tab cache exceeds MAX_TAB_REF_CACHE (4096)", () => {
    const sm = new SpaceManager();
    const tab = sm.registerTarget("workspace", "spa", { targetId: "tgt-spa", url: "https://spa.test" });

    // Populate MAX_TAB_REF_CACHE refs via allocateRef (simulating churn on a long-lived SPA)
    const firstBatch = new Map<string, number>();
    for (let i = 1; i <= MAX_TAB_REF_CACHE; i++) {
      const ref = sm.allocateRef(tab.tabId, i);
      firstBatch.set(ref, i);
    }
    sm.storeSnapshotRefs(tab.tabId, firstBatch);
    assert.equal(sm.resolveRef(tab.tabId, "@e1"), 1);
    assert.equal(sm.resolveRef(tab.tabId, `@e${MAX_TAB_REF_CACHE}`), MAX_TAB_REF_CACHE);

    // Next snapshot keeps only 2 nodes (one existing, one brand-new) -> pushes size to 4097 -> evicts all stale refs
    const keptExistingRef = sm.allocateRef(tab.tabId, 42);
    const freshRef = sm.allocateRef(tab.tabId, 99_999);
    const latest = new Map<string, number>([
      [keptExistingRef, 42],
      [freshRef, 99_999],
    ]);
    const snapId = sm.storeSnapshotRefs(tab.tabId, latest);
    assert.equal(snapId, 2);
    assert.equal(sm.resolveRef(tab.tabId, keptExistingRef), 42);
    assert.equal(sm.resolveRef(tab.tabId, freshRef), 99_999);
    assert.equal(sm.resolveRef(tab.tabId, "@e1"), undefined);
    assert.equal(sm.resolveRef(tab.tabId, `@e${MAX_TAB_REF_CACHE}`), undefined);

    // Evicted backendNodeId gets a brand-new monotonic ref if it reappears (never reuses @e1)
    const reallocated = sm.allocateRef(tab.tabId, 1);
    assert.equal(reallocated, `@e${MAX_TAB_REF_CACHE + 2}`);
  });
});

describe("SpaceQueue", () => {
  it("serializes same-space tasks and pauses respectPause tasks until resumed", async () => {
    const q = new SpaceQueue();
    const order: string[] = [];

    q.pause("2FA");
    const pausedTask = q.run(
      "workspace:s1",
      async () => {
        order.push("mutating");
        return "done";
      },
      { respectPause: true },
    );

    const readTask = q.run(
      "workspace:s2",
      async () => {
        order.push("readonly");
      },
      { respectPause: false },
    );

    await readTask;
    await sleep(30);
    assert.deepEqual(order, ["readonly"]);

    q.resume();
    assert.equal(await pausedTask, "done");
    assert.deepEqual(order, ["readonly", "mutating"]);
  });

  it("cancels a task whose signal aborts before it starts", async () => {
    const q = new SpaceQueue();
    const ac = new AbortController();
    let ran = false;
    q.pause("takeover");
    const task = q.run("k", async () => {
      ran = true;
    }, { respectPause: true, signal: ac.signal });
    ac.abort();
    await assert.rejects(task, /cancelled/i);
    q.resume();
    await sleep(10);
    assert.equal(ran, false);
  });

  it("runs same-key tasks in order and isolates failures", async () => {
    const q = new SpaceQueue();
    const order: number[] = [];
    const a = q.run("k", async () => {
      await sleep(20);
      order.push(1);
      throw new Error("boom");
    });
    const b = q.run("k", async () => {
      order.push(2);
      return "ok";
    });
    await assert.rejects(a, /boom/);
    assert.equal(await b, "ok");
    assert.deepEqual(order, [1, 2]);
  });
});
