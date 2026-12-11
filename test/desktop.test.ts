import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeskCore } from "../src/daemon/core.ts";
import { UNOWNED_SPACE } from "../src/daemon/spaces.ts";
import { loadConfig } from "../src/shared/config.ts";
import { DeskError } from "../src/shared/errors.ts";
import { sleep } from "../src/shared/util.ts";
import { luaQuote, type DesktopExec, type ExecResult } from "../src/hyprland/exec.ts";
import {
  BROWSER_WINDOW_SPACE,
  encodeSpaceHex,
  parseUnitFromCgroup,
} from "../src/hyprland/windows.ts";
import { isPrintableUsAscii, normalizeHyprKey } from "../src/hyprland/input.ts";
import type { WindowInfo } from "../src/shared/protocol.ts";

// 1x1 valid PNG fixture
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

interface FakeHyprClient {
  address: string;
  stableId: string;
  pid: number;
  class: string;
  initialClass?: string;
  title: string;
  workspace: { id: number; name: string };
  floating?: boolean;
  fullscreen?: number;
  xwayland?: boolean;
  visible?: boolean;
  mapped?: boolean;
  at?: [number, number];
  size?: [number, number];
  tags?: string[];
}

class FakeDesktopBackend implements DesktopExec {
  hyprAvailable = true;
  clients: FakeHyprClient[] = [];
  activeStableId = "";
  dpmsStatus = true;
  specialVisible = false;
  keymap = "English (US)";
  cgroups = new Map<number, string>();
  activeScopes = new Set<string>();
  ignoreGracefulClose = new Set<string>();
  ignoreFocusDispatch = false;
  loseFocusAfterWtypeText = false;
  clientsDelayOnceMs = 0;
  evalCalls: string[] = [];
  stoppedUnits: string[] = [];
  wtypeCalls: string[][] = [];
  clipboardTypes: string[] = [];
  clipboardText = "";
  lastWlCopyArgs: string[] = [];
  lastWlCopyIgnoreStdio = false;
  grimFailuresRemaining = 0;
  onExecCmd?: (lua: string) => void;

  async isHyprlandAvailable(): Promise<boolean> {
    return this.hyprAvailable;
  }

  readProcessCgroup(pid: number): string | null {
    return this.cgroups.get(pid) ?? null;
  }

  async runFile(file: string, args: string[]): Promise<ExecResult> {
    if (file === "hyprctl") {
      if (args[0] === "clients" && args[1] === "-j") {
        // Snapshot at call start so an artificial delay simulates a slow stale IPC reply.
        const snap = JSON.stringify(this.clients);
        if (this.clientsDelayOnceMs > 0) {
          const d = this.clientsDelayOnceMs;
          this.clientsDelayOnceMs = 0;
          await sleep(d);
        }
        return { stdout: snap, stderr: "" };
      }
      if (args[0] === "activewindow" && args[1] === "-j") {
        const active = this.clients.find((c) => c.stableId === this.activeStableId);
        return { stdout: JSON.stringify(active ?? {}), stderr: "" };
      }
      if (args[0] === "monitors" && args[1] === "-j") {
        return {
          stdout: JSON.stringify([
            {
              name: "eDP-1",
              focused: true,
              dpmsStatus: this.dpmsStatus,
              specialWorkspace: this.specialVisible
                ? { id: -99, name: "special:agent" }
                : { id: 0, name: "" },
            },
          ]),
          stderr: "",
        };
      }
      if (args[0] === "devices" && args[1] === "-j") {
        return {
          stdout: JSON.stringify({
            keyboards: [
              { name: "at-translated-set-2-keyboard", main: true, active_keymap: this.keymap },
            ],
          }),
          stderr: "",
        };
      }
      if (args[0] === "eval") {
        const lua = args[1] || "";
        this.evalCalls.push(lua);
        if (lua.startsWith("hl.exec_cmd(")) {
          this.onExecCmd?.(lua);
        }
        const closeMatch = /hl\.dsp\.window\.close\(\{ window = "address:([^"]+)" \}\)/.exec(lua);
        if (closeMatch) {
          const addr = closeMatch[1];
          if (!this.ignoreGracefulClose.has(addr)) {
            this.clients = this.clients.filter((c) => c.address !== addr);
          }
        }
        const focusMatch = /hl\.dsp\.focus\(\{ window = "address:([^"]+)" \}\)/.exec(lua);
        if (focusMatch && !this.ignoreFocusDispatch) {
          const target = this.clients.find((c) => c.address === focusMatch[1]);
          if (target) {
            this.activeStableId = target.stableId;
            if (target.workspace.name === "special:agent") {
              this.specialVisible = true;
            }
          }
        }
        if (lua.includes("toggle_special")) {
          this.specialVisible = !this.specialVisible;
        }
        return { stdout: "ok\n", stderr: "" };
      }
    }

    if (file === "prlimit") {
      if (this.grimFailuresRemaining > 0) {
        this.grimFailuresRemaining--;
        throw new Error("Command failed: grim (SIGSEGV)");
      }
      const outPath = args[args.length - 1];
      writeFileSync(outPath, TINY_PNG);
      return { stdout: "", stderr: "" };
    }

    if (file === "wtype") {
      this.wtypeCalls.push(args);
      if (args[0] === "--" && this.loseFocusAfterWtypeText) {
        this.activeStableId = "other-window";
      }
      return { stdout: "", stderr: "" };
    }

    if (file === "systemctl" && args[0] === "--user") {
      if (args[1] === "list-units") {
        const lines = [...this.activeScopes].map((u) => `${u} loaded active running Scope\n`).join("");
        return { stdout: lines, stderr: "" };
      }
      if (args[1] === "show") {
        const unit = args[args.length - 1];
        return {
          stdout: this.activeScopes.has(unit) ? "active\n" : "inactive\n",
          stderr: "",
        };
      }
      if (args[1] === "stop") {
        const unit = args[2];
        this.stoppedUnits.push(unit);
        this.activeScopes.delete(unit);
        for (const [pid, cg] of this.cgroups.entries()) {
          if (cg.includes(unit)) {
            this.clients = this.clients.filter((c) => c.pid !== pid);
          }
        }
        return { stdout: "", stderr: "" };
      }
    }

    if (file === "wl-paste") {
      if (args.includes("--list-types")) {
        if (this.clipboardTypes.length === 0) {
          throw new Error("Nothing is copied");
        }
        return { stdout: `${this.clipboardTypes.join("\n")}\n`, stderr: "" };
      }
      if (args.includes("--no-newline")) {
        return { stdout: this.clipboardText, stderr: "" };
      }
    }

    if (file === "wl-copy" && args.includes("--clear")) {
      this.clipboardTypes = [];
      this.clipboardText = "";
      return { stdout: "", stderr: "" };
    }

    throw new Error(`Unexpected command in FakeDesktopBackend: ${file} ${args.join(" ")}`);
  }

  async spawnStdin(
    file: string,
    args: string[],
    input: string,
    opts?: { timeoutMs?: number; ignoreStdio?: boolean },
  ): Promise<{ exitCode: number }> {
    if (file === "wl-copy") {
      this.lastWlCopyArgs = args;
      this.lastWlCopyIgnoreStdio = Boolean(opts?.ignoreStdio);
      this.clipboardText = input;
      this.clipboardTypes = args.includes("--sensitive")
        ? ["text/plain;charset=utf-8", "x-kde-passwordManagerHint"]
        : ["text/plain;charset=utf-8"];
      return { exitCode: 0 };
    }
    throw new Error(`Unexpected spawnStdin: ${file}`);
  }
}

function makeTestDeskCore() {
  const dir = mkdtempSync(join(tmpdir(), "agent-desk-desktop-"));
  const backend = new FakeDesktopBackend();
  const core = new DeskCore({
    ...loadConfig(),
    workspaceCdpPort: 1,
    ephemeralCdpPort: 1,
    runtimeDir: dir,
    dataDir: dir,
    shotsDir: join(dir, "shots"),
  });
  core.desktop.setExec(backend);
  return {
    core,
    backend,
    dir,
    cleanup: async () => {
      await core.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function parseHelperPathsFromLua(lua: string): {
  unit: string;
  specPath: string;
  statusPath?: string;
  waitingPath?: string;
} {
  const unitMatch = /--unit=(agent-desk-app-[0-9a-f]+-[a-z0-9]+)/.exec(lua);
  const quoted = [...lua.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  // quoted: [execPath, helperPath, specPath, statusPath?, waitingPath?]
  return {
    unit: `${unitMatch![1]}.scope`,
    specPath: quoted[2],
    statusPath: quoted[3],
    waitingPath: quoted[4],
  };
}

describe("Phase 2a primitives (Lua quoting, cgroup units, XKB key normalization)", () => {
  it("escapes control bytes as Lua 5.4 \\xHH instead of JSON \\u00XX", () => {
    const lit = luaQuote('hi "world"\n\x1b\x00\\end');
    assert.equal(lit, '"hi \\"world\\"\\n\\x1b\\x00\\\\end"');
    assert.ok(!lit.includes("\\u"));
  });

  it("round-trips Space names through systemd scope cgroup paths", () => {
    const hex = encodeSpaceHex("gh-pr_42.test");
    const parsed = parseUnitFromCgroup(
      `0::/user.slice/user-1000.slice/user@1000.service/app.slice/agent-desk-app-${hex}-m5k9z.scope\n`,
    );
    assert.deepEqual(parsed, {
      unit: `agent-desk-app-${hex}-m5k9z.scope`,
      space: "gh-pr_42.test",
    });
    const humanHex = Buffer.from(UNOWNED_SPACE, "utf8").toString("hex");
    assert.equal(parseUnitFromCgroup(`0::/agent-desk-app-${humanHex}-abc.scope`), null);
  });

  it("normalizes keyboard chords and printable ASCII checks", () => {
    assert.deepEqual(normalizeHyprKey("Enter"), { mods: "", key: "Return" });
    assert.deepEqual(normalizeHyprKey("Control+s"), { mods: "CTRL", key: "s" });
    assert.deepEqual(normalizeHyprKey("Ctrl+Shift+P"), { mods: "CTRL SHIFT", key: "p" });
    assert.deepEqual(normalizeHyprKey("A"), { mods: "SHIFT", key: "a" });
    assert.deepEqual(normalizeHyprKey("Alt+F4"), { mods: "ALT", key: "F4" });
    assert.deepEqual(normalizeHyprKey("?"), { mods: "SHIFT", key: "slash" });
    assert.equal(isPrintableUsAscii("Hello, World! 123\n\t"), true);
    assert.equal(isPrintableUsAscii("你好"), false);
  });
});

describe("DeskCore desktop.* ownership, permissions, screenshots, input, and clipboard", () => {
  it("classifies human, browser, polkit, and cgroup-owned windows and enforces ownership boundaries", async () => {
    const { core, backend, cleanup } = makeTestDeskCore();
    try {
      const hexA = encodeSpaceHex("alpha");
      backend.cgroups.set(5001, `0::/app.slice/agent-desk-app-${hexA}-u1.scope`);
      backend.clients = [
        {
          address: "0x1001",
          stableId: "18000001",
          pid: 2001,
          class: "wechat",
          title: "微信",
          workspace: { id: 1, name: "1" },
        },
        {
          address: "0x1002",
          stableId: "18000002",
          pid: 3001,
          class: "omarchy-agent-chrome",
          title: "Agent Chrome",
          workspace: { id: -99, name: "special:agent" },
        },
        {
          address: "0x1003",
          stableId: "18000003",
          pid: 4001,
          class: "hyprpolkitagent",
          title: "Authenticate",
          workspace: { id: 1, name: "1" },
        },
        {
          address: "0x1004",
          stableId: "18000004",
          pid: 5001,
          class: "io.agentdesk.Calc",
          title: "Calc",
          workspace: { id: -99, name: "special:agent" },
          tags: ["agent-desk*"],
        },
      ];

      const ownList = (await core.invoke("desktop.windows", { space: "alpha" })) as {
        windows: WindowInfo[];
      };
      assert.equal(ownList.windows.length, 1);
      assert.equal(ownList.windows[0].class, "io.agentdesk.Calc");
      assert.equal(ownList.windows[0].origin, "launched");

      const allList = (await core.invoke("desktop.windows", { space: "alpha", all: true })) as {
        windows: WindowInfo[];
      };
      assert.equal(allList.windows.length, 4);
      const wechat = allList.windows.find((w) => w.class === "wechat")!;
      const chrome = allList.windows.find((w) => w.class === "omarchy-agent-chrome")!;
      const polkit = allList.windows.find((w) => w.class === "hyprpolkitagent")!;
      const calc = allList.windows.find((w) => w.class === "io.agentdesk.Calc")!;

      assert.equal(wechat.space, UNOWNED_SPACE);
      assert.equal(chrome.space, BROWSER_WINDOW_SPACE);

      await assert.rejects(
        core.invoke("desktop.key", { space: "alpha", winId: wechat.winId, key: "Return" }),
        (e: unknown) => e instanceof DeskError && e.code === "FOREIGN_WINDOW_DENIED",
      );
      await core.invoke("desktop.key", {
        space: "alpha",
        winId: wechat.winId,
        key: "Return",
        allowForeign: true,
      });

      await assert.rejects(
        core.invoke("desktop.key", {
          space: "alpha",
          winId: chrome.winId,
          key: "Control+w",
          allowForeign: true,
        }),
        (e: unknown) => e instanceof DeskError && e.code === "PROTECTED_BROWSER_WINDOW",
      );

      await assert.rejects(
        core.invoke("desktop.key", {
          space: "alpha",
          winId: polkit.winId,
          key: "Return",
          allowForeign: true,
        }),
        (e: unknown) => e instanceof DeskError && e.code === "PROTECTED_WINDOW",
      );

      await assert.rejects(
        core.invoke("desktop.key", { space: "beta", winId: calc.winId, key: "Escape" }),
        (e: unknown) => e instanceof DeskError && e.code === "WINDOW_OWNED_BY_OTHER_SPACE",
      );
    } finally {
      await cleanup();
    }
  });

  it("keys wN on monotonic stableId, skips re-homing on initial daemon sync, re-homes new child windows once, and serializes concurrent syncWindows", async () => {
    const { core, backend, cleanup } = makeTestDeskCore();
    try {
      const hex = encodeSpaceHex("dev");
      const headlessUnit = `agent-desk-app-${hex}-headless.scope`;
      backend.activeScopes.add(headlessUnit);
      backend.cgroups.set(6100, `0::/app.slice/agent-desk-app-${hex}-u2.scope`);

      // Pre-existing window before daemon's first sync: must NOT be pulled back to special:agent
      backend.clients = [
        {
          address: "0xaaaa",
          stableId: "18000010",
          pid: 6100,
          class: "io.agentdesk.Main",
          title: "Main",
          workspace: { id: 2, name: "2" },
          tags: ["agent-desk*"],
        },
      ];

      const first = (await core.invoke("desktop.windows", { space: "dev" })) as {
        windows: WindowInfo[];
      };
      assert.equal(first.windows[0].winId, "w1");
      assert.equal(first.windows[0].workspace, "2");
      assert.equal(backend.evalCalls.filter((c) => c.includes("+agent-desk")).length, 0);

      // Now a secondary child dialog spawns on workspace "1": re-homed on first sight, never on later polls
      backend.clients.push({
        address: "0xbbbb",
        stableId: "18000011",
        pid: 6100,
        class: "io.agentdesk.Dialog",
        title: "Preferences",
        workspace: { id: 1, name: "1" },
        tags: [],
      });
      await core.invoke("desktop.windows", { space: "dev" });
      assert.equal(backend.evalCalls.filter((c) => c.includes("+agent-desk")).length, 1);

      backend.clients[1].workspace = { id: 3, name: "3" };
      await core.invoke("desktop.windows", { space: "dev" });
      assert.equal(backend.evalCalls.filter((c) => c.includes("+agent-desk")).length, 1);

      // Concurrent syncWindows serialization: a slow sync started before w3 appears cannot prune w3
      backend.clientsDelayOnceMs = 60;
      const slowSync = core.desktop.syncWindows();
      await sleep(10);
      backend.clients.push({
        address: "0xcccc",
        stableId: "18000012",
        pid: 6100,
        class: "io.agentdesk.Child2",
        title: "Child2",
        workspace: { id: -99, name: "special:agent" },
        tags: ["agent-desk*"],
      });
      const fastSync = core.desktop.syncWindows();
      await Promise.all([slowSync, fastSync]);
      const afterConcurrent = (await core.invoke("desktop.windows", { space: "dev" })) as {
        windows: WindowInfo[];
      };
      assert.equal(afterConcurrent.windows.length, 3);

      // Address reuse after close maps to a new winId ('human')
      backend.clients = [
        {
          address: "0xaaaa",
          stableId: "18000099",
          pid: 7777,
          class: "foot",
          title: "User Shell",
          workspace: { id: 1, name: "1" },
        },
      ];
      const all = (await core.invoke("desktop.windows", { space: "dev", all: true })) as {
        windows: WindowInfo[];
      };
      assert.equal(all.windows[0].winId, "w4");
      assert.equal(all.windows[0].space, UNOWNED_SPACE);

      // Recovered headless scope is stopped when space.close runs
      await core.invoke("space.close", { space: "dev" });
      assert.ok(backend.stoppedUnits.includes(headlessUnit));
    } finally {
      await cleanup();
    }
  });

  it("requires allowForeign for claim, rejects cross-Space claims, reverts claimed windows on space.close, and spares desktop on --ephemeral", async () => {
    const { core, backend, cleanup } = makeTestDeskCore();
    try {
      const hexWork = encodeSpaceHex("work");
      const hexOther = encodeSpaceHex("other");
      const unitWork = `agent-desk-app-${hexWork}-u9.scope`;
      backend.cgroups.set(8001, `0::/app.slice/${unitWork}`);
      backend.cgroups.set(8002, `0::/app.slice/agent-desk-app-${hexOther}-u8.scope`);
      backend.clients = [
        {
          address: "0x2001",
          stableId: "18000021",
          pid: 8001,
          class: "io.agentdesk.Owned",
          title: "Owned",
          workspace: { id: -99, name: "special:agent" },
          tags: ["agent-desk*"],
        },
        {
          address: "0x2002",
          stableId: "18000022",
          pid: 9001,
          class: "nvim-qt",
          title: "User Editor",
          workspace: { id: 1, name: "1" },
        },
        {
          address: "0x2003",
          stableId: "18000023",
          pid: 8002,
          class: "io.agentdesk.OtherApp",
          title: "OtherApp",
          workspace: { id: -99, name: "special:agent" },
          tags: ["agent-desk*"],
        },
      ];

      const allBefore = (await core.invoke("desktop.windows", { space: "work", all: true })) as {
        windows: WindowInfo[];
      };
      const userWin = allBefore.windows.find((w) => w.class === "nvim-qt")!;
      const otherWin = allBefore.windows.find((w) => w.class === "io.agentdesk.OtherApp")!;

      // Claiming a human window without allowForeign is rejected
      await assert.rejects(
        core.invoke("desktop.use", { space: "work", winId: userWin.winId, claim: true }),
        (e: unknown) => e instanceof DeskError && e.code === "FOREIGN_WINDOW_DENIED",
      );

      // Claiming another Space's launched window is rejected even with allowForeign
      await assert.rejects(
        core.invoke("desktop.use", {
          space: "work",
          winId: otherWin.winId,
          claim: true,
          allowForeign: true,
        }),
        (e: unknown) => e instanceof DeskError && e.code === "WINDOW_OWNED_BY_OTHER_SPACE",
      );

      // Claiming a human window WITH allowForeign succeeds
      await core.invoke("desktop.use", {
        space: "work",
        winId: userWin.winId,
        claim: true,
        allowForeign: true,
      });

      // Ephemeral space.close must NOT close desktop windows
      await core.invoke("space.close", { space: "work", mode: "ephemeral" });
      assert.equal(backend.clients.length, 3);

      // Default workspace space.close closes work's launched app, spares other's app, and reverts claimed editor to 'human'
      const closed = (await core.invoke("space.close", { space: "work" })) as {
        closedWindows: number;
      };
      assert.equal(closed.closedWindows, 1);
      assert.deepEqual(backend.stoppedUnits, [unitWork]);

      const after = (await core.invoke("desktop.windows", { space: "work", all: true })) as {
        windows: WindowInfo[];
      };
      const editorAfter = after.windows.find((w) => w.class === "nvim-qt")!;
      assert.equal(editorAfter.space, UNOWNED_SPACE);
      assert.equal(editorAfter.origin, "unowned");
    } finally {
      await cleanup();
    }
  });

  it("handles closeWindow timeouts, refuses force-killing shared-PID sibling windows, and allows concurrent desktop.wait + desktop.close", async () => {
    const { core, backend, cleanup } = makeTestDeskCore();
    try {
      const hex = encodeSpaceHex("closetest");
      const unitShared = `agent-desk-app-${hex}-shared.scope`;
      const unitSolo = `agent-desk-app-${hex}-solo.scope`;
      backend.cgroups.set(7100, `0::/app.slice/${unitShared}`);
      backend.cgroups.set(7200, `0::/app.slice/${unitSolo}`);
      backend.clients = [
        {
          address: "0x5001",
          stableId: "18000051",
          pid: 7100,
          class: "io.agentdesk.Editor",
          title: "Doc 1 (unsaved)",
          workspace: { id: -99, name: "special:agent" },
          tags: ["agent-desk*"],
        },
        {
          address: "0x5002",
          stableId: "18000052",
          pid: 7100,
          class: "io.agentdesk.Editor",
          title: "Doc 2",
          workspace: { id: -99, name: "special:agent" },
          tags: ["agent-desk*"],
        },
        {
          address: "0x5003",
          stableId: "18000053",
          pid: 7200,
          class: "io.agentdesk.Solo",
          title: "Hung Solo",
          workspace: { id: -99, name: "special:agent" },
          tags: ["agent-desk*"],
        },
      ];
      backend.ignoreGracefulClose.add("0x5001");
      backend.ignoreGracefulClose.add("0x5003");

      const wins = (await core.invoke("desktop.windows", { space: "closetest" })) as {
        windows: WindowInfo[];
      };
      const doc1 = wins.windows.find((w) => w.address === "0x5001")!;
      const doc2 = wins.windows.find((w) => w.address === "0x5002")!;
      const solo = wins.windows.find((w) => w.address === "0x5003")!;

      // 1. Graceful close timeout reports CLOSE_TIMEOUT refusal instead of false success
      const graceFail = await core.desktop.closeWindow("closetest", {
        winId: doc1.winId,
        graceMs: 120,
      });
      assert.equal(graceFail.outcome, "refused");
      assert.equal(graceFail.closed, false);
      assert.equal(graceFail.code, "CLOSE_TIMEOUT");

      // 2. Force close on shared-PID sibling window refuses SIGKILL (CLOSE_SHARED_PROCESS)
      const sharedFail = await core.desktop.closeWindow("closetest", {
        winId: doc1.winId,
        force: true,
        graceMs: 120,
      });
      assert.equal(sharedFail.outcome, "refused");
      assert.equal(sharedFail.code, "CLOSE_SHARED_PROCESS");

      // 3. Force close on isolated single-window scope stops the unit and succeeds
      const soloForce = await core.desktop.closeWindow("closetest", {
        winId: solo.winId,
        force: true,
        graceMs: 120,
      });
      assert.equal(soloForce.outcome, "delivered");
      assert.equal(soloForce.closed, true);
      assert.ok(backend.stoppedUnits.includes(unitSolo));

      // 4. desktop.wait(gone=true) in the same Space does NOT block concurrent desktop.close!
      const waitGone = core.invoke("desktop.wait", {
        space: "closetest",
        winId: doc2.winId,
        gone: true,
        timeoutMs: 2000,
      }) as Promise<{ outcome: string }>;
      await sleep(50);
      const doc2Closed = (await core.invoke("desktop.close", {
        space: "closetest",
        winId: doc2.winId,
      })) as { outcome: string; closed: boolean };
      assert.equal(doc2Closed.closed, true);
      const waitOut = await waitGone;
      assert.equal(waitOut.outcome, "delivered");
    } finally {
      await cleanup();
    }
  });

  it("handles launch failures, double-forking launchers, timeouts, cancellations, and leaves zero launch files behind", async () => {
    const { core, backend, dir, cleanup } = makeTestDeskCore();
    const launchDir = join(dir, "launch");
    try {
      // 1. Non-zero exit -> LAUNCH_FAILED
      backend.onExecCmd = (lua) => {
        const { specPath, statusPath } = parseHelperPathsFromLua(lua);
        rmSync(specPath, { force: true });
        writeFileSync(
          statusPath!,
          JSON.stringify({ exitCode: 127, error: "ENOENT", tail: "not found" }),
        );
      };
      await assert.rejects(
        core.invoke("desktop.launch", { space: "ltest", cmd: "missing-bin", timeoutMs: 1000 }),
        (e: unknown) =>
          e instanceof DeskError && e.code === "LAUNCH_FAILED" && /not found/.test(e.message),
      );
      assert.deepEqual(readdirSync(launchDir), []);

      // 2. Exit 0 with inactive scope and no window -> LAUNCH_HANDED_OFF
      backend.onExecCmd = (lua) => {
        const { specPath, statusPath } = parseHelperPathsFromLua(lua);
        rmSync(specPath, { force: true });
        writeFileSync(statusPath!, JSON.stringify({ exitCode: 0, tail: "" }));
      };
      await assert.rejects(
        core.invoke("desktop.launch", { space: "ltest", cmd: "single-inst", timeoutMs: 1000 }),
        (e: unknown) => e instanceof DeskError && e.code === "LAUNCH_HANDED_OFF",
      );
      assert.deepEqual(readdirSync(launchDir), []);

      // 3. Double-forking parent exits 0 while child stays active in scope and maps window 180ms later -> succeeds!
      backend.onExecCmd = (lua) => {
        const { unit, specPath, statusPath } = parseHelperPathsFromLua(lua);
        rmSync(specPath, { force: true });
        backend.activeScopes.add(unit);
        writeFileSync(statusPath!, JSON.stringify({ exitCode: 0, tail: "" }));
        setTimeout(() => {
          backend.cgroups.set(9500, `0::/app.slice/${unit}`);
          backend.clients.push({
            address: "0x9500",
            stableId: "18000950",
            pid: 9500,
            class: "io.agentdesk.Forked",
            title: "Forked Child",
            workspace: { id: -99, name: "special:agent" },
            tags: ["agent-desk*"],
          });
        }, 180);
      };
      const forkedRes = (await core.invoke("desktop.launch", {
        space: "ltest",
        cmd: "forking-app",
        timeoutMs: 2000,
      })) as { window: WindowInfo };
      assert.equal(forkedRes.window.title, "Forked Child");
      assert.deepEqual(readdirSync(launchDir), []);

      // 4. Cancellation (AbortSignal) during launch wait stops the unit and cleans files
      let cancelledUnit = "";
      backend.onExecCmd = (lua) => {
        const { unit, specPath } = parseHelperPathsFromLua(lua);
        cancelledUnit = unit;
        backend.activeScopes.add(unit);
        rmSync(specPath, { force: true });
      };
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 100);
      await assert.rejects(
        core.invoke(
          "desktop.launch",
          { space: "ltest", cmd: "slow-app", timeoutMs: 5000 },
          { signal: ac.signal },
        ),
        (e: unknown) => e instanceof DeskError && e.code === "CANCELLED",
      );
      assert.ok(backend.stoppedUnits.includes(cancelledUnit));
      assert.deepEqual(readdirSync(launchDir), []);
    } finally {
      await cleanup();
    }
  });

  it("retries grim -T pre-first-frame failures, rejects conflicting selectors, checks DPMS, and gates foreign screenshots on pause", async () => {
    const { core, backend, cleanup } = makeTestDeskCore();
    try {
      const hex = encodeSpaceHex("shotspace");
      backend.cgroups.set(8100, `0::/app.slice/agent-desk-app-${hex}-s1.scope`);
      backend.clients = [
        {
          address: "0x3001",
          stableId: "18000031",
          pid: 8100,
          class: "io.agentdesk.App",
          title: "App",
          workspace: { id: -99, name: "special:agent" },
          tags: ["agent-desk*"],
        },
      ];

      // Rejects conflicting winId + output
      await assert.rejects(
        core.invoke("desktop.shot", { space: "shotspace", winId: "w1", output: "focused" }),
        (e: unknown) => e instanceof DeskError && e.code === "INVALID_PARAMS",
      );

      backend.grimFailuresRemaining = 2;
      const shot = (await core.invoke("desktop.shot", {
        space: "shotspace",
        includeBase64: true,
      })) as { path: string; base64: string; winId: string };
      assert.ok(existsSync(shot.path));
      assert.ok(shot.base64.length > 20);

      backend.dpmsStatus = false;
      await assert.rejects(
        core.invoke("desktop.shot", { space: "shotspace" }),
        (e: unknown) => e instanceof DeskError && e.code === "DISPLAY_OFF",
      );
      backend.dpmsStatus = true;

      await core.invoke("human.pause", { reason: "2FA" });
      const ownedWhilePaused = (await core.invoke("desktop.shot", { space: "shotspace" })) as {
        path: string;
      };
      assert.ok(existsSync(ownedWhilePaused.path));

      let outputShotDone = false;
      const pendingOutput = core
        .invoke("desktop.shot", { space: "shotspace", output: "focused" })
        .then(() => {
          outputShotDone = true;
        });
      await sleep(50);
      assert.equal(outputShotDone, false);
      await core.invoke("human.resume", {});
      await pendingOutput;
      assert.equal(outputShotDone, true);
    } finally {
      await cleanup();
    }
  });

  it("verifies live focus before wtype text and Return, refuses on focus loss/failure, and handles clipboard", async () => {
    const { core, backend, cleanup } = makeTestDeskCore();
    try {
      const hex = encodeSpaceHex("inputspace");
      backend.cgroups.set(8300, `0::/app.slice/agent-desk-app-${hex}-i1.scope`);
      backend.clients = [
        {
          address: "0x4001",
          stableId: "18000041",
          pid: 8300,
          class: "io.agentdesk.Editor",
          title: "Editor",
          workspace: { id: -99, name: "special:agent" },
          tags: ["agent-desk*"],
        },
        {
          address: "0x4002",
          stableId: "18000042",
          pid: 8400,
          class: "ghostty",
          title: "User Terminal",
          workspace: { id: 1, name: "1" },
        },
      ];
      backend.activeStableId = "18000042";

      // 1. Background ASCII typing
      const asciiRes = (await core.invoke("desktop.type", {
        space: "inputspace",
        text: "abc",
        delayMs: 10,
      })) as { outcome: string; method: string };
      assert.equal(asciiRes.outcome, "delivered");
      assert.equal(asciiRes.method, "send_key_state");
      assert.equal(backend.activeStableId, "18000042");

      // 2. Non-US keymap guard
      backend.keymap = "French (AZERTY)";
      await assert.rejects(
        core.invoke("desktop.type", { space: "inputspace", text: "abc" }),
        (e: unknown) => e instanceof DeskError && e.code === "KEYMAP_UNSUPPORTED",
      );
      backend.keymap = "English (US)";

      // 3. Unicode without focus=true refuses without touching focus
      const refused = (await core.invoke("desktop.type", {
        space: "inputspace",
        text: "你好",
      })) as { outcome: string; code: string };
      assert.equal(refused.outcome, "refused");
      assert.equal(refused.code, "UNICODE_REQUIRES_FOCUS");
      assert.equal(backend.wtypeCalls.length, 0);

      // 4. Failed focus dispatch aborts before calling wtype (FOCUS_FAILED)
      backend.ignoreFocusDispatch = true;
      const focusFailed = (await core.invoke("desktop.type", {
        space: "inputspace",
        text: "你好",
        focus: true,
      })) as { outcome: string; code: string };
      assert.equal(focusFailed.outcome, "refused");
      assert.equal(focusFailed.code, "FOCUS_FAILED");
      assert.equal(backend.wtypeCalls.length, 0);
      backend.ignoreFocusDispatch = false;

      // 5. Focus lost right before submit Return aborts Return (FOCUS_LOST)
      backend.loseFocusAfterWtypeText = true;
      const focusLost = (await core.invoke("desktop.type", {
        space: "inputspace",
        text: "你好",
        submit: true,
        focus: true,
      })) as { outcome: string; code: string };
      assert.equal(focusLost.outcome, "refused");
      assert.equal(focusLost.code, "FOCUS_LOST");
      assert.deepEqual(backend.wtypeCalls, [["--", "你好"]]);
      backend.wtypeCalls = [];
      backend.loseFocusAfterWtypeText = false;
      backend.activeStableId = "18000042";
      backend.specialVisible = false;

      // 6. Clean Unicode focus=true delivery + focus & drawer restoration
      const uniOk = (await core.invoke("desktop.type", {
        space: "inputspace",
        text: "你好",
        submit: true,
        focus: true,
      })) as { outcome: string; method: string };
      assert.equal(uniOk.outcome, "delivered");
      assert.equal(uniOk.method, "wtype");
      assert.deepEqual(backend.wtypeCalls, [["--", "你好"], ["-k", "Return"]]);
      assert.equal(backend.activeStableId, "18000042");
      assert.equal(backend.specialVisible, false);

      // 7. Clipboard Strategy B
      const emptyClip = (await core.invoke("desktop.clipboard", { action: "get" })) as {
        empty: boolean;
      };
      assert.equal(emptyClip.empty, true);

      await core.invoke("desktop.clipboard", { text: "hello clip" });
      assert.equal(backend.lastWlCopyIgnoreStdio, true);
      const gotClip = (await core.invoke("desktop.clipboard", {})) as { text: string; empty: boolean };
      assert.equal(gotClip.text, "hello clip");

      await core.invoke("desktop.clipboard", { text: "s3cr3t", sensitive: true });
      await assert.rejects(
        core.invoke("desktop.clipboard", { action: "get" }),
        (e: unknown) => e instanceof DeskError && e.code === "CLIPBOARD_SENSITIVE",
      );

      await core.invoke("desktop.clipboard", { action: "clear" });
      assert.equal(
        ((await core.invoke("desktop.clipboard", { action: "get" })) as { empty: boolean }).empty,
        true,
      );
    } finally {
      await cleanup();
    }
  });
});

describe("Live Hyprland special:agent GTK4 integration smoke test (opt-in via AGENT_DESK_LIVE=1)", () => {
  it(
    "launches a silent GTK4 window in special:agent with zero focus theft, types ASCII under fcitx5, captures grim -T PNG, survives fresh DeskCore cgroup recovery, and cleans up",
    {
      skip: !(
        process.env.HYPRLAND_INSTANCE_SIGNATURE && process.env.AGENT_DESK_LIVE === "1"
      ),
    },
    async () => {
      const liveSpace = `live-${process.pid}-${Date.now().toString(36)}`;
      const dir = mkdtempSync(join(tmpdir(), "agent-desk-live-gtk4-"));
      const scriptPath = join(dir, "smoke_gtk4.py");
      const entryLogPath = join(dir, "entry.log");
      writeFileSync(
        scriptPath,
        [
          "import sys, gi",
          'gi.require_version("Gtk", "4.0")',
          "from gi.repository import Gtk, GLib",
          "log_path = sys.argv[1]",
          "def on_activate(app):",
          '    win = Gtk.ApplicationWindow(application=app, title="AgentDeskPhase2Smoke")',
          "    win.set_default_size(420, 220)",
          "    entry = Gtk.Entry()",
          '    entry.connect("changed", lambda e: open(log_path, "w").write(e.get_text()))',
          '    entry.connect("activate", lambda e: open(log_path, "w").write(e.get_text() + "\\nSUBMITTED"))',
          "    win.set_child(entry)",
          "    win.present()",
          "    entry.grab_focus()",
          "    GLib.timeout_add(25000, lambda: (app.quit(), False)[1])",
          'app = Gtk.Application(application_id="io.agentdesk.Phase2Smoke")',
          'app.connect("activate", on_activate)',
          "app.run([])",
        ].join("\n"),
      );

      const cfg = {
        ...loadConfig(),
        workspaceCdpPort: 1,
        ephemeralCdpPort: 1,
        runtimeDir: dir,
        dataDir: dir,
        shotsDir: join(dir, "shots"),
      };
      const core1 = new DeskCore(cfg);
      let core2: DeskCore | undefined;

      try {
        const exec = core1.desktop.getExec();
        const launched = (await core1.invoke("desktop.launch", {
          space: liveSpace,
          cmd: "python3",
          args: [scriptPath, entryLogPath],
          float: true,
          size: [420, 220],
        })) as { unit: string; window: WindowInfo };

        assert.ok(launched.window);
        assert.equal(launched.window.workspace, "special:agent");
        assert.equal(launched.window.space, liveSpace);

        const activeAfterLaunch = JSON.parse(
          (await exec.runFile("hyprctl", ["activewindow", "-j"])).stdout || "{}",
        ) as { stableId?: string };
        assert.notEqual(
          activeAfterLaunch.stableId,
          launched.window.stableId,
          "hidden special:agent window must never grab active focus",
        );

        await core1.invoke("desktop.type", {
          space: liveSpace,
          text: "Desk_2a:OK!",
          submit: true,
        });
        await sleep(150);
        assert.equal(readFileSync(entryLogPath, "utf8"), "Desk_2a:OK!\nSUBMITTED");

        const shot = (await core1.invoke("desktop.shot", {
          space: liveSpace,
        })) as { path: string };
        const pngBytes = readFileSync(shot.path);
        assert.ok(pngBytes.length > 500);
        assert.deepEqual(
          pngBytes.subarray(0, 8),
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        );

        core2 = new DeskCore(cfg);
        const recovered = (await core2.invoke("desktop.windows", {
          space: liveSpace,
        })) as { windows: WindowInfo[] };
        assert.equal(recovered.windows.length, 1);
        assert.equal(recovered.windows[0].stableId, launched.window.stableId);

        const closeRes = (await core2.invoke("space.close", { space: liveSpace })) as {
          closedWindows: number;
        };
        assert.equal(closeRes.closedWindows, 1);
        assert.deepEqual(readdirSync(join(dir, "launch")), []);
      } finally {
        await core1.invoke("space.close", { space: liveSpace }).catch(() => {});
        await core1.shutdown();
        if (core2) await core2.shutdown();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
