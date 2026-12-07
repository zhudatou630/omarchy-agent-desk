import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildSnapshotFromAxTree, type RawAxNode } from "../src/browser/snapshot.ts";

describe("buildSnapshotFromAxTree", () => {
  it("prunes generic wrappers, assigns @eN refs to interactive nodes, and redacts password values", () => {
    const raw: RawAxNode[] = [
      { nodeId: "1", role: { value: "RootWebArea" }, childIds: ["2", "3", "6"] },
      { nodeId: "2", role: { value: "generic" }, childIds: ["4", "5"] },
      { nodeId: "3", role: { value: "heading" }, name: { value: "Sign in" }, properties: [{ name: "level", value: { value: 1 } }] },
      { nodeId: "4", role: { value: "textbox" }, name: { value: "Username" }, value: { value: "alice" }, backendDOMNodeId: 101 },
      { nodeId: "5", role: { value: "textbox" }, name: { value: "Password" }, value: { value: "s3cr3t!" }, backendDOMNodeId: 102 },
      { nodeId: "6", role: { value: "button" }, name: { value: "Submit" }, backendDOMNodeId: 103, childIds: ["7"] },
      { nodeId: "7", role: { value: "StaticText" }, name: { value: "Submit" } },
    ];

    const snap = buildSnapshotFromAxTree(raw);
    assert.equal(snap.nodes.length, 3);
    assert.equal(snap.nodes[0].ref, "@e1");
    assert.equal(snap.nodes[0].value, "alice");
    assert.equal(snap.nodes[1].ref, "@e2");
    assert.equal(snap.nodes[1].value, "***");
    assert.equal(snap.nodes[2].ref, "@e3");
    assert.equal(snap.refToBackendNodeId.get("@e3"), 103);

    // Duplicate StaticText inside button should be suppressed
    assert.ok(snap.text.includes('h1 "Sign in"'));
    assert.ok(snap.text.includes('[@e2] textbox "Password" val="***"'));
    assert.ok(!snap.text.includes("s3cr3t!"));
    assert.equal(snap.text.split("Submit").length - 1, 1);
  });

  it("supports interactiveOnly mode and never assigns refs to editable StaticText", () => {
    const raw: RawAxNode[] = [
      { nodeId: "1", role: { value: "RootWebArea" }, childIds: ["2", "3", "4"] },
      { nodeId: "2", role: { value: "StaticText" }, name: { value: "Some paragraph" } },
      {
        nodeId: "3",
        role: { value: "StaticText" },
        name: { value: "Inherited editable text" },
        properties: [{ name: "editable", value: { value: "plaintext" } }],
        backendDOMNodeId: 200,
      },
      { nodeId: "4", role: { value: "link" }, name: { value: "Docs" }, backendDOMNodeId: 201 },
    ];

    const snap = buildSnapshotFromAxTree(raw, { interactiveOnly: true });
    assert.equal(snap.nodes.length, 1);
    assert.equal(snap.nodes[0].role, "link");
    assert.ok(!snap.text.includes("Some paragraph"));
    assert.ok(!snap.text.includes("Inherited editable text"));
    assert.ok(snap.text.includes('[@e1] link "Docs"'));
  });

  it("supports custom stable ref allocator", () => {
    const raw: RawAxNode[] = [
      { nodeId: "1", role: { value: "RootWebArea" }, childIds: ["2", "3"] },
      { nodeId: "2", role: { value: "button" }, name: { value: "Save" }, backendDOMNodeId: 500 },
      { nodeId: "3", role: { value: "button" }, name: { value: "Delete" }, backendDOMNodeId: 600 },
    ];
    const seen = new Map<number, string>([[600, "@e9"]]);
    let next = 10;
    const snap = buildSnapshotFromAxTree(raw, {
      allocateRef: (id) => {
        const cur = seen.get(id);
        if (cur) return cur;
        const fresh = `@e${next++}`;
        seen.set(id, fresh);
        return fresh;
      },
    });
    assert.equal(snap.nodes[0].ref, "@e10");
    assert.equal(snap.nodes[1].ref, "@e9");
  });
});
