import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  batchHyprReadOnlyJson,
  HyprEventWakeup,
  HyprSocketError,
  mapHyprctlArgsToSocketCommand,
  sendHyprSocketCommand,
  type ReadOnlyHyprJsonCmd,
} from "../src/hyprland/hypr-ipc.ts";
import { showAgentWorkspace } from "../src/hyprland/workspace.ts";
import { launchDesktopApp } from "../src/hyprland/launcher.ts";
import type { DesktopExec } from "../src/hyprland/exec.ts";
import { DeskError } from "../src/shared/errors.ts";
import { CdpClient } from "../src/browser/cdp.ts";
import {
  disposeWarmScriptWorker,
  getWarmScriptWorkerState,
  runDeskScript,
  type ScriptDeskApi,
} from "../src/browser/runner.ts";
import { ReusableAtspiHelper, type AtspiHelperRequest } from "../src/hyprland/atspi.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("Hyprland direct Unix socket IPC, read-only BATCH, and post-dispatch safety", () => {
  it("maps known hyprctl commands safely and keeps eval standalone", () => {
    assert.equal(mapHyprctlArgsToSocketCommand(["clients", "-j"]), "j/clients");
    assert.equal(mapHyprctlArgsToSocketCommand(["-j", "monitors"]), "j/monitors");
    assert.equal(
      mapHyprctlArgsToSocketCommand(["eval", 'local a = 1; return "x;y"']),
      'eval local a = 1; return "x;y"',
    );
    assert.equal(mapHyprctlArgsToSocketCommand(["dispatch", "exec", "foo"]), null);
  });

  it("handles chunked UTF-8 responses, BATCH 3-segment framing, and rejects bad framing or non-whitelisted commands", async () => {
    const dir = makeTempDir("agent-desk-hyprop-");
    const sockPath = join(dir, "test.sock");
    let mode: "ok" | "short-batch" | "bad-type" | "huge" | "drop-after-recv" = "ok";
    const received: string[] = [];

    const server = net.createServer((socket) => {
      let req = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        req += chunk;
        received.push(req);
        if (mode === "drop-after-recv") {
          socket.destroy();
          return;
        }
        if (mode === "huge") {
          socket.write(Buffer.alloc(2048, 0x61));
          socket.end();
          return;
        }
        if (mode === "short-batch") {
          socket.end('[{"address":"0x1"}]');
          return;
        }
        if (mode === "bad-type") {
          socket.end('{"not":"an-array"}\n\n\n{}');
          return;
        }
        if (req.startsWith("[[BATCH]]")) {
          // Deliberately split multi-byte Chinese UTF-8 across two chunks
          const payload = Buffer.from(
            '[{"address":"0x1","title":"你好世界"}]\n\n\n{"address":"0x1"}\n\n\n[{"name":"eDP-1"}]',
            "utf8",
          );
          const splitAt = payload.indexOf(Buffer.from("好", "utf8")) + 1;
          socket.write(payload.subarray(0, splitAt));
          setTimeout(() => {
            socket.write(payload.subarray(splitAt));
            socket.end();
          }, 5);
          return;
        }
        if (req.startsWith("eval ")) {
          socket.end("ok");
          return;
        }
        socket.end("[]");
      });
    });

    await new Promise<void>((r) => server.listen(sockPath, () => r()));
    try {
      const parts = await batchHyprReadOnlyJson(
        ["j/clients", "j/activewindow", "j/monitors"],
        { socketPath: sockPath },
      );
      assert.equal(parts.length, 3);
      assert.equal((JSON.parse(parts[0]) as Array<{ title: string }>)[0].title, "你好世界");
      assert.equal((JSON.parse(parts[1]) as { address: string }).address, "0x1");
      assert.equal((JSON.parse(parts[2]) as Array<{ name: string }>)[0].name, "eDP-1");

      const evRes = await sendHyprSocketCommand('eval local a = 1; local b = "x;y"', {
        socketPath: sockPath,
      });
      assert.equal(evRes, "ok");
      assert.equal(received[received.length - 1], 'eval local a = 1; local b = "x;y"');

      await assert.rejects(
        () => batchHyprReadOnlyJson(["eval 1" as unknown as ReadOnlyHyprJsonCmd], { socketPath: sockPath }),
        (err: unknown) => err instanceof HyprSocketError && err.code === "HYPR_BATCH_FORBIDDEN" && !err.dispatched,
      );

      mode = "short-batch";
      await assert.rejects(
        () => batchHyprReadOnlyJson(["j/clients", "j/activewindow"], { socketPath: sockPath }),
        (err: unknown) => err instanceof HyprSocketError && err.code === "HYPR_BATCH_FRAMING" && err.dispatched,
      );

      mode = "bad-type";
      await assert.rejects(
        () => batchHyprReadOnlyJson(["j/clients", "j/activewindow"], { socketPath: sockPath }),
        (err: unknown) => err instanceof HyprSocketError && err.code === "HYPR_BATCH_TYPE_MISMATCH",
      );

      mode = "huge";
      await assert.rejects(
        () => sendHyprSocketCommand("j/clients", { socketPath: sockPath, maxBuffer: 512 }),
        (err: unknown) => err instanceof HyprSocketError && err.code === "HYPR_MAX_BUFFER" && err.dispatched,
      );

      mode = "drop-after-recv";
      await assert.rejects(
        () => sendHyprSocketCommand("eval hl.dispatch(...)", { socketPath: sockPath }),
        (err: unknown) => err instanceof HyprSocketError && err.dispatched === true,
      );

      await assert.rejects(
        () => sendHyprSocketCommand("eval hl.dispatch(...)", { socketPath: join(dir, "missing.sock") }),
        (err: unknown) => err instanceof HyprSocketError && err.dispatched === false,
      );
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("showAgentWorkspace never toggles special workspace when visibility query fails", async () => {
    const evalCalls: string[] = [];
    const fakeExec: DesktopExec = {
      async isHyprlandAvailable() {
        return true;
      },
      async batchHyprJson() {
        throw new HyprSocketError("HYPR_BATCH_FRAMING", "framing failure", true);
      },
      async runFile(file, args) {
        if (file === "hyprctl" && args[0] === "eval") {
          evalCalls.push(args[1] || "");
        }
        return { stdout: "ok", stderr: "" };
      },
      async spawnStdin() {
        return { exitCode: 0 };
      },
      readProcessCgroup() {
        return null;
      },
    };

    const res = await showAgentWorkspace("omarchy-agent-chrome", "special:agent", fakeExec);
    assert.equal(res.shown, false);
    assert.equal(evalCalls.length, 0, "must not call toggle_special when workspace visibility is unknown");
  });

  it("launchDesktopApp keeps scope tracked and throws LAUNCH_UNKNOWN on post-dispatch IPC error", async () => {
    const runtimeDir = makeTempDir("agent-desk-launch-unknown-");
    const registered = new Set<string>();
    const fakeExec: DesktopExec = {
      async isHyprlandAvailable() {
        return true;
      },
      async runFile(file, args) {
        if (file === "hyprctl" && args[0] === "eval") {
          throw new HyprSocketError("HYPR_TIMEOUT", "timed out after write", true);
        }
        if (file === "systemctl" && args[1] === "stop") {
          throw new Error("stop failed");
        }
        return { stdout: "", stderr: "" };
      },
      async spawnStdin() {
        return { exitCode: 0 };
      },
      readProcessCgroup() {
        return null;
      },
    };

    try {
      await assert.rejects(
        () =>
          launchDesktopApp(
            "demo",
            { cmd: "sleep", args: ["1"] },
            {
              config: { runtimeDir, hyprWorkspace: "special:agent" },
              exec: fakeExec,
              syncWindows: async () => {},
              registerSpaceUnit: (_sp, unit) => registered.add(unit),
              unregisterSpaceUnit: (_sp, unit) => registered.delete(unit),
              findWindowByUnit: () => undefined,
              getWindowById: () => undefined,
              setActiveWindow: () => {},
            },
          ),
        (err: unknown) => err instanceof DeskError && err.code === "LAUNCH_UNKNOWN",
      );
      assert.equal(
        registered.size,
        1,
        "must retain scope registration when stopScopeUnit fails after post-dispatch error",
      );
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("HyprEventWakeup delivers events arriving between beginWindowWait() and wait() without lost wakeups", async () => {
    const dir = makeTempDir("agent-desk-hyprev-");
    const sockPath = join(dir, "test.sock");
    const serverRef = net.createServer();
    const connected = new Promise<net.Socket>((resolve) => {
      serverRef.once("connection", (s) => resolve(s));
    });
    await new Promise<void>((r) => serverRef.listen(sockPath, () => r()));

    const wakeup = new HyprEventWakeup({ socketPath: sockPath, lingerMs: 50 });
    let clientSock: net.Socket | undefined;
    try {
      const waiter = wakeup.beginWindowWait();
      clientSock = await connected;
      clientSock.write("openwindow>>5606,special:agent,demo,Demo\n");
      await new Promise((r) => setTimeout(r, 15));
      const t0 = Date.now();
      const gotEarly = await waiter.wait(500);
      assert.equal(gotEarly, true);
      assert.ok(Date.now() - t0 < 50, "early event should wake immediately");

      setTimeout(() => {
        clientSock!.write("closewindow>>5606\n");
      }, 20);
      const t1 = Date.now();
      const gotLive = await waiter.wait(500);
      assert.equal(gotLive, true);
      assert.ok(Date.now() - t1 < 250, "live event should wake well before timeout");

      waiter.dispose();
    } finally {
      wakeup.close();
      clientSock?.destroy();
      await new Promise<void>((r) => serverRef.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("CdpClient focus emulation deduplication, retry, and detach eviction", () => {
  it("caches focus emulation only on success, retries after failure, and evicts on detach", async () => {
    const cdp = new CdpClient();
    const sent: string[] = [];
    let failFocus = true;

    (cdp as unknown as { ws: { readyState: number; close: () => void } }).ws = {
      readyState: WebSocket.OPEN,
      close: () => {},
    };
    const origSend = cdp.send.bind(cdp);
    (cdp as unknown as { send: typeof origSend }).send = async (method, params) => {
      sent.push(method);
      if (method === "Target.attachToTarget") {
        return { sessionId: "S-1" } as never;
      }
      if (method === "Emulation.setFocusEmulationEnabled") {
        if (failFocus) throw new Error("transient focus error");
        return {} as never;
      }
      return { params } as never;
    };

    const sid = await cdp.attachTarget("T-1");
    assert.equal(sid, "S-1");
    assert.equal(sent.filter((m) => m === "Emulation.setFocusEmulationEnabled").length, 1);

    // Since attach's focus call failed, ensureFocusEmulation must retry!
    failFocus = false;
    await cdp.ensureFocusEmulation("S-1");
    assert.equal(sent.filter((m) => m === "Emulation.setFocusEmulationEnabled").length, 2);

    // Now that it succeeded, subsequent ensureFocusEmulation calls must be deduplicated (0 CDP calls).
    await cdp.ensureFocusEmulation("S-1");
    await cdp.ensureFocusEmulation("S-1");
    assert.equal(sent.filter((m) => m === "Emulation.setFocusEmulationEnabled").length, 2);

    // Simulate Target.detachedFromTarget -> direct ensureFocusEmulation("S-1") must NO LONGER hit cache!
    (cdp as unknown as { handleMessage: (raw: string) => void }).handleMessage(
      JSON.stringify({ method: "Target.detachedFromTarget", params: { sessionId: "S-1", targetId: "T-1" } }),
    );
    await cdp.ensureFocusEmulation("S-1");
    assert.equal(
      sent.filter((m) => m === "Emulation.setFocusEmulationEnabled").length,
      3,
      "detach must evict session from focusEmulatedSessions cache",
    );
    cdp.close();
  });
});

describe("One-shot warm script worker reuse, isolation, and concurrency", () => {
  const dummyApi = new Proxy({} as ScriptDeskApi, {
    get: () => async () => ({ outcome: "delivered" }),
  });

  it("consumes pre-warmed standby worker, isolates globals, and handles concurrent calls cleanly", async () => {
    try {
      disposeWarmScriptWorker();
      const hitsBefore = getWarmScriptWorkerState().warmHits;

      const r1 = await runDeskScript(
        "globalThis.__secret = 'leaked'; return 1;",
        dummyApi,
        { space: "s1", mode: "workspace", timeoutMs: 5000 },
      );
      assert.equal(r1.result, 1);

      // Deterministically wait for standby worker to report ready
      const readyDeadline = Date.now() + 2000;
      while (!getWarmScriptWorkerState().ready && Date.now() < readyDeadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(getWarmScriptWorkerState().ready, true, "standby worker must warm up and report ready");

      const r2 = await runDeskScript(
        "return typeof globalThis.__secret;",
        dummyApi,
        { space: "s2", mode: "workspace", timeoutMs: 5000 },
      );
      assert.equal(r2.result, "undefined", "one-shot warm worker must never leak globals across scripts");
      assert.equal(
        getWarmScriptWorkerState().warmHits,
        hitsBefore + 1,
        "second script must actually consume the pre-warmed standby worker",
      );

      // Concurrent scripts: second falls back to cold Worker cleanly
      const [c1, c2] = await Promise.all([
        runDeskScript("await sleep(20); return 'A';", dummyApi, { space: "c1", mode: "workspace" }),
        runDeskScript("await sleep(20); return 'B';", dummyApi, { space: "c2", mode: "workspace" }),
      ]);
      assert.equal(c1.result, "A");
      assert.equal(c2.result, "B");
    } finally {
      disposeWarmScriptWorker();
    }
  });
});

describe("ReusableAtspiHelper protocol, warm reuse, deterministic recycle, busy fallback, and immediate dispose", () => {
  it("proves PID reuse, deterministic recycle, non-blocking busy fallback, startup error propagation, and immediate dispose rejection without requiring D-Bus", async () => {
    const dir = makeTempDir("agent-desk-atspi-fixture-");
    const fixturePath = join(dir, "fake_atspi.py");
    writeFileSync(
      fixturePath,
      [
        "import json, os, sys, time",
        "def handle(req, seq):",
        "    delay = float(req.get('text') or 0) if str(req.get('text') or '').isdigit() else 0.0",
        "    if delay > 0:",
        "        time.sleep(delay / 1000.0)",
        "    return {'ok': True, 'pid': os.getpid(), 'seq': seq, 'mode': 'server' if '--server' in sys.argv else 'oneshot'}",
        "if '--server' in sys.argv:",
        "    if os.environ.get('FAKE_ATSPI_FAIL_INIT') == '1':",
        "        sys.stdout.write(json.dumps({'ok': False, 'code': 'ATSPI_ERROR', 'message': 'simulated bus failure'}) + '\\n')",
        "        sys.stdout.flush()",
        "        sys.exit(0)",
        "    seq = 0",
        "    for line in sys.stdin:",
        "        raw = line.strip()",
        "        if not raw: continue",
        "        seq += 1",
        "        sys.stdout.write(json.dumps(handle(json.loads(raw), seq)) + '\\n')",
        "        sys.stdout.flush()",
        "else:",
        "    req = json.loads(sys.stdin.read())",
        "    sys.stdout.write(json.dumps(handle(req, 1)))",
        "    sys.stdout.flush()",
      ].join("\n"),
    );

    const makeReq = (sleepMs = 0): AtspiHelperRequest => ({
      op: "wait_query",
      candidates: [],
      siblingsByWinId: {},
      otherManagedPids: [],
      text: String(sleepMs),
    });

    const helper = new ReusableAtspiHelper({
      maxRequests: 2,
      idleTtlMs: 30_000,
      helperScriptPath: fixturePath,
    });

    try {
      // 1. Warm reuse: r1 and r2 share the exact same Python PID and increment seq 1 -> 2
      const r1 = (await helper.run(makeReq(0))) as { ok: boolean; pid: number; seq: number; mode: string };
      const r2 = (await helper.run(makeReq(0))) as { ok: boolean; pid: number; seq: number; mode: string };
      assert.equal(r1.ok, true);
      assert.equal(r1.mode, "server");
      assert.equal(r1.seq, 1);
      assert.equal(r2.pid, r1.pid, "second sequential call must reuse warm server PID");
      assert.equal(r2.seq, 2);

      // 2. Deterministic recycle at maxRequests=2: r3 spawns a fresh server PID with seq=1
      const r3 = (await helper.run(makeReq(0))) as { ok: boolean; pid: number; seq: number; mode: string };
      assert.equal(r3.ok, true);
      assert.equal(r3.mode, "server");
      assert.notEqual(r3.pid, r1.pid, "third call must recycle to a fresh PID after maxRequests=2");
      assert.equal(r3.seq, 1);

      // 3. Busy concurrency fallback: slow warm call does NOT block fast concurrent call (different PID, oneshot)
      const order: string[] = [];
      const slowP = helper.run(makeReq(220)).then((res) => {
        order.push("slow");
        return res as { pid: number; mode: string };
      });
      const fastP = helper.run(makeReq(0)).then((res) => {
        order.push("fast");
        return res as { pid: number; mode: string };
      });
      const [slowRes, fastRes] = await Promise.all([slowP, fastP]);
      assert.equal(slowRes.mode, "server");
      assert.equal(fastRes.mode, "oneshot");
      assert.notEqual(fastRes.pid, slowRes.pid);
      assert.equal(order[0], "fast", "concurrent call while warm slot is busy must not queue behind slow call");

      // 4. Immediate dispose rejection while busy (must NOT stall until 6000ms timeout!)
      const t0 = Date.now();
      const inFlight = helper.run(makeReq(4000), { timeoutMs: 4000, mutating: true });
      await new Promise((r) => setTimeout(r, 30));
      helper.dispose();
      await assert.rejects(
        () => inFlight,
        (err: unknown) => err instanceof DeskError && err.code === "ATSPI_ERROR" && /outcome unknown/i.test(err.message),
      );
      assert.ok(Date.now() - t0 < 500, "dispose() must reject in-flight busy request immediately without waiting for timeout");

      // 5. Server init error envelope is surfaced intact (not masked as 'exited with code 0')
      process.env.FAKE_ATSPI_FAIL_INIT = "1";
      try {
        const initErrRes = (await helper.run(makeReq(0))) as { ok: boolean; message?: string };
        assert.equal(initErrRes.ok, false);
        assert.match(initErrRes.message || "", /simulated bus failure/);
      } finally {
        delete process.env.FAKE_ATSPI_FAIL_INIT;
      }
    } finally {
      helper.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
