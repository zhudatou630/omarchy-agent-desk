import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CdpClient, type CdpEvent } from "../src/browser/cdp.ts";
import { TelemetryStore } from "../src/browser/telemetry.ts";
import { DeskCore } from "../src/daemon/core.ts";
import { loadConfig } from "../src/shared/config.ts";
import { shellQuote, sleep } from "../src/shared/util.ts";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeWsText(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

interface MockCdpRequest {
  id: number;
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

/**
 * Tiny zero-dependency RFC 6455 mock CDP server (HTTP /json/version + WebSocket) for unit tests.
 */
async function startMockCdpServer(
  onRequest: (req: MockCdpRequest, sendEvent: (ev: Record<string, unknown>) => void) => Promise<Record<string, unknown>> | Record<string, unknown>,
) {
  const sockets = new Set<Socket>();

  const sendEvent = (ev: Record<string, unknown>) => {
    const frame = encodeWsText(JSON.stringify(ev));
    for (const sock of sockets) {
      if (!sock.destroyed) sock.write(frame);
    }
  };

  const server = http.createServer((req, res) => {
    if (req.url === "/json/version") {
      const addr = server.address() as AddressInfo;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/browser` }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket: Socket) => {
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );
    sockets.add(socket);

    let buf = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let payloadLen = buf[1] & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (buf.length < 4) return;
          payloadLen = buf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          socket.destroy();
          return;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + payloadLen) return;
        const mask = masked ? buf.subarray(offset, offset + 4) : null;
        const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + payloadLen));
        buf = buf.subarray(offset + maskLen + payloadLen);

        if (mask) {
          for (let i = 0; i < payload.length; i++) {
            payload[i] ^= mask[i % 4];
          }
        }

        if (opcode === 0x8) {
          socket.end();
          return;
        }
        if (opcode === 0x1) {
          const msg = JSON.parse(payload.toString("utf8")) as MockCdpRequest;
          void Promise.resolve(onRequest(msg, sendEvent))
            .then((result) => {
              if (!socket.destroyed) {
                socket.write(encodeWsText(JSON.stringify({ id: msg.id, result: result ?? {} })));
              }
            })
            .catch((err: unknown) => {
              if (!socket.destroyed) {
                socket.write(
                  encodeWsText(
                    JSON.stringify({
                      id: msg.id,
                      error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
                    }),
                  ),
                );
              }
            });
        }
      }
    });
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser`,
    sendEvent,
    dropAllSockets: () => {
      for (const sock of [...sockets]) {
        sock.destroy();
      }
    },
    close: async () => {
      for (const sock of [...sockets]) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("CdpClient", () => {
  it("deduplicates concurrent attachTarget calls into a single Target.attachToTarget RPC", async () => {
    let attachCalls = 0;
    const srv = await startMockCdpServer(async (req) => {
      if (req.method === "Target.attachToTarget") {
        attachCalls++;
        await sleep(30);
        return { sessionId: `S-${String(req.params.targetId)}-${attachCalls}` };
      }
      return {};
    });

    const cdp = new CdpClient();
    try {
      await cdp.connect(srv.wsUrl);
      const [s1, s2, s3] = await Promise.all([
        cdp.attachTarget("T-1"),
        cdp.attachTarget("T-1"),
        cdp.attachTarget("T-1"),
      ]);
      assert.equal(attachCalls, 1);
      assert.equal(s1, "S-T-1-1");
      assert.equal(s2, s1);
      assert.equal(s3, s1);
      assert.equal(cdp.getTargetIdForSession(s1), "T-1");

      // After close + reconnect, a fresh attach issues a new RPC (in-flight/session maps were cleared).
      cdp.close();
      await cdp.connect(srv.wsUrl);
      const s4 = await cdp.attachTarget("T-1");
      assert.equal(attachCalls, 2);
      assert.equal(s4, "S-T-1-2");
    } finally {
      cdp.close();
      await srv.close();
    }
  });

  it("waits for domain enable on concurrent attachTarget and rejects if detached mid-attach", async () => {
    let releaseEnable!: () => void;
    let enableStarted!: () => void;
    const enableReady = new Promise<void>((r) => (enableStarted = r));
    const enableGate = new Promise<void>((r) => (releaseEnable = r));
    let mode: "wait" | "detach" = "wait";

    const srv = await startMockCdpServer(async (req, sendEvent) => {
      if (req.method === "Target.attachToTarget") {
        return { sessionId: `S-${String(req.params.targetId)}` };
      }
      if (req.method === "Emulation.setFocusEmulationEnabled") {
        if (mode === "wait") {
          enableStarted();
          await enableGate;
        } else {
          sendEvent({
            method: "Target.detachedFromTarget",
            params: { sessionId: req.sessionId, targetId: "T-DETACH" },
          });
          await sleep(15);
        }
      }
      return {};
    });

    const cdp = new CdpClient();
    try {
      await cdp.connect(srv.wsUrl);
      const p1 = cdp.attachTarget("T-SLOW");
      await enableReady;
      let p2ResolvedEarly = false;
      const p2 = cdp.attachTarget("T-SLOW").then((sid) => {
        p2ResolvedEarly = true;
        return sid;
      });
      await sleep(20);
      assert.equal(p2ResolvedEarly, false, "second caller must wait until domain enable completes");
      releaseEnable();
      assert.equal(await p1, "S-T-SLOW");
      assert.equal(await p2, "S-T-SLOW");

      mode = "detach";
      await assert.rejects(cdp.attachTarget("T-DETACH"), /detached or disconnected during attach/);
    } finally {
      cdp.close();
      await srv.close();
    }
  });
});

describe("TelemetryStore", () => {
  function makeEmitterCdp() {
    const eventListeners = new Set<(ev: CdpEvent) => void>();
    const closeListeners = new Set<() => void>();
    const fake = {
      onEvent(l: (ev: CdpEvent) => void) {
        eventListeners.add(l);
        return () => eventListeners.delete(l);
      },
      onClose(l: () => void) {
        closeListeners.add(l);
        return () => closeListeners.delete(l);
      },
      getTargetIdForSession(sessionId: string) {
        return sessionId.startsWith("S-") ? sessionId.slice(2) : undefined;
      },
      emit(ev: CdpEvent) {
        for (const l of eventListeners) l(ev);
      },
      emitClose() {
        for (const l of closeListeners) l();
      },
      listenerCounts() {
        return { events: eventListeners.size, close: closeListeners.size };
      },
    };
    return fake;
  }

  it("buffers console/exception/network errors, enforces 200-entry cap, and clears on close or detach", () => {
    const store = new TelemetryStore();
    const fake = makeEmitterCdp();
    const cdp = fake as unknown as CdpClient;
    const detach = store.attachClient(cdp);

    // Console, exception, Log.entryAdded, HTTP 500, HTTP 200 (ignored), loadingFailed (correlates URL), canceled (ignored)
    fake.emit({
      method: "Runtime.consoleAPICalled",
      sessionId: "S-T1",
      params: { type: "log", args: [{ value: "hello" }, { value: 123 }] },
    });
    fake.emit({
      method: "Runtime.exceptionThrown",
      sessionId: "S-T1",
      params: { exceptionDetails: { text: "Boom", url: "https://a.test/app.js" } },
    });
    fake.emit({
      method: "Log.entryAdded",
      sessionId: "S-T1",
      params: { entry: { level: "warning", text: "deprecated", url: "https://a.test" } },
    });
    fake.emit({
      method: "Network.requestWillBeSent",
      sessionId: "S-T1",
      params: { requestId: "R1", request: { url: "https://api.test/fail" } },
    });
    fake.emit({
      method: "Network.loadingFailed",
      sessionId: "S-T1",
      params: { requestId: "R1", errorText: "net::ERR_CONNECTION_REFUSED" },
    });
    fake.emit({
      method: "Network.requestWillBeSent",
      sessionId: "S-T1",
      params: { requestId: "R2", request: { url: "https://api.test/canceled" } },
    });
    fake.emit({
      method: "Network.loadingFailed",
      sessionId: "S-T1",
      params: { requestId: "R2", canceled: true, errorText: "net::ERR_ABORTED" },
    });
    fake.emit({
      method: "Network.responseReceived",
      sessionId: "S-T1",
      params: { requestId: "R3", response: { status: 200, statusText: "OK", url: "https://api.test/ok" } },
    });
    fake.emit({
      method: "Network.responseReceived",
      sessionId: "S-T1",
      params: { requestId: "R4", response: { status: 502, statusText: "Bad Gateway", url: "https://api.test/502" } },
    });

    const all = store.getEntries("T1", { limit: 50 });
    assert.equal(all.length, 5);
    assert.equal(all[0].text, "hello 123");
    assert.equal(all[1].kind, "exception");
    assert.equal(all[2].level, "warning");
    assert.equal(all[3].kind, "network");
    assert.equal(all[3].url, "https://api.test/fail");
    assert.equal(all[4].status, 502);

    const errorsOnly = store.getEntries("T1", { onlyErrors: true, limit: 50 });
    assert.equal(errorsOnly.length, 3);
    assert.deepEqual(store.getEntries("T1", { limit: 0 }), []);
    assert.deepEqual(store.getEntries("T1", { limit: -5 }), []);

    // 200-entry cap
    for (let i = 0; i < 250; i++) {
      fake.emit({
        method: "Runtime.consoleAPICalled",
        sessionId: "S-T1",
        params: { type: "log", args: [{ value: `msg-${i}` }] },
      });
    }
    const capped = store.getEntries("T1", { limit: 300 });
    assert.equal(capped.length, 200);
    assert.equal(capped[0].text, "msg-50");
    assert.equal(capped[199].text, "msg-249");

    // In-flight request tracked on T1 before unexpected client close
    fake.emit({
      method: "Network.requestWillBeSent",
      sessionId: "S-T1",
      params: { requestId: "R-LEAK", request: { url: "https://api.test/leaked" } },
    });

    // Unexpected close clears byTarget AND inflightUrls for that client
    fake.emitClose();
    assert.deepEqual(store.getEntries("T1"), []);
    fake.emit({
      method: "Network.loadingFailed",
      sessionId: "S-T1",
      params: { requestId: "R-LEAK", errorText: "after-close" },
    });
    const afterClose = store.getEntries("T1");
    assert.equal(afterClose.length, 1);
    assert.equal(afterClose[0].url, undefined, "inflightUrls for closed client must be cleared");

    // Explicit detach unsubscribes both event & close listeners and clears client entries
    detach();
    assert.deepEqual(fake.listenerCounts(), { events: 0, close: 0 });
    assert.deepEqual(store.getEntries("T1"), []);
  });
});

describe("BrowserLifecycle.reapIdleEphemeral", () => {
  it("invokes onModeStopped, clears ghost tabs from SpaceManager, and cleans TelemetryStore", async () => {
    const targets = [{ targetId: "E1", type: "page", url: "about:blank", title: "" }];
    const srv = await startMockCdpServer(async (req, sendEvent) => {
      if (req.method === "Target.getTargets") return { targetInfos: targets };
      if (req.method === "Target.attachToTarget") return { sessionId: `S-${String(req.params.targetId)}` };
      if (req.method === "Page.navigate") {
        targets[0].url = String(req.params.url);
        setTimeout(() => {
          sendEvent({
            method: "Page.frameNavigated",
            params: { frame: { id: "F1", loaderId: "L1", url: targets[0].url } },
            sessionId: req.sessionId,
          });
          sendEvent({ method: "Page.loadEventFired", params: {}, sessionId: req.sessionId });
        }, 1);
        return { frameId: "F1", loaderId: "L1" };
      }
      if (req.method === "Runtime.evaluate") {
        return { result: { value: { url: targets[0].url, title: "Ephemeral" } } };
      }
      return {};
    });

    const dir = mkdtempSync(join(tmpdir(), "agent-desk-reap-"));
    const core = new DeskCore({
      ...loadConfig(),
      workspaceCdpPort: 1,
      ephemeralCdpPort: srv.port,
      ephemeralIdleMs: 15,
      runtimeDir: dir,
      dataDir: dir,
      shotsDir: join(dir, "shots"),
    });

    const stoppedModes: string[] = [];
    core.lifecycle.onModeStopped((mode) => stoppedModes.push(mode));

    try {
      await core.invoke("page.open", { mode: "ephemeral", space: "eph", url: "https://eph.test" });
      assert.equal(core.spaces.listTabs("ephemeral", undefined, true).length, 1);

      // Push a console event over CDP WebSocket so TelemetryStore buffers it for E1
      srv.sendEvent({
        method: "Runtime.consoleAPICalled",
        sessionId: "S-E1",
        params: { type: "error", args: [{ value: "boom-eph" }] },
      });
      await sleep(25);
      assert.equal(core.telemetry.getEntries("E1").length, 1);

      // Status / space.list polling (touch=false) must NOT reset idle timer and block reaping
      await core.invoke("space.list", {});

      // Trigger idle reap
      await core.lifecycle.reapIdleEphemeral();

      assert.deepEqual(stoppedModes, ["ephemeral"]);
      assert.equal(core.lifecycle.getStatus().ephemeral.connected, false);
      assert.deepEqual(core.spaces.listTabs("ephemeral", undefined, true), []);
      assert.equal(core.spaces.hasSpace("ephemeral", "eph"), false);
      assert.deepEqual(core.telemetry.getEntries("E1"), []);
    } finally {
      await core.shutdown();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not return a closing client when stopMode runs while initial ensureBrowser is connecting", async () => {
    let connectCount = 0;
    const srv = await startMockCdpServer(async (req) => {
      if (req.method === "Target.setDiscoverTargets") {
        connectCount++;
        if (connectCount === 1) await sleep(60);
        return {};
      }
      return {};
    });

    const dir = mkdtempSync(join(tmpdir(), "agent-desk-stoprace-"));
    const core = new DeskCore({
      ...loadConfig(),
      workspaceCdpPort: 1,
      ephemeralCdpPort: srv.port,
      runtimeDir: dir,
      dataDir: dir,
      shotsDir: join(dir, "shots"),
    });

    try {
      const firstEnsure = core.lifecycle.ensureBrowser("ephemeral");
      await sleep(10);
      const joinerEnsure = core.lifecycle.ensureBrowser("ephemeral");
      await sleep(10);
      const stopP = core.lifecycle.stopMode("ephemeral");
      const [cdp1, cdp2] = await Promise.all([firstEnsure, joinerEnsure, stopP]);
      assert.equal(cdp1.isConnected, true, "initial ensureBrowser must retry cleanly instead of returning closed client");
      assert.equal(cdp2.isConnected, true, "joiner ensureBrowser must also retry cleanly instead of returning closed client");
      assert.equal(connectCount, 2);
    } finally {
      await core.shutdown();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("shared util", () => {
  it("shellQuote safely quotes single quotes and shell metacharacters", () => {
    assert.equal(shellQuote("simple"), "'simple'");
    assert.equal(shellQuote("it's $(rm -rf /)"), `'it'\\''s $(rm -rf /)'`);
  });
});
