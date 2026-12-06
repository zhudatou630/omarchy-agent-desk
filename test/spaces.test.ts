import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SpaceManager } from "../src/daemon/spaces.ts";
import { SpaceQueue } from "../src/daemon/queue.ts";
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
    assert.throws(() => sm.setActiveTab("workspace", "beta", t1.tabId), /belongs to space 'alpha'/);
    assert.equal(sm.getActiveTab("workspace", "beta")?.tabId, t2.tabId);

    // Snapshot refs store & resolve cleanly
    sm.storeSnapshotRefs(t1.tabId, new Map([["@e1", 555]]));
    assert.equal(sm.resolveRef(t1.tabId, "@e1"), 555);
    assert.equal(sm.resolveRef(t1.tabId, "e1"), 555);
    assert.equal(sm.resolveRef(t1.tabId, "@e99"), undefined);
  });
});

describe("SpaceQueue", () => {
  it("serializes same-space tasks and pauses mutating tasks until resumed", async () => {
    const q = new SpaceQueue();
    const order: string[] = [];

    q.pause("2FA");
    const mutatingTask = q.run(
      "workspace:s1",
      async () => {
        order.push("mutating");
        return "done";
      },
      { mutating: true },
    );

    const readTask = q.run(
      "workspace:s2",
      async () => {
        order.push("readonly");
      },
      { mutating: false },
    );

    await readTask;
    await sleep(30);
    assert.deepEqual(order, ["readonly"]);

    q.resume();
    assert.equal(await mutatingTask, "done");
    assert.deepEqual(order, ["readonly", "mutating"]);
  });
});
