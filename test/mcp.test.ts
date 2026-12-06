import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon } from "../src/daemon/server.ts";

describe("Streamable HTTP MCP server", () => {
  it("handles initialize, notifications/initialized, tools/list, status tool call, GET 405, and DELETE 204", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-desk-test-"));
    const port = 29880 + Math.floor(Math.random() * 1000);
    const daemon = await startDaemon({
      runtimeDir: dir,
      socketPath: join(dir, "deskd.sock"),
      pidFile: join(dir, "deskd.pid"),
      dataDir: dir,
      workspaceProfileDir: join(dir, "profile"),
      shotsDir: join(dir, "shots"),
      httpHost: "127.0.0.1",
      httpPort: port,
    });

    const baseUrl = `http://127.0.0.1:${port}/mcp`;
    try {
      // 1. initialize
      const initRes = await fetch(baseUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
        }),
      });
      assert.equal(initRes.status, 200);
      const sessionId = initRes.headers.get("mcp-session-id");
      assert.ok(sessionId && sessionId.length > 8);
      const initJson = (await initRes.json()) as { result: { serverInfo: { name: string } } };
      assert.equal(initJson.result.serverInfo.name, "omarchy-agent-desk");

      // 2. notifications/initialized -> 202
      const notifRes = await fetch(baseUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "mcp-session-id": sessionId },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });
      assert.equal(notifRes.status, 202);

      // 3. GET -> 405
      const getRes = await fetch(baseUrl, {
        method: "GET",
        headers: { "mcp-session-id": sessionId },
      });
      assert.equal(getRes.status, 405);

      // 4. tools/list
      const listRes = await fetch(baseUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "mcp-session-id": sessionId },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
      const toolNames = listJson.result.tools.map((t) => t.name);
      assert.ok(toolNames.includes("open"));
      assert.ok(toolNames.includes("snapshot"));
      assert.ok(toolNames.includes("script_run"));

      // 5. tools/call status
      const callRes = await fetch(baseUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "mcp-session-id": sessionId },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "status", arguments: {} },
        }),
      });
      assert.equal(callRes.status, 200);
      const callJson = (await callRes.json()) as {
        result: { isError: boolean; structuredContent: { pid: number; mcpEndpoint: string } };
      };
      assert.equal(callJson.result.isError, false);
      assert.equal(callJson.result.structuredContent.pid, process.pid);

      // 6. DELETE -> 204
      const delRes = await fetch(baseUrl, {
        method: "DELETE",
        headers: { "mcp-session-id": sessionId },
      });
      assert.equal(delRes.status, 204);
    } finally {
      await daemon.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
