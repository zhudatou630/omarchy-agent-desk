import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon } from "../src/daemon/server.ts";
import { encodeSpaceHex } from "../src/hyprland/windows.ts";

function testConfig() {
  const dir = mkdtempSync(join(tmpdir(), "agent-desk-test-"));
  const port = 29880 + Math.floor(Math.random() * 1000);
  return {
    dir,
    port,
    config: {
      runtimeDir: dir,
      socketPath: join(dir, "deskd.sock"),
      pidFile: join(dir, "deskd.pid"),
      dataDir: dir,
      workspaceProfileDir: join(dir, "profile"),
      shotsDir: join(dir, "shots"),
      httpHost: "127.0.0.1",
      httpPort: port,
    },
  };
}

function rawRequest(
  port: number,
  opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string },
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method: opts.method ?? "POST", path: opts.path ?? "/mcp", headers: opts.headers },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("error", reject);
    req.end(opts.body);
  });
}

function unixRpc(socketPath: string, method: string): Promise<{ ok: boolean }> {
  return new Promise((resolve, reject) => {
    const c = net.createConnection(socketPath);
    let buf = "";
    c.setEncoding("utf8");
    c.on("connect", () => c.write(`${JSON.stringify({ id: "1", method, params: {} })}\n`));
    c.on("data", (d) => {
      buf += d;
      if (buf.includes("\n")) {
        c.end();
        resolve(JSON.parse(buf.slice(0, buf.indexOf("\n"))));
      }
    });
    c.on("error", reject);
  });
}

describe("loopback HTTP hardening", () => {
  it("rejects cross-origin, rebinding, and non-JSON requests; /rpc is gone", async () => {
    const { dir, port, config } = testConfig();
    const daemon = await startDaemon(config);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const json = { "content-type": "application/json" };
    try {
      assert.equal(await rawRequest(port, { headers: { ...json, origin: "https://evil.test" }, body }), 403);
      assert.equal(await rawRequest(port, { headers: { ...json, origin: "null" }, body }), 403);
      assert.equal(await rawRequest(port, { headers: { ...json, host: "evil.test:" + port }, body }), 403);
      assert.equal(await rawRequest(port, { headers: { "content-type": "text/plain" }, body }), 403);
      assert.equal(await rawRequest(port, { headers: {}, body }), 403);
      assert.equal(await rawRequest(port, { path: "/rpc", headers: json, body: "{}" }), 404);
      assert.equal(await rawRequest(port, { headers: json, body }), 200);
      assert.equal(await rawRequest(port, { headers: { ...json, host: `localhost:${port}`, origin: `http://localhost:${port}` }, body }), 200);
    } finally {
      await daemon.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a second daemon fails without breaking the first one's socket", async () => {
    const { dir, port, config } = testConfig();
    const first = await startDaemon(config);
    try {
      // Same HTTP port: fails on the port lock before touching the socket.
      await assert.rejects(startDaemon(config), /EADDRINUSE/);
      // Different port, same socket: refuses because the socket is live.
      await assert.rejects(startDaemon({ ...config, httpPort: port + 1 }), /already serving/);
      assert.equal((await unixRpc(config.socketPath, "space.list")).ok, true);
    } finally {
      await first.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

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
      assert.ok(toolNames.includes("desktop_windows"));
      assert.ok(toolNames.includes("desktop_launch"));
      assert.ok(toolNames.includes("desktop_snapshot"));
      assert.ok(toolNames.includes("desktop_read"));
      assert.ok(toolNames.includes("desktop_click"));
      assert.ok(toolNames.includes("desktop_fill"));
      assert.ok(toolNames.includes("desktop_shot"));
      assert.ok(toolNames.includes("desktop_key"));
      assert.ok(toolNames.includes("desktop_type"));
      assert.ok(toolNames.includes("desktop_clipboard"));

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

      // 6. tools/call desktop_snapshot & desktop_shot (inlineImage) + DELETE session desktop cleanup
      const sessionSpace = `mcp-${sessionId.slice(0, 8)}`;
      const unitName = `agent-desk-app-${encodeSpaceHex(sessionSpace)}-mcp1.scope`;
      const stoppedUnits: string[] = [];
      let liveClients = [
        {
          address: "0x9901",
          stableId: "18000991",
          pid: 9901,
          class: "io.agentdesk.McpApp",
          title: "McpApp",
          workspace: { id: -99, name: "special:agent" },
          tags: ["agent-desk*"],
        },
      ];
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      );

      daemon.core.desktop.setExec({
        isHyprlandAvailable: async () => true,
        readProcessCgroup: (pid) => (pid === 9901 ? `0::/app.slice/${unitName}` : null),
        spawnStdin: async () => ({ exitCode: 0 }),
        runFile: async (file, args) => {
          if (file === "hyprctl") {
            if (args[0] === "clients") return { stdout: JSON.stringify(liveClients), stderr: "" };
            if (args[0] === "activewindow") return { stdout: "{}", stderr: "" };
            if (args[0] === "monitors") {
              return { stdout: JSON.stringify([{ name: "eDP-1", dpmsStatus: true }]), stderr: "" };
            }
            if (args[0] === "eval") {
              if ((args[1] || "").includes("window.close")) liveClients = [];
              return { stdout: "ok\n", stderr: "" };
            }
          }
          if (file === "prlimit") {
            writeFileSync(args[args.length - 1], tinyPng);
            return { stdout: "", stderr: "" };
          }
          if (file === "systemctl" && args[1] === "list-units") {
            return { stdout: "", stderr: "" };
          }
          if (file === "systemctl" && args[1] === "show") {
            return { stdout: "inactive\n", stderr: "" };
          }
          if (file === "systemctl" && args[1] === "stop") {
            stoppedUnits.push(...args.slice(2));
            return { stdout: "", stderr: "" };
          }
          return { stdout: "", stderr: "" };
        },
      });
      daemon.core.desktop.setAtspiRunner(async () => ({
        ok: true,
        busName: ":1.77",
        toolkit: "gtk",
        appPid: 9901,
        truncated: false,
        root: {
          busName: ":1.77",
          path: "/app/win",
          role: "frame",
          name: "McpApp",
          description: "",
          states: ["showing", "visible", "sensitive"],
          interfaces: ["Accessible", "Component"],
          actions: [],
          children: [
            {
              busName: ":1.77",
              path: "/app/btn",
              role: "button",
              name: "SubmitMcp",
              description: "",
              states: ["showing", "visible", "sensitive"],
              interfaces: ["Accessible", "Action", "Component"],
              actions: ["click"],
              children: [],
            },
          ],
        },
      }));

      const snapCall = await fetch(baseUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "mcp-session-id": sessionId },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "desktop_snapshot", arguments: { interactiveOnly: true } },
        }),
      });
      assert.equal(snapCall.status, 200);
      const snapJson = (await snapCall.json()) as {
        result: { isError: boolean; structuredContent: { nodeCount: number; refs: Array<{ ref: string; name: string }> } };
      };
      assert.equal(snapJson.result.isError, false);
      assert.equal(snapJson.result.structuredContent.nodeCount, 1);
      assert.equal(snapJson.result.structuredContent.refs[0].name, "SubmitMcp");

      const shotCall = await fetch(baseUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "mcp-session-id": sessionId },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "desktop_shot", arguments: { inlineImage: true } },
        }),
      });
      assert.equal(shotCall.status, 200);
      const shotJson = (await shotCall.json()) as {
        result: { isError: boolean; content: Array<{ type: string; mimeType?: string }> };
      };
      assert.equal(shotJson.result.isError, false);
      assert.equal(shotJson.result.content.some((c) => c.type === "image" && c.mimeType === "image/png"), true);

      // 7. DELETE -> 204 and releases session's launched desktop window + scope unit
      const delRes = await fetch(baseUrl, {
        method: "DELETE",
        headers: { "mcp-session-id": sessionId },
      });
      assert.equal(delRes.status, 204);
      assert.equal(liveClients.length, 0);
      assert.deepEqual(stoppedUnits, [unitName]);
    } finally {
      await daemon.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
