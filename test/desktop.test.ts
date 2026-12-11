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
import { fileURLToPath } from "node:url";
import { DeskCore } from "../src/daemon/core.ts";
import { UNOWNED_SPACE } from "../src/daemon/spaces.ts";
import { loadConfig } from "../src/shared/config.ts";
import { DeskError } from "../src/shared/errors.ts";
import { sleep } from "../src/shared/util.ts";
import {
  defaultDesktopExec,
  luaQuote,
  type DesktopExec,
  type ExecResult,
} from "../src/hyprland/exec.ts";
import {
  BROWSER_WINDOW_SPACE,
  encodeSpaceHex,
  parseUnitFromCgroup,
} from "../src/hyprland/windows.ts";
import { isPrintableUsAscii, normalizeHyprKey } from "../src/hyprland/input.ts";
import {
  buildDesktopReadText,
  buildDesktopSnapshot,
  normalizeUiRef,
  VIRTUALIZED_ITEM_ROLES,
  type AtspiHelperRequest,
  type RawAtspiNode,
} from "../src/hyprland/atspi.ts";
import type {
  DesktopClickResult,
  DesktopFillResult,
  DesktopReadResult,
  DesktopSnapshotResult,
  WindowInfo,
} from "../src/shared/protocol.ts";
import { parseDesktopCommand, parseGlobalFlags } from "../src/cli/desk.ts";
import { execFileSync, spawnSync } from "node:child_process";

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
  closeTargetOnWtypeReturn = false;
  failNextClientsOnce = false;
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
        if (this.failNextClientsOnce) {
          this.failNextClientsOnce = false;
          throw new Error("Transient hyprctl clients timeout");
        }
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
      if (args[0] === "-k" && args[1] === "Return" && this.closeTargetOnWtypeReturn) {
        this.clients = this.clients.filter((c) => c.stableId !== this.activeStableId);
        this.activeStableId = "";
        // Simulate Hyprland default close_special_on_empty = true when the last special window closes
        if (!this.clients.some((c) => c.workspace.name === "special:agent")) {
          this.specialVisible = false;
        }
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
        for (const unit of args.slice(2)) {
          this.stoppedUnits.push(unit);
          this.activeScopes.delete(unit);
          for (const [pid, cg] of this.cgroups.entries()) {
            if (cg.includes(unit)) {
              this.clients = this.clients.filter((c) => c.pid !== pid);
            }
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
    assert.deepEqual(normalizeHyprKey(" "), { mods: "", key: "space" });
    assert.deepEqual(normalizeHyprKey("Ctrl+ "), { mods: "CTRL", key: "space" });
    assert.throws(
      () => normalizeHyprKey("Ctrl+"),
      (e: unknown) => e instanceof DeskError && e.code === "INVALID_PARAMS",
    );
    assert.throws(
      () => normalizeHyprKey("Ctrl"),
      (e: unknown) => e instanceof DeskError && e.code === "INVALID_PARAMS",
    );
    assert.equal(isPrintableUsAscii("Hello, World! 123\r\n\t"), true);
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

function mkRawNode(
  partial: Partial<RawAtspiNode> & Pick<RawAtspiNode, "path" | "role">,
): RawAtspiNode {
  return {
    busName: partial.busName ?? ":1.50",
    path: partial.path,
    role: partial.role,
    name: partial.name ?? "",
    ...(partial.identityName !== undefined ? { identityName: partial.identityName } : {}),
    description: partial.description ?? "",
    states: partial.states ?? ["sensitive", "showing", "visible"],
    interfaces: partial.interfaces ?? ["Accessible", "Component"],
    actions: partial.actions ?? [],
    ...(partial.text !== undefined ? { text: partial.text } : {}),
    ...(partial.value !== undefined ? { value: partial.value } : {}),
    ...(partial.bounds !== undefined ? { bounds: partial.bounds } : {}),
    children: partial.children ?? [],
  };
}

describe("Phase 2b AT-SPI normalizer, read builder, and @uN ref validation", () => {
  it("filters GTK4/Qt6 pseudo-actions, collapses composite dropdown/menu buttons, synthesizes list labels, and redacts passwords", () => {
    const root = mkRawNode({
      path: "/app/frame1",
      role: "frame",
      name: "Settings",
      actions: ["window.close", "default.activate"],
      children: [
        mkRawNode({
          path: "/app/panel",
          role: "panel",
          children: [
            mkRawNode({
              path: "/app/lbl",
              role: "label",
              name: "系统设置",
              text: "系统设置",
              interfaces: ["Accessible", "Action", "Component", "Text"],
              actions: ["clipboard.copy", "selection.select-all", "menu.popup", "Set Focus"],
            }),
            mkRawNode({
              path: "/app/entry",
              role: "text",
              name: "Username",
              text: "larch",
              states: ["editable", "focusable", "focused", "sensitive", "showing", "visible"],
              interfaces: ["Accessible", "Action", "Component", "EditableText", "Text"],
              actions: ["activate"],
              bounds: { x: 10, y: 30, width: 240, height: 32 },
            }),
            mkRawNode({
              path: "/app/pwd",
              role: "password text",
              name: "Token",
              text: "***",
              states: ["editable", "focusable", "sensitive", "showing", "visible"],
              interfaces: ["Accessible", "Action", "Component", "EditableText", "Text"],
              actions: ["activate"],
            }),
            mkRawNode({
              path: "/app/dd",
              role: "combo box",
              name: "Beta",
              states: ["expandable", "sensitive", "showing", "visible"],
              children: [
                mkRawNode({
                  path: "/app/dd/toggle",
                  role: "toggle button",
                  name: "Beta",
                  interfaces: ["Accessible", "Action", "Component"],
                  actions: ["click"],
                  children: [
                    mkRawNode({
                      path: "/app/dd/lbl",
                      role: "label",
                      name: "Beta",
                      text: "Beta",
                    }),
                  ],
                }),
              ],
            }),
            mkRawNode({
              path: "/app/menubtn",
              role: "button",
              name: "Actions",
              actions: [],
              children: [
                mkRawNode({
                  path: "/app/menubtn/toggle",
                  role: "toggle button",
                  name: "Actions",
                  interfaces: ["Accessible", "Action", "Component"],
                  actions: ["click"],
                  children: [
                    mkRawNode({
                      path: "/app/menubtn/lbl",
                      role: "label",
                      name: "Actions",
                      text: "Actions",
                    }),
                  ],
                }),
              ],
            }),
            mkRawNode({
              path: "/app/row1",
              role: "list item",
              name: "",
              states: ["selectable", "selected", "sensitive", "showing", "visible"],
              children: [
                mkRawNode({
                  path: "/app/row1/lbl",
                  role: "label",
                  name: "项目 Alpha",
                  text: "项目 Alpha",
                }),
              ],
            }),
            mkRawNode({
              path: "/app/disbtn",
              role: "button",
              name: "Apply",
              states: ["focusable", "showing", "visible"], // lacks 'sensitive' -> disabled
              interfaces: ["Accessible", "Action", "Component"],
              actions: ["click"],
            }),
            mkRawNode({
              path: "/app/hidden_tab",
              role: "panel",
              name: "Hidden Page",
              states: ["sensitive", "visible"], // lacks 'showing' -> pruned
              children: [
                mkRawNode({
                  path: "/app/hidden_btn",
                  role: "button",
                  name: "Invisible Btn",
                  actions: ["click"],
                }),
              ],
            }),
          ],
        }),
        mkRawNode({
          path: "/app/modal",
          role: "dialog",
          name: "Confirm",
          states: ["modal", "sensitive", "showing", "visible"],
          children: [
            mkRawNode({
              path: "/app/modal/msg",
              role: "label",
              name: "确认保存配置？",
              text: "确认保存配置？",
            }),
          ],
        }),
      ],
    });

    const snap = buildDesktopSnapshot([root]);
    // Interactive refs: entry (@u1), pwd (@u2), combo (@u3), menubtn (@u4), row1 (@u5), disbtn (@u6)
    assert.equal(snap.refs.length, 6);
    assert.equal(snap.truncated, false);
    assert.equal(snap.refs[0].ref, "@u1");
    assert.equal(snap.refs[0].value, "larch");
    assert.equal(snap.refs[0].editable, true);
    assert.equal(snap.refs[0].focused, true);
    assert.deepEqual(snap.refs[0].bounds, { x: 10, y: 30, width: 240, height: 32 });
    // Automatic 'activate' on editable text is excluded from semantic actions
    assert.equal(snap.refs[0].actions, undefined);

    assert.equal(snap.refs[1].ref, "@u2");
    assert.equal(snap.refs[1].value, "***");

    assert.equal(snap.refs[2].ref, "@u3");
    assert.equal(snap.refs[2].role, "combo box");
    assert.deepEqual(snap.refs[2].actions, ["click"]);
    assert.equal(snap.refTargets.get("@u3")?.triggerPath, "/app/dd/toggle");

    assert.equal(snap.refs[3].ref, "@u4");
    assert.equal(snap.refs[3].name, "Actions");
    assert.equal(snap.refTargets.get("@u4")?.triggerPath, "/app/menubtn/toggle");

    assert.equal(snap.refs[4].ref, "@u5");
    assert.equal(snap.refs[4].name, "项目 Alpha");
    assert.equal(snap.refs[4].selected, true);
    assert.equal(snap.refTargets.get("@u5")?.checkName, true);

    assert.equal(snap.refs[5].ref, "@u6");
    assert.equal(snap.refs[5].enabled, false);
    assert.equal(snap.refs[5].disabled, true);

    assert.ok(!snap.text.includes("Invisible Btn"));
    assert.ok(snap.text.includes('label "系统设置"'));

    const capped = buildDesktopSnapshot([root], { interactiveOnly: true, maxNodes: 3 });
    assert.equal(capped.refs.length, 3);
    assert.equal(capped.truncated, true);
    assert.ok(!capped.text.includes("系统设置"));

    // Exact interactive cap (6) preserves trailing structural dialog text without truncation
    const cappedAtSix = buildDesktopSnapshot([root], { interactiveOnly: false, maxNodes: 6 });
    assert.equal(cappedAtSix.refs.length, 6);
    assert.equal(cappedAtSix.truncated, false);
    assert.ok(cappedAtSix.text.includes("确认保存配置？"));

    // Interactive-only exact cap (6) does not report truncated when no 7th interactive control exists
    const exactInteractiveCap = buildDesktopSnapshot([root], {
      interactiveOnly: true,
      maxNodes: 6,
    });
    assert.equal(exactInteractiveCap.refs.length, 6);
    assert.equal(exactInteractiveCap.truncated, false);

    // Open combo box with GtkPopover (panel -> scroll pane -> list -> list item) + editable entry preserves option & entry @uN refs
    const expandedComboRoot = mkRawNode({
      path: "/app/f2",
      role: "frame",
      name: "ComboFrame",
      children: [
        mkRawNode({
          path: "/app/combo",
          role: "combo box",
          name: "Alpha",
          states: ["expandable", "expanded", "sensitive", "showing", "visible"],
          children: [
            mkRawNode({
              path: "/app/combo/entry",
              role: "entry",
              name: "Filter",
              text: "Al",
              states: ["editable", "sensitive", "showing", "visible"],
              interfaces: ["Accessible", "Component", "EditableText", "Text"],
            }),
            mkRawNode({
              path: "/app/combo/toggle",
              role: "toggle button",
              name: "Alpha",
              interfaces: ["Accessible", "Action", "Component"],
              actions: ["click"],
            }),
            mkRawNode({
              path: "/app/combo/popover",
              role: "panel",
              children: [
                mkRawNode({
                  path: "/app/combo/scroll",
                  role: "scroll pane",
                  children: [
                    mkRawNode({
                      path: "/app/combo/list",
                      role: "list",
                      children: [
                        mkRawNode({
                          path: "/app/combo/opt1",
                          role: "list item",
                          name: "Alpha",
                          states: ["selectable", "selected", "sensitive", "showing", "visible"],
                        }),
                        mkRawNode({
                          path: "/app/combo/opt2",
                          role: "list item",
                          name: "Gamma",
                          states: ["selectable", "sensitive", "showing", "visible"],
                        }),
                      ],
                    }),
                  ],
                }),
              ],
            }),
          ],
        }),
      ],
    });
    const comboSnap = buildDesktopSnapshot([expandedComboRoot]);
    assert.deepEqual(
      comboSnap.refs.map((r) => `${r.role}:${r.name}`),
      ["combo box:Alpha", "entry:Filter", "list item:Alpha", "list item:Gamma"],
    );
    assert.equal(comboSnap.refTargets.get("@u1")?.triggerPath, "/app/combo/toggle");

    const readOut = buildDesktopReadText(root, []);
    assert.ok(readOut.text.startsWith("[Dialog / Alert]\n确认保存配置？"));
    assert.ok(readOut.text.includes("系统设置"));
    assert.ok(readOut.text.includes("Username: larch"));
    assert.ok(!readOut.text.includes("***"));
  });

  it("validates @uN refs and rejects browser @eN refs with an actionable message", () => {
    assert.equal(normalizeUiRef("@u12"), "@u12");
    assert.equal(normalizeUiRef("u4"), "@u4");
    assert.throws(
      () => normalizeUiRef("@e1"),
      (e: unknown) =>
        e instanceof DeskError && e.code === "INVALID_PARAMS" && /browser page ref/.test(e.message),
    );
    assert.throws(
      () => normalizeUiRef(""),
      (e: unknown) => e instanceof DeskError && e.code === "INVALID_PARAMS",
    );
  });

  it("loads CLI --help cleanly under Node native TypeScript stripping and rejects missing flag operands", async () => {
    const help = execFileSync(process.execPath, ["src/cli/desk.ts", "--help"], {
      cwd: join(fileURLToPath(import.meta.url), "..", ".."),
      encoding: "utf8",
    });
    assert.match(help, /win snap \[-i\]/);
    assert.match(help, /win fill <@uN> <text>/);

    await assert.rejects(
      parseDesktopCommand(["click", "@u3", "--action"], { space: "s", mode: "workspace" }),
      /Missing value for '--action'/,
    );
    await assert.rejects(
      parseDesktopCommand(["wait", "--text"], { space: "s", mode: "workspace" }),
      /Missing value for '--text'/,
    );
    await assert.rejects(
      parseDesktopCommand(["wait", "--text", "--gone"], { space: "s", mode: "workspace" }),
      /Missing value for '--text'/,
    );
    await assert.rejects(
      parseDesktopCommand(["snap", "--max"], { space: "s", mode: "workspace" }),
      /Missing value for '--max'/,
    );
    await assert.rejects(
      parseDesktopCommand(["read", "--max", "abc"], { space: "s", mode: "workspace" }),
      /Invalid numeric value 'abc' for '--max'/,
    );
    await assert.rejects(
      parseDesktopCommand(["snap", "--win", "--allow-foreign"], { space: "s", mode: "workspace" }),
      /Missing value for '--win'/,
    );
    await assert.rejects(
      parseDesktopCommand(["shot", "--output"], { space: "s", mode: "workspace" }),
      /Missing value for '--output'/,
    );
    await assert.rejects(
      parseDesktopCommand(["shot", "--scale", "abc"], { space: "s", mode: "workspace" }),
      /Invalid numeric value 'abc' for '--scale'/,
    );
    await assert.rejects(
      parseDesktopCommand(["shot", "--full"], { space: "s", mode: "workspace" }),
      /Unknown win shot option '--full'/,
    );
    assert.throws(() => parseGlobalFlags(["-s", "--json", "status"]), /Missing value for '-s'/);
    const g = parseGlobalFlags(["-s", "alpha", "win", "fill", "@u1", "--", "--json"]);
    assert.equal(g.space, "alpha");
    assert.equal(g.json, false);
    const fillJson = await parseDesktopCommand(g.rest.slice(1), { space: g.space, mode: g.mode });
    assert.equal(fillJson.params.text, "--json");
    const moveNeg = await parseDesktopCommand(
      ["move", "--x", "-20", "--y", "-10"],
      { space: "s", mode: "workspace" },
    );
    assert.deepEqual(moveNeg.params.move, [-20, -10]);
    const fillNeg = await parseDesktopCommand(
      ["fill", "@u5", "-10 items", "--submit"],
      { space: "s", mode: "workspace" },
    );
    assert.equal(fillNeg.params.text, "-10 items");
    assert.equal(fillNeg.params.submit, true);
    const shotNegRegion = await parseDesktopCommand(
      ["shot", "--region", "-1920,0 800x600"],
      { space: "s", mode: "workspace" },
    );
    assert.equal(shotNegRegion.params.region, "-1920,0 800x600");
    await assert.rejects(
      parseDesktopCommand(["move", "--x", "-10abc", "--y", "0"], { space: "s", mode: "workspace" }),
      /Invalid numeric value '-10abc' for '--x'/,
    );
    await assert.rejects(
      parseDesktopCommand(["list", "-a"], { space: "s", mode: "workspace" }),
      /Unknown win list option '-a'/,
    );
  });

  it("enforces Python helper multi-window frame ownership isolation, ambiguity refusal, and exhaustive search_tree_match completeness", () => {
    const pyCheck = execFileSync(
      "python3",
      [
        "-c",
        [
          "import importlib.util, json, sys",
          'spec = importlib.util.spec_from_file_location("atspi_helper", "src/hyprland/atspi-helper.py")',
          "mod = importlib.util.module_from_spec(spec)",
          "spec.loader.exec_module(mod)",
          "",
          "# 1. Claimed sibling frame must NEVER fall back to another window",
          'w1 = {"winId": "w1", "title": "Human Doc", "size": [600, 400]}',
          'w2 = {"winId": "w2", "title": "Claimed Doc", "size": [600, 400]}',
          'f1 = {"name": "Human Doc", "role": "frame", "states": {"showing", "visible"}, "bounds": {"x": 0, "y": 0, "width": 600, "height": 400}, "busName": ":1.9"}',
          'pop = {"name": "", "role": "popup menu", "states": {"showing", "visible"}, "bounds": {"x": 0, "y": 0, "width": 120, "height": 80}, "busName": ":1.9"}',
          "res_missing, code_missing, _ = mod.match_target_frame_from_list(w2, [w1], [f1, pop])",
          "",
          "# 2. Indistinguishable multi-window tie must refuse with ATSPI_AMBIGUOUS_WINDOW",
          'u1 = {"winId": "w1", "title": "Untitled", "size": [500, 400]}',
          'u2 = {"winId": "w2", "title": "Untitled", "size": [500, 400]}',
          'uf1 = {"name": "Untitled", "role": "frame", "states": {"showing", "visible"}, "bounds": {"x": 0, "y": 0, "width": 500, "height": 400}, "busName": ":1.9"}',
          'uf2 = {"name": "Untitled", "role": "frame", "states": {"showing", "visible"}, "bounds": {"x": 0, "y": 0, "width": 500, "height": 400}, "busName": ":1.9"}',
          "res_tie, code_tie, _ = mod.match_target_frame_from_list(u1, [u2], [uf1, uf2])",
          "",
          "# 3. Auxiliary popup must NOT attach to inactive sibling window",
          'a1 = {"winId": "w1", "title": "Active Win", "size": [500, 400], "focused": True}',
          'a2 = {"winId": "w2", "title": "Inactive Win", "size": [500, 400], "focused": False}',
          'af1 = {"name": "Active Win", "role": "frame", "states": {"showing", "visible", "active"}, "bounds": {"x": 0, "y": 0, "width": 500, "height": 400}, "busName": ":1.9"}',
          'af2 = {"name": "Inactive Win", "role": "frame", "states": {"showing", "visible"}, "bounds": {"x": 0, "y": 0, "width": 500, "height": 400}, "busName": ":1.9"}',
          "res_active, _, _ = mod.match_target_frame_from_list(a1, [a2], [af1, af2, pop])",
          "res_inactive, _, _ = mod.match_target_frame_from_list(a2, [a1], [af1, af2, pop])",
          "",
          "# 4. search_tree_match marks >250 child cap as incomplete when target is at index 251",
          "class FakeState:",
          "    def __init__(self, n): self.value_nick = n",
          "class FakeStateSet:",
          "    def __init__(self, sts): self._sts = [FakeState(s) for s in sts]",
          "    def get_states(self): return self._sts",
          "class FakeApp:",
          "    bus_name = ':1.9'",
          "class FakeAcc:",
          "    def __init__(self, path, role, name, children=None):",
          "        self.app = FakeApp(); self.path = path; self._role = role; self._name = name; self._ch = children or []",
          "    def get_state_set(self): return FakeStateSet(['showing', 'visible'])",
          "    def get_role_name(self): return self._role",
          "    def get_name(self): return self._name",
          "    def get_interfaces(self): return ['Accessible']",
          "    def get_child_count(self): return len(self._ch)",
          "    def get_child_at_index(self, i): return self._ch[i]",
          "kids = [FakeAcc(f'/c/{i}', 'label', f'Item {i}') for i in range(252)]",
          "kids[251] = FakeAcc('/c/251', 'label', 'TargetAt251')",
          "big_root = FakeAcc('/root', 'frame', 'Big', kids)",
          "hit_251, complete_251 = mod.search_tree_match([big_root], '', 'targetat251')",
          "small_root = FakeAcc('/sroot', 'frame', 'Small', kids[:10])",
          "hit_small, complete_small = mod.search_tree_match([small_root], '', 'targetat251')",
          "",
          "print(json.dumps({",
          '    "missing_ok": res_missing is None and code_missing == "ATSPI_UNAVAILABLE",',
          '    "tie_code": code_tie,',
          '    "active_aux": len(res_active["aux"]),',
          '    "inactive_aux": len(res_inactive["aux"]),',
          '    "hit_251": hit_251,',
          '    "complete_251": complete_251,',
          '    "hit_small": hit_small,',
          '    "complete_small": complete_small,',
          "}))",
        ].join("\n"),
      ],
      {
        cwd: join(fileURLToPath(import.meta.url), "..", ".."),
        encoding: "utf8",
      },
    );
    const parsed = JSON.parse(pyCheck.trim()) as Record<string, unknown>;
    assert.equal(parsed.missing_ok, true);
    assert.equal(parsed.tie_code, "ATSPI_AMBIGUOUS_WINDOW");
    assert.equal(parsed.active_aux, 1);
    assert.equal(parsed.inactive_aux, 0);
    assert.equal(parsed.hit_251, null);
    assert.equal(parsed.complete_251, false);
    assert.equal(parsed.hit_small, null);
    assert.equal(parsed.complete_small, true);
  });
});

describe("DeskCore Phase 2b AT-SPI refs, permissions, pause rules, actions, and semantic wait", () => {
  it("uses daemon-wide monotonic @uN refs across windows, resolves owning window when winId is omitted, and cleans refs on window close", async () => {
    const { core, backend, cleanup } = makeTestDeskCore();
    try {
      const hex = encodeSpaceHex("uistore");
      const unit = `agent-desk-app-${hex}-m1.scope`;
      backend.cgroups.set(6100, `0::/app.slice/${unit}`);
      backend.clients = [
        {
          address: "0x6101",
          stableId: "18000601",
          pid: 6100,
          class: "io.agentdesk.Multi",
          title: "Main Form",
          workspace: { id: -99, name: "special:agent" },
          tags: ["agent-desk*"],
        },
        {
          address: "0x6102",
          stableId: "18000602",
          pid: 6100,
          class: "io.agentdesk.Multi",
          title: "Confirm Modal",
          workspace: { id: -99, name: "special:agent" },
          floating: true,
          tags: ["agent-desk*"],
        },
      ];

      let mainExtraBtn = false;
      const filledOnWin: Array<{ winTitle: string; path: string; text: string }> = [];

      core.desktop.setAtspiRunner(async (req: AtspiHelperRequest) => {
        if (req.op === "tree") {
          if (req.target.title === "Main Form") {
            const children = [
              mkRawNode({
                busName: ":1.88",
                path: "/main/input",
                role: "text",
                name: "Query",
                text: "",
                states: ["editable", "sensitive", "showing", "visible"],
                interfaces: ["Accessible", "Component", "EditableText", "Text"],
              }),
              mkRawNode({
                busName: ":1.88",
                path: "/main/open",
                role: "button",
                name: "Open Modal",
                interfaces: ["Accessible", "Action", "Component"],
                actions: ["click"],
              }),
            ];
            if (mainExtraBtn) {
              children.unshift(
                mkRawNode({
                  busName: ":1.88",
                  path: "/main/newbtn",
                  role: "button",
                  name: "Inserted Top",
                  interfaces: ["Accessible", "Action", "Component"],
                  actions: ["click"],
                }),
              );
            }
            return {
              ok: true,
              busName: ":1.88",
              toolkit: "GTK",
              appPid: 6100,
              truncated: false,
              root: mkRawNode({ busName: ":1.88", path: "/main", role: "frame", name: "Main Form", children }),
            };
          }
          return {
            ok: true,
            busName: ":1.88",
            toolkit: "GTK",
            appPid: 6100,
            truncated: false,
            root: mkRawNode({
              busName: ":1.88",
              path: "/modal",
              role: "dialog",
              name: "Confirm Modal",
              children: [
                mkRawNode({
                  busName: ":1.88",
                  path: "/modal/ok",
                  role: "button",
                  name: "OK",
                  interfaces: ["Accessible", "Action", "Component"],
                  actions: ["click"],
                }),
              ],
            }),
          };
        }
        if (req.op === "fill") {
          filledOnWin.push({ winTitle: req.target.title, path: req.node.path, text: req.text });
          return {
            ok: true,
            outcome: "delivered",
            via: "editable_text",
            actualValue: req.text,
            readyForReturn: req.submit,
          };
        }
        if (req.op === "click") {
          return { ok: true, outcome: "delivered", via: "action", action: "click" };
        }
        return { ok: true, results: [] };
      });

      const wins = (await core.invoke("desktop.windows", { space: "uistore" })) as {
        windows: WindowInfo[];
      };
      const mainWin = wins.windows.find((w) => w.title === "Main Form")!;
      const modalWin = wins.windows.find((w) => w.title === "Confirm Modal")!;
      // Modal was discovered second, so it is currently activeInSpace!
      assert.equal(modalWin.activeInSpace, true);

      const sMain = (await core.invoke("desktop.snapshot", {
        space: "uistore",
        winId: mainWin.winId,
        interactiveOnly: true,
      })) as DesktopSnapshotResult;
      assert.deepEqual(
        sMain.refs.map((r) => r.ref),
        ["@u1", "@u2"],
      );

      // Snapshotting modal allocates @u3 (daemon-wide counter, no @u1 collision!)
      const sModal = (await core.invoke("desktop.snapshot", {
        space: "uistore",
        winId: modalWin.winId,
        interactiveOnly: true,
      })) as DesktopSnapshotResult;
      assert.deepEqual(
        sModal.refs.map((r) => r.ref),
        ["@u3"],
      );

      // Filling @u1 WITHOUT passing winId targets Main Form even though Confirm Modal is activeWinId,
      // and submit: true dispatches Return via send_key_state to Main Form's address!
      const fillRes = (await core.invoke("desktop.fill", {
        space: "uistore",
        ref: "@u1",
        text: "中文无焦点填表",
        submit: true,
      })) as DesktopFillResult;
      assert.equal(fillRes.outcome, "delivered");
      assert.equal(fillRes.winId, mainWin.winId);
      assert.equal(fillRes.submitted, true);
      assert.deepEqual(filledOnWin, [
        { winTitle: "Main Form", path: "/main/input", text: "中文无焦点填表" },
      ]);
      assert.ok(backend.evalCalls.some((c) => c.includes("0x6101") && c.includes('"Return"')));

      // Explicit mismatched winId refuses with STALE_REF
      const mismatch = (await core.invoke("desktop.click", {
        space: "uistore",
        winId: modalWin.winId,
        ref: "@u2",
      })) as DesktopClickResult;
      assert.equal(mismatch.outcome, "refused");
      assert.equal(mismatch.code, "STALE_REF");

      // Re-snapshotting Main Form keeps @u1/@u2 and assigns @u4 to newly inserted widget
      mainExtraBtn = true;
      const sMain2 = (await core.invoke("desktop.snapshot", {
        space: "uistore",
        winId: mainWin.winId,
        interactiveOnly: true,
      })) as DesktopSnapshotResult;
      assert.equal(sMain2.refs.find((r) => r.name === "Inserted Top")?.ref, "@u4");
      assert.equal(sMain2.refs.find((r) => r.name === "Query")?.ref, "@u1");
      assert.equal(sMain2.refs.find((r) => r.name === "Open Modal")?.ref, "@u2");

      // Closing modalWin immediately invalidates @u3 while keeping @u1/@u2 alive
      backend.clients = backend.clients.filter((c) => c.stableId !== modalWin.stableId);
      const staleModalClick = (await core.invoke("desktop.click", {
        space: "uistore",
        ref: "@u3",
      })) as DesktopClickResult;
      assert.equal(staleModalClick.outcome, "refused");
      assert.equal(staleModalClick.code, "STALE_REF");

      const liveMainClick = (await core.invoke("desktop.click", {
        space: "uistore",
        ref: "@u2",
      })) as DesktopClickResult;
      assert.equal(liveMainClick.outcome, "delivered");
    } finally {
      await cleanup();
    }
  });

  it("enforces AT-SPI read/write protection on Chrome & polkit, gates foreign reads on pause, and handles refusals & semantic wait", async () => {
    const { core, backend, cleanup } = makeTestDeskCore();
    try {
      const hexA = encodeSpaceHex("alpha");
      const hexB = encodeSpaceHex("beta");
      backend.cgroups.set(7001, `0::/app.slice/agent-desk-app-${hexA}-a1.scope`);
      backend.cgroups.set(7002, `0::/app.slice/agent-desk-app-${hexB}-b1.scope`);
      backend.clients = [
        {
          address: "0x7001",
          stableId: "18000701",
          pid: 7001,
          class: "io.agentdesk.Alpha",
          title: "Alpha App",
          workspace: { id: -99, name: "special:agent" },
          tags: ["agent-desk*"],
        },
        {
          address: "0x7002",
          stableId: "18000702",
          pid: 7002,
          class: "io.agentdesk.Beta",
          title: "Beta App",
          workspace: { id: -99, name: "special:agent" },
          tags: ["agent-desk*"],
        },
        {
          address: "0x7003",
          stableId: "18000703",
          pid: 7003,
          class: "folio",
          title: "Human Notes",
          workspace: { id: 1, name: "1" },
        },
        {
          address: "0x7004",
          stableId: "18000704",
          pid: 7004,
          class: "omarchy-agent-chrome",
          title: "Shared Chrome",
          workspace: { id: -99, name: "special:agent" },
        },
        {
          address: "0x7005",
          stableId: "18000705",
          pid: 7005,
          class: "hyprpolkitagent",
          title: "Authenticate",
          workspace: { id: 1, name: "1" },
        },
      ];

      let waitPoll = 0;
      core.desktop.setAtspiRunner(async (req: AtspiHelperRequest) => {
        if (req.op === "tree") {
          return {
            ok: true,
            busName: `:1.${req.target.pid}`,
            toolkit: "GTK",
            appPid: req.target.pid,
            truncated: false,
            root: mkRawNode({
              busName: `:1.${req.target.pid}`,
              path: "/root",
              role: "frame",
              name: req.target.title,
              children: [
                mkRawNode({
                  busName: `:1.${req.target.pid}`,
                  path: "/chk",
                  role: "check box",
                  name: "GtkCheck",
                }),
                mkRawNode({
                  busName: `:1.${req.target.pid}`,
                  path: "/lbl",
                  role: "label",
                  name: `Hello ${req.target.title}`,
                  text: `Hello ${req.target.title}`,
                }),
              ],
            }),
          };
        }
        if (req.op === "click") {
          return {
            ok: true,
            outcome: "refused",
            code: "NO_ACTION",
            detail: "GtkCheckButton exposes no AT-SPI action",
          };
        }
        if (req.op === "fill") {
          return {
            ok: true,
            outcome: "refused",
            code: "VALUE_MISMATCH",
            actualValue: "clamped",
            detail: "Clamped to max length",
          };
        }
        if (req.op === "wait_query") {
          waitPoll++;
          // Poll 1: simulate transient helper "unavailable" — gone=true MUST NOT false-succeed!
          if (waitPoll === 1) {
            return {
              ok: true,
              results: req.candidates.map((c) => ({ winId: c.winId, status: "unavailable" })),
            };
          }
          // Poll 2: still matched
          if (waitPoll === 2) {
            return {
              ok: true,
              results: req.candidates.map((c) => ({
                winId: c.winId,
                status: "matched",
                matched: { role: "dialog", name: "Loading" },
              })),
            };
          }
          // Poll 3: cleanly gone!
          return {
            ok: true,
            results: req.candidates.map((c) => ({ winId: c.winId, status: "not_matched" })),
          };
        }
        return { ok: false, code: "ATSPI_ERROR", message: "unexpected" };
      });

      const all = (await core.invoke("desktop.windows", { space: "alpha", all: true })) as {
        windows: WindowInfo[];
      };
      const alphaWin = all.windows.find((w) => w.class === "io.agentdesk.Alpha")!;
      const betaWin = all.windows.find((w) => w.class === "io.agentdesk.Beta")!;
      const humanWin = all.windows.find((w) => w.class === "folio")!;
      const chromeWin = all.windows.find((w) => w.class === "omarchy-agent-chrome")!;
      const polkitWin = all.windows.find((w) => w.class === "hyprpolkitagent")!;

      // Chrome and Polkit are blocked even for read-only snapshot / read / semantic wait!
      for (const method of ["desktop.snapshot", "desktop.read"] as const) {
        await assert.rejects(
          core.invoke(method, { space: "alpha", winId: chromeWin.winId, allowForeign: true }),
          (e: unknown) => e instanceof DeskError && e.code === "PROTECTED_BROWSER_WINDOW",
        );
        await assert.rejects(
          core.invoke(method, { space: "alpha", winId: polkitWin.winId, allowForeign: true }),
          (e: unknown) => e instanceof DeskError && e.code === "PROTECTED_WINDOW",
        );
      }
      await assert.rejects(
        core.invoke("desktop.wait", {
          space: "alpha",
          winId: chromeWin.winId,
          text: "secret",
          timeoutMs: 300,
        }),
        (e: unknown) => e instanceof DeskError && e.code === "PROTECTED_BROWSER_WINDOW",
      );

      // Other Space's window cannot be read without allowForeign
      await assert.rejects(
        core.invoke("desktop.read", { space: "alpha", winId: betaWin.winId }),
        (e: unknown) => e instanceof DeskError && e.code === "WINDOW_OWNED_BY_OTHER_SPACE",
      );

      // Human window can be read without allowForeign, but blocks while paused (whereas own window reads immediately while paused)
      const humanSnap = (await core.invoke("desktop.snapshot", {
        space: "alpha",
        winId: humanWin.winId,
      })) as DesktopSnapshotResult;
      assert.equal(humanSnap.refs.length, 1);

      // Mutating human window via @uN without allowForeign is rejected even when winId is omitted!
      await assert.rejects(
        core.invoke("desktop.click", { space: "alpha", ref: humanSnap.refs[0].ref }),
        (e: unknown) => e instanceof DeskError && e.code === "FOREIGN_WINDOW_DENIED",
      );

      // Non-string fill text rejected immediately
      await assert.rejects(
        core.invoke("desktop.fill", { space: "alpha", ref: humanSnap.refs[0].ref, text: 123 }),
        (e: unknown) => e instanceof DeskError && e.code === "INVALID_PARAMS",
      );

      // Pause behavior: own-Space read succeeds while paused; foreign human read waits for resume
      await core.invoke("human.pause", { reason: "Takeover" });
      const ownRead = (await core.invoke("desktop.read", {
        space: "alpha",
        winId: alphaWin.winId,
      })) as DesktopReadResult;
      assert.match(ownRead.text, /Hello Alpha App/);

      let humanReadDone = false;
      const pendingHumanRead = core
        .invoke("desktop.read", { space: "alpha", winId: humanWin.winId })
        .then(() => {
          humanReadDone = true;
        });
      await sleep(50);
      assert.equal(humanReadDone, false);
      await core.invoke("human.resume", {});
      await pendingHumanRead;
      assert.equal(humanReadDone, true);

      // Structured refusals (NO_ACTION, VALUE_MISMATCH)
      const ownSnap = (await core.invoke("desktop.snapshot", {
        space: "alpha",
        winId: alphaWin.winId,
      })) as DesktopSnapshotResult;
      const noAct = (await core.invoke("desktop.click", {
        space: "alpha",
        ref: ownSnap.refs[0].ref,
      })) as DesktopClickResult;
      assert.equal(noAct.outcome, "refused");
      assert.equal(noAct.code, "NO_ACTION");

      const valMismatch = (await core.invoke("desktop.fill", {
        space: "alpha",
        ref: ownSnap.refs[0].ref,
        text: "too-long",
      })) as DesktopFillResult;
      assert.equal(valMismatch.outcome, "refused");
      assert.equal(valMismatch.code, "VALUE_MISMATCH");
      assert.equal(valMismatch.actualValue, "clamped");

      // Semantic wait(gone=true) ignores poll 1 ("unavailable") and poll 2 ("matched"), succeeding on poll 3 ("not_matched")
      const waitGone = (await core.invoke("desktop.wait", {
        space: "alpha",
        winId: alphaWin.winId,
        role: "dialog",
        text: "Loading",
        gone: true,
        timeoutMs: 3000,
      })) as { outcome: string };
      assert.equal(waitGone.outcome, "delivered");
      assert.equal(waitPoll, 3);
    } finally {
      await cleanup();
    }
  });

  it("evicts old @uN when a virtualized path recycles on re-snapshot, re-authorizes foreign reads after pause, honors long read budgets, and cancels post-fill Return on abort", async () => {
    const { core, backend, cleanup } = makeTestDeskCore();
    try {
      const hexA = encodeSpaceHex("alpha");
      backend.cgroups.set(7101, `0::/app.slice/agent-desk-app-${hexA}-v1.scope`);
      backend.clients = [
        {
          address: "0x7101",
          stableId: "18000711",
          pid: 7101,
          class: "io.agentdesk.ListApp",
          title: "ListApp",
          workspace: { id: -99, name: "special:agent" },
          tags: ["agent-desk*"],
        },
        {
          address: "0x7102",
          stableId: "18000712",
          pid: 7102,
          class: "folio",
          title: "HumanDoc",
          workspace: { id: 1, name: "1" },
        },
      ];

      let currentRowLabel = "Row   Alpha";
      const longDoc = "长文本段落".repeat(1700); // 8,500 chars (> 4,000, < 16,000)
      let seenMaxTextChars = 0;
      const ac = new AbortController();
      let abortDuringFill = false;
      const fillNodesSeen: Array<{ expectedName: string; checkName: boolean }> = [];

      core.desktop.setAtspiRunner(async (req: AtspiHelperRequest) => {
        if (req.op === "tree") {
          seenMaxTextChars = req.maxTextChars ?? 4000;
          return {
            ok: true,
            busName: ":1.91",
            toolkit: "Qt",
            appPid: req.target.pid,
            truncated: seenMaxTextChars < longDoc.length,
            root: mkRawNode({
              busName: ":1.91",
              path: "/root",
              role: "frame",
              name: req.target.title,
              children: [
                mkRawNode({
                  busName: ":1.91",
                  path: "/list/recycled_cell",
                  role: "table cell",
                  name: currentRowLabel,
                  states: ["editable", "selectable", "sensitive", "showing", "visible"],
                  interfaces: ["Accessible", "Component", "EditableText", "Text"],
                }),
                mkRawNode({
                  busName: ":1.91",
                  path: "/doc",
                  role: "document text",
                  name: "Body",
                  text: longDoc.slice(0, seenMaxTextChars),
                }),
              ],
            }),
          };
        }
        if (req.op === "fill") {
          fillNodesSeen.push({
            expectedName: req.node.expectedName,
            checkName: req.node.checkName,
          });
          if (abortDuringFill) {
            ac.abort();
          }
          return {
            ok: true,
            outcome: "delivered",
            via: "editable_text",
            actualValue: req.text,
            readyForReturn: true,
          };
        }
        if (req.op === "wait_query") {
          await sleep(60);
          return {
            ok: true,
            results: req.candidates.map((c) => ({ winId: c.winId, status: "incomplete" })),
          };
        }
        return { ok: true, outcome: "delivered", via: "selection", action: "select" };
      });

      const all = (await core.invoke("desktop.windows", { space: "alpha", all: true })) as {
        windows: WindowInfo[];
      };
      const ownWin = all.windows.find((w) => w.class === "io.agentdesk.ListApp")!;
      const humanWin = all.windows.find((w) => w.class === "folio")!;

      // 1. Virtualized path recycling across re-snapshots invalidates old @uN instead of retargeting!
      const s1 = (await core.invoke("desktop.snapshot", {
        space: "alpha",
        winId: ownWin.winId,
        interactiveOnly: true,
      })) as DesktopSnapshotResult;
      const oldRef = s1.refs[0].ref;
      assert.equal(s1.refs[0].name, "Row Alpha");

      currentRowLabel = "Row Beta";
      const s2 = (await core.invoke("desktop.snapshot", {
        space: "alpha",
        winId: ownWin.winId,
        interactiveOnly: true,
      })) as DesktopSnapshotResult;
      const newRef = s2.refs[0].ref;
      assert.notEqual(newRef, oldRef);

      const staleOldClick = (await core.invoke("desktop.click", {
        space: "alpha",
        ref: oldRef,
      })) as DesktopClickResult;
      assert.equal(staleOldClick.outcome, "refused");
      assert.equal(staleOldClick.code, "STALE_REF");

      // 2. Fill on virtualized editable cell passes checkName + expectedName, and abort cancels Return!
      abortDuringFill = true;
      const evalCountBefore = backend.evalCalls.length;
      await assert.rejects(
        core.invoke(
          "desktop.fill",
          { space: "alpha", ref: newRef, text: "val", submit: true },
          { signal: ac.signal },
        ),
        (e: unknown) => e instanceof DeskError && e.code === "CANCELLED",
      );
      assert.deepEqual(fillNodesSeen, [{ expectedName: "Row Beta", checkName: true }]);
      assert.equal(backend.evalCalls.length, evalCountBefore, "aborted fill must not dispatch Return");

      // 3. Long 8,500-char read with default 16,000 budget preserves full text with truncated: false
      const fullRead = (await core.invoke("desktop.read", {
        space: "alpha",
        winId: ownWin.winId,
      })) as DesktopReadResult;
      assert.equal(fullRead.truncated, false);
      assert.ok(fullRead.text.includes(longDoc));

      // 4. Paused foreign read re-authorizes after resume (if claimed by space 'beta' meanwhile, rejects!)
      await core.invoke("human.pause", { reason: "Takeover" });
      const pendingRead = core.invoke("desktop.read", {
        space: "alpha",
        winId: humanWin.winId,
      });
      await sleep(40);
      // Suppose humanWin closes while paused:
      backend.clients = backend.clients.filter((c) => c.stableId !== humanWin.stableId);
      await core.invoke("human.resume", {});
      await assert.rejects(
        pendingRead,
        (e: unknown) => e instanceof DeskError && e.code === "WINDOW_NOT_FOUND",
      );

      // 5. Semantic wait(gone=true) does not false-succeed on "incomplete" and respects short timeoutMs budget
      const t0 = Date.now();
      const shortWait = (await core.invoke("desktop.wait", {
        space: "alpha",
        winId: ownWin.winId,
        text: "still-here",
        gone: true,
        timeoutMs: 140,
      })) as { outcome: string; code?: string };
      const elapsed = Date.now() - t0;
      assert.equal(shortWait.outcome, "refused");
      assert.equal(shortWait.code, "WAIT_TIMEOUT");
      assert.ok(elapsed < 600, `expected bounded wait budget, got ${elapsed}ms`);
    } finally {
      await cleanup();
    }
  });

  it("enforces protected/pause/cross-Space rules on desktop.shot, desktop.clipboard(get), desktop.wait(winId), initialSync transient retry, dialog-closing focus restore, CRLF/space input, launch-helper, and Python click/fill helpers", async () => {
    const { core, backend, dir, cleanup } = makeTestDeskCore();
    try {
      const hexA = encodeSpaceHex("alpha");
      const hexB = encodeSpaceHex("beta");
      const unitA = `agent-desk-app-${hexA}-s1.scope`;
      const unitB = `agent-desk-app-${hexB}-s2.scope`;
      backend.cgroups.set(8101, `0::/app.slice/${unitA}`);
      backend.cgroups.set(8102, `0::/app.slice/${unitB}`);
      backend.clients = [
        {
          address: "0x8100",
          stableId: "18000810",
          pid: 8100,
          class: "foot",
          title: "UserTerm",
          workspace: { id: 1, name: "1" },
        },
        {
          address: "0x8101",
          stableId: "18000811",
          pid: 8101,
          class: "io.agentdesk.Alpha",
          title: "AlphaMovedByHuman",
          workspace: { id: 2, name: "2" }, // pre-existing on workspace 2 before initial sync
          tags: ["agent-desk*"],
        },
        {
          address: "0x8102",
          stableId: "18000812",
          pid: 8102,
          class: "io.agentdesk.Beta",
          title: "BetaDialog",
          workspace: { id: -99, name: "special:agent" },
          tags: ["agent-desk*"],
        },
        {
          address: "0x8103",
          stableId: "18000813",
          pid: 8103,
          class: "omarchy-agent-chrome",
          title: "Chrome",
          workspace: { id: -99, name: "special:agent" },
        },
        {
          address: "0x8104",
          stableId: "18000814",
          pid: 8104,
          class: "hyprpolkitagent",
          title: "Auth",
          workspace: { id: 1, name: "1" },
        },
      ];
      backend.activeStableId = "18000810";

      // #9: Transient initial sync failure must NOT mark initialSyncDone=true or yank user-moved windows on retry
      backend.failNextClientsOnce = true;
      await assert.rejects(core.desktop.syncWindows(), /Transient hyprctl clients timeout/);
      const allRes = (await core.invoke("desktop.windows", { space: "alpha", all: true })) as {
        windows: WindowInfo[];
      };
      assert.equal(
        backend.evalCalls.filter((c) => c.includes("+agent-desk")).length,
        0,
        "retry after failed initial sync must still skip re-homing pre-existing windows",
      );

      const userWin = allRes.windows.find((w) => w.class === "foot")!;
      const alphaWin = allRes.windows.find((w) => w.class === "io.agentdesk.Alpha")!;
      const betaWin = allRes.windows.find((w) => w.class === "io.agentdesk.Beta")!;
      const chromeWin = allRes.windows.find((w) => w.class === "omarchy-agent-chrome")!;
      const polkitWin = allRes.windows.find((w) => w.class === "hyprpolkitagent")!;

      // #1: desktop.shot blocks protected Chrome & polkit windows, and re-authorizes foreign windows after pause
      await assert.rejects(
        core.invoke("desktop.shot", { space: "alpha", winId: chromeWin.winId }),
        (e: unknown) => e instanceof DeskError && e.code === "PROTECTED_BROWSER_WINDOW",
      );
      await assert.rejects(
        core.invoke("desktop.shot", { space: "alpha", winId: polkitWin.winId, allowForeign: true }),
        (e: unknown) => e instanceof DeskError && e.code === "PROTECTED_WINDOW",
      );

      await core.invoke("human.pause", { reason: "2FA" });
      const pendingShot = core.invoke("desktop.shot", { space: "alpha", winId: userWin.winId });
      // #2: desktop.clipboard(get) must also wait while paused
      backend.clipboardTypes = ["text/plain;charset=utf-8"];
      backend.clipboardText = "otp-654321";
      let clipResolved = false;
      const pendingClip = core
        .invoke("desktop.clipboard", { space: "alpha", action: "get" })
        .then((r) => {
          clipResolved = true;
          return r;
        });
      await sleep(40);
      assert.equal(clipResolved, false, "clipboard get must block during human pause");

      // Suppose userWin closes while paused before resume:
      backend.clients = backend.clients.filter((c) => c.stableId !== userWin.stableId);
      await core.invoke("human.resume", {});
      await assert.rejects(
        pendingShot,
        (e: unknown) => e instanceof DeskError && e.code === "WINDOW_NOT_FOUND",
      );
      const clipOut = (await pendingClip) as { text: string };
      assert.equal(clipOut.text, "otp-654321");

      // #4: desktop.wait with another Space's winId rejects with WINDOW_OWNED_BY_OTHER_SPACE (even with gone: true)
      await assert.rejects(
        core.invoke("desktop.wait", { space: "alpha", winId: betaWin.winId, gone: true }),
        (e: unknown) => e instanceof DeskError && e.code === "WINDOW_OWNED_BY_OTHER_SPACE",
      );

      // #8: desktop.key(" ") & "Ctrl+ ", and desktop.type with CRLF ASCII in background zero-focus mode
      const spaceKeyRes = (await core.invoke("desktop.key", {
        space: "alpha",
        winId: alphaWin.winId,
        key: " ",
      })) as { outcome: string; key: string };
      assert.equal(spaceKeyRes.outcome, "delivered");
      assert.equal(spaceKeyRes.key, "space");

      const ctrlSpaceRes = (await core.invoke("desktop.key", {
        space: "alpha",
        winId: alphaWin.winId,
        key: "Ctrl+ ",
      })) as { outcome: string; key: string };
      assert.equal(ctrlSpaceRes.key, "CTRL+space");

      const evalBeforeType = backend.evalCalls.length;
      const crlfRes = (await core.invoke("desktop.type", {
        space: "alpha",
        winId: alphaWin.winId,
        text: "a\r\nb",
      })) as { outcome: string; method: string };
      assert.equal(crlfRes.outcome, "delivered");
      assert.equal(crlfRes.method, "send_key_state");
      const batchLua = backend.evalCalls.slice(evalBeforeType).join("\n");
      assert.equal(
        (batchLua.match(/key = "Return", state = "down"/g) || []).length,
        1,
        "a\\r\\nb must dispatch a single Return key-down, not double Return",
      );

      // #3: desktop.type(..., { focus: true, submit: true }) restores special:agent & prior window even when Return closes dialog
      // Remove chromeWin temporarily so betaWin is the ONLY window in special:agent (exercises close_special_on_empty = true + empty activeStableId)
      backend.clients = backend.clients.filter((c) => c.stableId !== chromeWin.stableId);
      backend.clients.push({
        address: "0x8199",
        stableId: "18000899",
        pid: 8199,
        class: "foot",
        title: "ForegroundUser",
        workspace: { id: 1, name: "1" },
      });
      backend.activeStableId = "18000899";
      backend.specialVisible = false;
      backend.closeTargetOnWtypeReturn = true;
      const focusedSubmit = (await core.invoke("desktop.type", {
        space: "beta",
        winId: betaWin.winId,
        text: "保存",
        focus: true,
        submit: true,
      })) as { outcome: string };
      assert.equal(focusedSubmit.outcome, "delivered");
      assert.equal(backend.specialVisible, false, "special:agent must close after target dialog closes on submit");
      assert.equal(backend.activeStableId, "18000899", "prior user active window must be restored even when close_special_on_empty hid special:agent");

      // #10a: Direct launch-helper.ts execution (spec unlink, failure status + stderr tail, sentinel detachment)
      const helperPath = join(fileURLToPath(import.meta.url), "..", "..", "src", "hyprland", "launch-helper.ts");
      const specFail = join(dir, "fail.spec.json");
      const statusFail = join(dir, "fail.status.json");
      const waitingFail = join(dir, "fail.waiting");
      writeFileSync(
        specFail,
        JSON.stringify({
          cmd: process.execPath,
          args: ["-e", 'process.stderr.write("fatal-gui-init\\n"); process.exit(7);'],
        }),
      );
      writeFileSync(waitingFail, "");
      const rFail = spawnSync(process.execPath, [helperPath, specFail, statusFail, waitingFail], {
        encoding: "utf8",
      });
      assert.equal(rFail.status, 7);
      assert.equal(existsSync(specFail), false, "launch-helper must unlink spec.json immediately");
      const writtenStatus = JSON.parse(readFileSync(statusFail, "utf8")) as {
        exitCode: number;
        tail: string;
      };
      assert.equal(writtenStatus.exitCode, 7);
      assert.match(writtenStatus.tail, /fatal-gui-init/);

      const specDetached = join(dir, "ok.spec.json");
      const statusDetached = join(dir, "ok.status.json");
      const waitingDetached = join(dir, "ok.waiting"); // intentionally NOT created
      writeFileSync(
        specDetached,
        JSON.stringify({
          cmd: process.execPath,
          args: ["-e", 'console.log("noisy-output"); process.exit(0);'],
        }),
      );
      const rOk = spawnSync(process.execPath, [helperPath, specDetached, statusDetached, waitingDetached]);
      assert.equal(rOk.status, 0);
      assert.equal(existsSync(statusDetached), false, "no status file written once waiting sentinel is gone");

      // #10b: Direct Python unit test for validate_live_node, click_validated_node, fill_numeric_value, fill_editable_text
      const pyActions = execFileSync(
        "python3",
        [
          "-c",
          [
            "import importlib.util, json",
            'spec = importlib.util.spec_from_file_location("atspi_helper", "src/hyprland/atspi-helper.py")',
            "mod = importlib.util.module_from_spec(spec)",
            "spec.loader.exec_module(mod)",
            "",
            "class FakeState:",
            "    def __init__(self, n): self.value_nick = n",
            "class FakeStateSet:",
            "    def __init__(self, sts): self._sts = [FakeState(s) for s in sts]",
            "    def get_states(self): return self._sts",
            "class FakeApp:",
            "    bus_name = ':1.55'",
            "class FakeWidget:",
            "    def __init__(self, path, role, name='', states=None, ifcs=None, actions=None, text='', val=None, clamp=None, can_focus=False, parent=None, idx=0, children=None):",
            "        self.app = FakeApp(); self.path = path; self._role = role; self._name = name",
            "        self.states = set(states or ['showing', 'visible', 'sensitive'])",
            "        self.ifcs = list(ifcs or ['Accessible', 'Component'])",
            "        self.actions = list(actions or [])",
            "        self.text = text; self.val = val; self.clamp = clamp; self.can_focus = can_focus",
            "        self.parent = parent; self.idx = idx; self.children = list(children or [])",
            "        self.last_insert_len = None; self.clicked = []",
            "    def get_state_set(self): return FakeStateSet(self.states)",
            "    def get_role_name(self): return self._role",
            "    def get_name(self): return self._name",
            "    def get_interfaces(self): return self.ifcs",
            "    def get_child_count(self): return len(self.children)",
            "    def get_child_at_index(self, i): return self.children[i]",
            "    def get_parent(self): return self.parent",
            "    def get_index_in_parent(self): return self.idx",
            "",
            "# Monkeypatch Atspi class methods onto FakeWidget state",
            "mod.Atspi.Action.get_n_actions = lambda a: len(a.actions)",
            "mod.Atspi.Action.get_action_name = lambda a, i: a.actions[i]",
            "def fake_do_action(a, i):",
            "    a.clicked.append(a.actions[i])",
            "    return True",
            "mod.Atspi.Action.do_action = fake_do_action",
            "def fake_grab_focus(a):",
            "    if a.can_focus: a.states.add('focused'); return True",
            "    return False",
            "mod.Atspi.Component.grab_focus = fake_grab_focus",
            "def fake_select_child(p, idx):",
            "    p.children[idx].states.add('selected'); return True",
            "mod.Atspi.Selection.select_child = fake_select_child",
            "mod.Atspi.Value.get_current_value = lambda a: a.val[0]",
            "mod.Atspi.Value.get_minimum_value = lambda a: a.val[1]",
            "mod.Atspi.Value.get_maximum_value = lambda a: a.val[2]",
            "def fake_set_val(a, v):",
            "    a.val[0] = a.clamp if a.clamp is not None else v",
            "mod.Atspi.Value.set_current_value = fake_set_val",
            "mod.Atspi.Text.get_character_count = lambda a: len(a.text)",
            "mod.Atspi.Text.get_text = lambda a, s, e: a.text[s:e]",
            "def fake_set_text(a, t): a.text = t; return True",
            "def fake_insert_text(a, pos, t, length):",
            "    a.last_insert_len = length",
            "    a.text = a.text[:pos] + t + a.text[pos:]",
            "    return True",
            "mod.Atspi.EditableText.set_text_contents = fake_set_text",
            "mod.Atspi.EditableText.insert_text = fake_insert_text",
            "",
            "# 1. validate_live_node: DISABLED vs virtualized STALE_REF",
            "dis_btn = FakeWidget('/btn', 'button', 'Run', states=['showing', 'visible'])",
            "vrow = FakeWidget('/row', 'list item', 'Row B', states=['showing', 'visible', 'sensitive'])",
            "root = FakeWidget('/root', 'frame', 'App', children=[dis_btn, vrow])",
            "resolved = {'primary': {'acc': root, 'busName': ':1.55'}, 'aux': []}",
            "_, c_dis, _ = mod.validate_live_node(resolved, {'busName': ':1.55', 'path': '/btn', 'expectedRole': 'button'})",
            "_, c_stale, _ = mod.validate_live_node(resolved, {'busName': ':1.55', 'path': '/row', 'expectedRole': 'list item', 'expectedName': 'Row A', 'checkName': True})",
            "",
            "# 2. click_validated_node: composite triggerPath, Selection tab, and editable text NO_ACTION",
            "inner_tgl = FakeWidget('/dd/tgl', 'toggle button', 'Beta', ifcs=['Action'], actions=['click'])",
            "combo = FakeWidget('/dd', 'combo box', 'Beta', children=[inner_tgl])",
            "r_combo = mod.click_validated_node(combo, combo.states, {'busName': ':1.55', 'path': '/dd', 'triggerPath': '/dd/tgl'})",
            "tab_bar = FakeWidget('/tabs', 'page tab list', ifcs=['Selection'])",
            "tab2 = FakeWidget('/tabs/2', 'page tab', 'Two', states=['showing', 'visible', 'sensitive', 'selectable'], parent=tab_bar, idx=0)",
            "tab_bar.children = [tab2]",
            "r_tab = mod.click_validated_node(tab2, tab2.states, {'busName': ':1.55', 'path': '/tabs/2'})",
            "entry_no_act = FakeWidget('/e', 'text', 'User', states=['showing', 'visible', 'sensitive', 'editable'], ifcs=['Action', 'EditableText', 'Text'], actions=['activate'])",
            "r_no_act = mod.click_validated_node(entry_no_act, entry_no_act.states, {'busName': ':1.55', 'path': '/e'})",
            "",
            "# 3. fill_numeric_value: out-of-range INVALID_VALUE & clamped VALUE_MISMATCH",
            "spin = FakeWidget('/sp', 'spin button', ifcs=['Value'], val=[10.0, 0.0, 100.0])",
            "r_range = mod.fill_numeric_value(spin, 'spin button', spin.ifcs, False, '150', '150', False)",
            "spin_clamp = FakeWidget('/sp2', 'slider', ifcs=['Value'], val=[10.0, 0.0, 100.0], clamp=50.0)",
            "r_clamp = mod.fill_numeric_value(spin_clamp, 'slider', spin_clamp.ifcs, False, '55', '55', False)",
            "",
            "# 4. fill_editable_text: pre-write SUBMIT_UNAVAILABLE leaves text untouched; Qt UTF-16 vs GTK UTF-8 append",
            "gtk_e = FakeWidget('/ge', 'text', text='keep-me', states=['showing', 'visible', 'sensitive', 'editable'], ifcs=['Component', 'EditableText', 'Text'], can_focus=False)",
            "r_sub_refused = mod.fill_editable_text(gtk_e, gtk_e.states, 'text', gtk_e.ifcs, False, 'overwrite', True, True)",
            "untouched_text = gtk_e.text",
            "r_gtk_app = mod.fill_editable_text(gtk_e, gtk_e.states, 'text', gtk_e.ifcs, False, '中文🚀', False, False)",
            "qt_e = FakeWidget('/qe', 'text', text='Hi:', states=['showing', 'visible', 'sensitive', 'editable'], ifcs=['Component', 'EditableText', 'Text'], can_focus=True)",
            "r_qt_app = mod.fill_editable_text(qt_e, qt_e.states, 'text', qt_e.ifcs, True, '中文🚀', False, True)",
            "",
            "print(json.dumps({",
            "    'c_dis': c_dis, 'c_stale': c_stale,",
            "    'combo_act': r_combo.get('action'), 'tab_via': r_tab.get('via'), 'no_act': r_no_act.get('code'),",
            "    'range_code': r_range.get('code'), 'clamp_code': r_clamp.get('code'),",
            "    'sub_code': r_sub_refused.get('code'), 'untouched': untouched_text,",
            "    'gtk_len': gtk_e.last_insert_len, 'qt_len': qt_e.last_insert_len, 'qt_ready': r_qt_app.get('readyForReturn'),",
            "}))",
          ].join("\n"),
        ],
        {
          cwd: join(fileURLToPath(import.meta.url), "..", ".."),
          encoding: "utf8",
        },
      );
      const pyOut = JSON.parse(pyActions.trim()) as Record<string, unknown>;
      assert.equal(pyOut.c_dis, "DISABLED");
      assert.equal(pyOut.c_stale, "STALE_REF");
      assert.equal(pyOut.combo_act, "click");
      assert.equal(pyOut.tab_via, "selection");
      assert.equal(pyOut.no_act, "NO_ACTION");
      assert.equal(pyOut.range_code, "INVALID_VALUE");
      assert.equal(pyOut.clamp_code, "VALUE_MISMATCH");
      assert.equal(pyOut.sub_code, "SUBMIT_UNAVAILABLE");
      assert.equal(pyOut.untouched, "keep-me");
      assert.equal(pyOut.gtk_len, Buffer.byteLength("中文🚀", "utf8")); // 10 UTF-8 bytes
      assert.equal(pyOut.qt_len, "中文🚀".length); // 4 UTF-16 code units
      assert.equal(pyOut.qt_ready, true);
    } finally {
      await cleanup();
    }
  });

  it("stops emitting trailing labels past maxNodes, guards non-finite maxNodes/timeoutMs, rejects signal death in spawnStdin, shares atspi-rules.json, and handles Python D-Bus errors & wait_query pooling", async () => {
    const repoRoot = join(fileURLToPath(import.meta.url), "..", "..");

    // 1. defaultDesktopExec.spawnStdin rejects when child process is terminated by a signal
    await assert.rejects(
      defaultDesktopExec.spawnStdin(
        process.execPath,
        ["-e", 'process.kill(process.pid, "SIGTERM")'],
        "",
      ),
      /terminated by signal SIGTERM/,
    );

    // 2. buildDesktopSnapshot caps interactive refs at maxNodes, bounds extreme label lists, and handles NaN
    const trailingLabels = Array.from({ length: 600 }, (_, i) =>
      mkRawNode({
        path: `/lbl/${i}`,
        role: "label",
        name: `Trailing Label ${i}`,
        text: `Trailing Label ${i}`,
      }),
    );
    const labelHeavyRoot = mkRawNode({
      path: "/root",
      role: "frame",
      name: "HeavyWindow",
      children: [
        mkRawNode({
          path: "/b1",
          role: "button",
          name: "Btn 1",
          interfaces: ["Accessible", "Action", "Component"],
          actions: ["click"],
        }),
        mkRawNode({
          path: "/b2",
          role: "button",
          name: "Btn 2",
          interfaces: ["Accessible", "Action", "Component"],
          actions: ["click"],
        }),
        mkRawNode({
          path: "/b3",
          role: "button",
          name: "Btn 3",
          interfaces: ["Accessible", "Action", "Component"],
          actions: ["click"],
        }),
        ...trailingLabels,
      ],
    });

    const capped2 = buildDesktopSnapshot([labelHeavyRoot], {
      interactiveOnly: false,
      maxNodes: 2,
    });
    assert.equal(capped2.refs.length, 2);
    assert.equal(capped2.truncated, true);
    // Extreme label list is bounded by line cap (500 lines), while small trailing labels remain visible
    assert.equal(capped2.text.split("\n").length, 500);
    assert.ok(!capped2.text.includes("Trailing Label 599"));

    const nanCap = buildDesktopSnapshot([labelHeavyRoot], {
      interactiveOnly: false,
      maxNodes: Number.NaN,
    });
    assert.equal(nanCap.refs.length, 3);
    assert.equal(nanCap.truncated, false);
    assert.ok(nanCap.text.includes("Trailing Label 599"));

    // Preserve Python canonical codepoint identityName verbatim (100 emoji = 200 UTF-16 units)
    const hundredEmoji = "😃".repeat(100);
    const identityRoot = mkRawNode({
      path: "/root",
      role: "frame",
      name: "IdentityWin",
      children: [
        mkRawNode({
          path: "/row/1",
          role: "list item",
          name: "",
          identityName: "Canonical   Row",
          states: ["selectable", "sensitive", "showing", "visible"],
          children: [
            mkRawNode({
              path: "/row/1/lbl",
              role: "label",
              name: "Fallback Label",
              text: "Fallback Label",
            }),
          ],
        }),
        mkRawNode({
          path: "/row/2",
          role: "list item",
          name: hundredEmoji,
          identityName: hundredEmoji,
          states: ["selectable", "sensitive", "showing", "visible"],
        }),
      ],
    });
    const identitySnap = buildDesktopSnapshot([identityRoot]);
    assert.equal(identitySnap.refs[0].name, "Canonical Row");
    assert.equal(identitySnap.refTargets.get("@u2")?.name, hundredEmoji);

    // 3. waitForWindow guards non-finite timeoutMs / timeMs (NaN falls back to default 15s, not instant timeout)
    const { core, cleanup } = makeTestDeskCore();
    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 80);
      await assert.rejects(
        core.desktop.waitForWindow("alpha", {
          appClass: "never-exists",
          timeMs: Number.NaN,
          timeoutMs: Number.NaN,
          signal: ac.signal,
        }),
        (e: unknown) => e instanceof DeskError && e.code === "CANCELLED",
      );
    } finally {
      await cleanup();
    }

    // 4. Shared atspi-rules.json consistency between TS and Python + serialize_subtree identityName
    const rules = JSON.parse(
      readFileSync(join(repoRoot, "src", "hyprland", "atspi-rules.json"), "utf8"),
    ) as {
      noiseActionPrefixes: string[];
      noiseActionsExact: string[];
      virtualizedItemRoles: string[];
      nameSynthesisRoles: string[];
    };
    assert.deepEqual([...VIRTUALIZED_ITEM_ROLES].sort(), [...rules.virtualizedItemRoles].sort());

    const noisyActions = [
      ...rules.noiseActionPrefixes.map((p) => `${p}foo`),
      ...rules.noiseActionsExact,
      "click",
    ];
    const noiseSnap = buildDesktopSnapshot([
      mkRawNode({
        path: "/root",
        role: "frame",
        name: "NoiseCheck",
        children: [
          mkRawNode({
            path: "/btn",
            role: "button",
            name: "CleanBtn",
            interfaces: ["Accessible", "Action", "Component"],
            actions: noisyActions,
          }),
        ],
      }),
    ]);
    assert.deepEqual(noiseSnap.refs[0].actions, ["click"]);

    // 5. Python unit tests: search_tree_match D-Bus error propagation, handle_wait_query single enumeration & sliceMs, shared rules
    const pyCheck = execFileSync(
      "python3",
      [
        "-c",
        [
          "import importlib.util, json, time",
          'spec = importlib.util.spec_from_file_location("atspi_helper", "src/hyprland/atspi-helper.py")',
          "mod = importlib.util.module_from_spec(spec)",
          "spec.loader.exec_module(mod)",
          "",
          "class FakeState:",
          "    def __init__(self, n): self.value_nick = n",
          "class FakeStateSet:",
          "    def __init__(self, sts): self._sts = [FakeState(s) for s in sts]",
          "    def get_states(self): return self._sts",
          "class FakeAppStruct:",
          "    def __init__(self, bus=':1.77'): self.bus_name = bus",
          "class FakeNode:",
          "    def __init__(self, path, role='label', name='', states=None, ifcs=None, children=None,",
          "                 err_states=False, none_states=False, err_name=False, err_role=False, err_text=False, err_ifcs=False, text=''):",
          "        self.app = FakeAppStruct(); self.path = path; self._role = role; self._name = name",
          "        self._states = list(states if states is not None else ['showing', 'visible', 'sensitive'])",
          "        self._ifcs = list(ifcs if ifcs is not None else ['Accessible'])",
          "        self._children = list(children or []); self._text = text",
          "        self.err_states = err_states; self.none_states = none_states",
          "        self.err_name = err_name; self.err_role = err_role; self.err_text = err_text; self.err_ifcs = err_ifcs",
          "    def get_state_set(self):",
          "        if self.err_states: raise RuntimeError('D-Bus state error')",
          "        if self.none_states: return None",
          "        return FakeStateSet(self._states)",
          "    def get_role_name(self):",
          "        if self.err_role: raise RuntimeError('D-Bus role error')",
          "        return self._role",
          "    def get_name(self):",
          "        if self.err_name: raise RuntimeError('D-Bus name error')",
          "        return self._name",
          "    def get_description(self): return ''",
          "    def get_interfaces(self):",
          "        if self.err_ifcs: raise RuntimeError('D-Bus ifcs error')",
          "        return self._ifcs",
          "    def get_child_count(self): return len(self._children)",
          "    def get_child_at_index(self, i): return self._children[i]",
          "",
          "def fake_char_count(a):",
          "    if a.err_text: raise RuntimeError('D-Bus text count error')",
          "    return len(a._text)",
          "def fake_get_text(a, s, e):",
          "    if a.err_text: raise RuntimeError('D-Bus text error')",
          "    return a._text[s:e]",
          "mod.Atspi.Text.get_character_count = fake_char_count",
          "mod.Atspi.Text.get_text = fake_get_text",
          "",
          "# A. search_tree_match D-Bus error AND non-exception failure returns MUST set complete=False",
          "r_err_states = FakeNode('/root', 'frame', 'W', children=[FakeNode('/c1', err_states=True)])",
          "h1, c1 = mod.search_tree_match([r_err_states], '', 'missing')",
          "r_none_states = FakeNode('/root', 'frame', 'W', children=[FakeNode('/c2', none_states=True)])",
          "h2, c2 = mod.search_tree_match([r_none_states], '', 'missing')",
          "r_err_name = FakeNode('/root', 'frame', 'W', children=[FakeNode('/c3', err_name=True)])",
          "h3, c3 = mod.search_tree_match([r_err_name], '', 'missing')",
          "r_err_role = FakeNode('/root', 'frame', 'W', children=[FakeNode('/c4', err_role=True)])",
          "h4, c4 = mod.search_tree_match([r_err_role], 'dialog', '')",
          "r_err_text = FakeNode('/root', 'frame', 'W', children=[FakeNode('/c5', ifcs=['Accessible', 'Text'], err_text=True)])",
          "h5, c5 = mod.search_tree_match([r_err_text], '', 'missing')",
          "r_err_ifcs = FakeNode('/root', 'frame', 'W', children=[FakeNode('/c6', err_ifcs=True)])",
          "h6, c6 = mod.search_tree_match([r_err_ifcs], '', 'missing')",
          "r_clean = FakeNode('/root', 'frame', 'W', children=[FakeNode('/c7', name='Other')])",
          "h7, c7 = mod.search_tree_match([r_clean], '', 'missing')",
          "r_defunct_root = FakeNode('/root', 'frame', 'W', states=['defunct'])",
          "h8, c8 = mod.search_tree_match([r_defunct_root], '', 'missing')",
          "r_neg_children = FakeNode('/root', 'frame', 'W')",
          "r_neg_children.get_child_count = lambda: -1",
          "h9, c9 = mod.search_tree_match([r_neg_children], '', 'missing')",
          "r_none_child = FakeNode('/root', 'frame', 'W', children=[None])",
          "h10, c10 = mod.search_tree_match([r_none_child], '', 'missing')",
          "# Sibling nodes sharing busName with missing path must not collide in visited and must set complete=False",
          "r_missing_path = FakeNode('/root', 'frame', 'W', children=[",
          "    FakeNode('', 'label', 'First'),",
          "    FakeNode('', 'label', 'TargetInSecond'),",
          "])",
          "h11, c11 = mod.search_tree_match([r_missing_path], '', 'missing')",
          "h12, c12 = mod.search_tree_match([r_missing_path], '', 'targetinsecond')",
          "",
          "# B. serialize_subtree emits identityName for ALL virtualized list items (including empty, emoji, and 159+' b' round-trip)",
          "emoji100 = '😃' * 100",
          "space_at_160 = ('a' * 159) + ' b'",
          "row_node = FakeNode('/root', 'frame', 'ListWin', children=[",
          "    FakeNode('/row/1', 'list item', '', children=[FakeNode('/row/1/lbl', 'label', 'Synth Label')]),",
          "    FakeNode('/row/2', 'list item', emoji100),",
          "    FakeNode('/row/3', 'list item', space_at_160),",
          "])",
          "ser_tree, _, _ = mod.serialize_subtree(row_node)",
          "ser_identity = ser_tree['children'][0].get('identityName')",
          "ser_emoji_identity = ser_tree['children'][1].get('identityName')",
          "ser_space160_identity = ser_tree['children'][2].get('identityName')",
          "val_live, val_code, _ = mod.validate_live_node(",
          "    {'primary': {'acc': row_node, 'busName': ':1.77'}, 'aux': []},",
          "    {'busName': ':1.77', 'path': '/row/3', 'expectedRole': 'list item', 'expectedName': ser_space160_identity, 'checkName': True},",
          ")",
          "",
          "# C. handle_wait_query calls enumerate_desktop_apps() only ONCE across multiple candidates & flags partial frame enumeration (including role read error) as incomplete",
          "class FakeDesktopApp:",
          "    def __init__(self, pid, frames, fail_idx=None):",
          "        self.pid = pid; self._frames = frames; self._fail_idx = fail_idx; self.app = FakeAppStruct(':1.88')",
          "    def get_name(self): return ''",
          "    def get_toolkit_name(self): return 'GTK'",
          "    def get_child_count(self): return len(self._frames)",
          "    def get_child_at_index(self, i):",
          "        if self._fail_idx is not None and i == self._fail_idx: raise RuntimeError('popup D-Bus error')",
          "        return self._frames[i]",
          "",
          "enum_calls = 0",
          "def fake_enum():",
          "    global enum_calls",
          "    enum_calls += 1",
          "    f1 = FakeNode('/f1', 'frame', 'Win 1', children=[FakeNode('/f1/l', 'label', 'Busy')])",
          "    f2 = FakeNode('/f2', 'frame', 'Win 2', children=[FakeNode('/f2/l', 'label', 'Idle')])",
          "    f4_main = FakeNode('/f4', 'frame', 'Win 4', children=[FakeNode('/f4/l', 'label', 'Idle')])",
          "    f4_popup = FakeNode('/f4p', 'popup menu', '', children=[FakeNode('/f4p/l', 'label', 'Ready')])",
          "    f5_main = FakeNode('/f5', 'frame', 'Win 5', children=[FakeNode('/f5/l', 'label', 'Idle')])",
          "    f5_popup_bad_role = FakeNode('/f5p', 'popup menu', '', err_role=True, children=[FakeNode('/f5p/l', 'label', 'Ready')])",
          "    return [",
          "        {'app': FakeDesktopApp(101, [f1]), 'pid': 101, 'busName': ':1.88', 'cgroup': ''},",
          "        {'app': FakeDesktopApp(102, [f2]), 'pid': 102, 'busName': ':1.89', 'cgroup': ''},",
          "        {'app': FakeDesktopApp(104, [f4_main, f4_popup], fail_idx=1), 'pid': 104, 'busName': ':1.90', 'cgroup': ''},",
          "        {'app': FakeDesktopApp(105, [f5_main, f5_popup_bad_role]), 'pid': 105, 'busName': ':1.91', 'cgroup': ''},",
          "    ]",
          "mod.enumerate_desktop_apps = fake_enum",
          "mod.get_a11y_is_enabled = lambda _bus: True",
          "",
          "res_multi = mod.handle_wait_query(None, {",
          "    'candidates': [",
          "        {'winId': 'w1', 'pid': 101, 'title': 'Win 1', 'size': [400, 300]},",
          "        {'winId': 'w2', 'pid': 102, 'title': 'Win 2', 'size': [400, 300]},",
          "        {'winId': 'w3', 'pid': 999, 'title': 'Missing', 'size': [400, 300]},",
          "        {'winId': 'w4', 'pid': 104, 'title': 'Win 4', 'size': [400, 300]},",
          "        {'winId': 'w5', 'pid': 105, 'title': 'Win 5', 'size': [400, 300]},",
          "    ],",
          "    'text': 'ready',",
          "})",
          "enum_after_multi = enum_calls",
          "",
          "print(json.dumps({",
          "    'rules_prefixes': list(mod.NOISE_ACTION_PREFIXES),",
          "    'rules_exact': sorted(mod.NOISE_ACTIONS_EXACT),",
          "    'rules_virt': sorted(mod.VIRTUALIZED_ITEM_ROLES),",
          "    'rules_synth': sorted(mod.NAME_SYNTHESIS_ROLES),",
          "    'err_states_complete': c1, 'none_states_complete': c2,",
          "    'err_name_complete': c3, 'err_role_complete': c4,",
          "    'err_text_complete': c5, 'err_ifcs_complete': c6,",
          "    'clean_complete': c7, 'defunct_root_complete': c8,",
          "    'neg_children_complete': c9, 'none_child_complete': c10,",
          "    'missing_path_complete': c11, 'missing_path_hit_second': h12 is not None,",
          "    'ser_identity': ser_identity,",
          "    'ser_emoji_len': len(ser_emoji_identity or ''),",
          "    'space160_valid': val_live is not None and val_code is None,",
          "    'enum_after_multi': enum_after_multi,",
          "    'multi_statuses': [r['status'] for r in res_multi['results']],",
          "}))",
        ].join("\n"),
      ],
      { cwd: repoRoot, encoding: "utf8" },
    );

    const parsed = JSON.parse(pyCheck.trim()) as {
      rules_prefixes: string[];
      rules_exact: string[];
      rules_virt: string[];
      rules_synth: string[];
      err_states_complete: boolean;
      none_states_complete: boolean;
      err_name_complete: boolean;
      err_role_complete: boolean;
      err_text_complete: boolean;
      err_ifcs_complete: boolean;
      clean_complete: boolean;
      defunct_root_complete: boolean;
      neg_children_complete: boolean;
      none_child_complete: boolean;
      missing_path_complete: boolean;
      missing_path_hit_second: boolean;
      ser_identity: string;
      ser_emoji_len: number;
      space160_valid: boolean;
      enum_after_multi: number;
      multi_statuses: string[];
    };

    assert.deepEqual(
      parsed.rules_prefixes,
      rules.noiseActionPrefixes.map((s) => s.toLowerCase()),
    );
    assert.deepEqual(
      parsed.rules_exact,
      rules.noiseActionsExact.map((s) => s.toLowerCase()).sort(),
    );
    assert.deepEqual(parsed.rules_virt, [...rules.virtualizedItemRoles].sort());
    assert.deepEqual(parsed.rules_synth, [...rules.nameSynthesisRoles].sort());

    assert.equal(parsed.err_states_complete, false);
    assert.equal(parsed.none_states_complete, false);
    assert.equal(parsed.err_name_complete, false);
    assert.equal(parsed.err_role_complete, false);
    assert.equal(parsed.err_text_complete, false);
    assert.equal(parsed.err_ifcs_complete, false);
    assert.equal(parsed.clean_complete, true);
    assert.equal(parsed.defunct_root_complete, false);
    assert.equal(parsed.neg_children_complete, false);
    assert.equal(parsed.none_child_complete, false);
    assert.equal(parsed.missing_path_complete, false);
    assert.equal(parsed.missing_path_hit_second, true);
    assert.equal(parsed.ser_identity, "Synth Label");
    assert.equal(parsed.ser_emoji_len, 100);
    assert.equal(parsed.space160_valid, true);

    assert.equal(parsed.enum_after_multi, 1);
    assert.deepEqual(parsed.multi_statuses, ["not_matched", "not_matched", "unavailable", "incomplete", "incomplete"]);
  });
});

describe("Live Hyprland special:agent Phase 2b AT-SPI GTK4 + Qt6 smoke test (opt-in via AGENT_DESK_LIVE=1)", () => {
  it(
    "performs zero-focus-theft AT-SPI snapshot, read, @uN click, Selection tab switch, Chinese/Emoji/SpinButton/Password fill, and secondary dialog containment across GTK4 and Qt6",
    {
      skip: !(
        process.env.HYPRLAND_INSTANCE_SIGNATURE && process.env.AGENT_DESK_LIVE === "1"
      ),
    },
    async () => {
      const liveSpace = `live2b-${process.pid}-${Date.now().toString(36)}`;
      const dir = mkdtempSync(join(tmpdir(), "agent-desk-live-2b-"));
      const gtkScript = join(dir, "smoke_2b_gtk4.py");
      const qtScript = join(dir, "smoke_2b_qt6.qml");
      const statePath = join(dir, "gtk_state.json");

      writeFileSync(
        gtkScript,
        [
          "import json, sys, gi",
          'gi.require_version("Gtk", "4.0")',
          "from gi.repository import Gtk, GLib",
          "state_path = sys.argv[1]",
          "dialogs = []",
          'state = {"entry": "", "submitted": False, "notes": "", "spin": 10.0, "switched": False, "clicks": 0, "tab": 0, "confirmed": False}',
          "def dump():",
          '    with open(state_path, "w", encoding="utf-8") as f:',
          "        json.dump(state, f, ensure_ascii=False)",
          "def on_activate(app):",
          '    win = Gtk.ApplicationWindow(application=app, title="Phase2bGtkMain")',
          "    win.set_default_size(520, 460)",
          "    box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)",
          "    win.set_child(box)",
          '    box.append(Gtk.Label(label="欢迎进入 Phase 2b 语义桌面测试"))',
          '    guard_btn = Gtk.Button(label="InitialFocusedBtn")',
          '    guard_btn.connect("clicked", lambda _b: (state.__setitem__("clicks", state["clicks"] + 100), dump()))',
          "    box.append(guard_btn)",
          "    entry = Gtk.Entry()",
          '    entry.update_property([Gtk.AccessibleProperty.LABEL], ["SearchQuery"])',
          '    entry.connect("changed", lambda e: (state.__setitem__("entry", e.get_text()), dump()))',
          '    entry.connect("activate", lambda e: (state.__setitem__("entry", e.get_text()), state.__setitem__("submitted", True), dump()))',
          "    box.append(entry)",
          "    pwd = Gtk.PasswordEntry()",
          '    pwd.update_property([Gtk.AccessibleProperty.LABEL], ["ApiSecret"])',
          '    pwd.set_text("init-secret")',
          "    box.append(pwd)",
          "    tv = Gtk.TextView()",
          '    tv.update_property([Gtk.AccessibleProperty.LABEL], ["NotesBox"])',
          "    buf = tv.get_buffer()",
          '    buf.connect("changed", lambda b: (state.__setitem__("notes", b.get_text(*b.get_bounds(), False)), dump()))',
          "    box.append(tv)",
          "    spin = Gtk.SpinButton.new_with_range(0, 100, 1)",
          "    spin.set_value(10)",
          '    spin.update_property([Gtk.AccessibleProperty.LABEL], ["RetrySpin"])',
          '    spin.connect("value-changed", lambda s: (state.__setitem__("spin", s.get_value()), dump()))',
          "    box.append(spin)",
          "    sw = Gtk.Switch()",
          '    sw.update_property([Gtk.AccessibleProperty.LABEL], ["TurboSwitch"])',
          '    sw.connect("notify::active", lambda s, _p: (state.__setitem__("switched", s.get_active()), dump()))',
          "    box.append(sw)",
          '    chk = Gtk.CheckButton(label="RawGtkCheck")',
          "    box.append(chk)",
          "    nb = Gtk.Notebook()",
          '    nb.append_page(Gtk.Label(label="第一页内容"), Gtk.Label(label="TabOne"))',
          '    nb.append_page(Gtk.Label(label="第二页内容"), Gtk.Label(label="TabTwo"))',
          '    nb.connect("switch-page", lambda _n, _p, idx: (state.__setitem__("tab", int(idx)), dump()))',
          "    box.append(nb)",
          '    btn = Gtk.Button(label="RunTask")',
          '    btn.connect("clicked", lambda _b: (state.__setitem__("clicks", state["clicks"] + 1), dump()))',
          "    box.append(btn)",
          '    dis = Gtk.Button(label="DisabledTask")',
          "    dis.set_sensitive(False)",
          "    box.append(dis)",
          '    dlg_btn = Gtk.Button(label="OpenConfirmDialog")',
          "    def open_dlg(_b):",
          '        d = Gtk.Window(title="Phase2bConfirmDialog", transient_for=win, modal=True)',
          "        d.set_default_size(320, 160)",
          "        dbox = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)",
          "        d.set_child(dbox)",
          '        dbox.append(Gtk.Label(label="确认提交后台更改吗？"))',
          '        ok = Gtk.Button(label="ConfirmNow")',
          '        ok.connect("clicked", lambda _o: (state.__setitem__("confirmed", True), dump(), d.close()))',
          "        dbox.append(ok)",
          "        dialogs.append(d)",
          "        d.present()",
          '    dlg_btn.connect("clicked", open_dlg)',
          "    box.append(dlg_btn)",
          "    dump()",
          "    win.present()",
          "    guard_btn.grab_focus()",
          "    GLib.timeout_add(30000, lambda: (app.quit(), False)[1])",
          'app = Gtk.Application(application_id="io.agentdesk.Phase2bLiveGtk")',
          'app.connect("activate", on_activate)',
          "app.run([])",
        ].join("\n"),
      );

      writeFileSync(
        qtScript,
        [
          "import QtQuick",
          "import QtQuick.Controls",
          "ApplicationWindow {",
          "    width: 420; height: 280; visible: true",
          '    title: "Phase2bQtMain"',
          "    Column {",
          "        spacing: 8; padding: 10",
          '        Label { id: statusLbl; text: "Qt待命"; Accessible.name: text }',
          '        TextField { id: nameField; Accessible.name: "QtNameInput"; onAccepted: statusLbl.text = "Qt已提交:" + text }',
          '        CheckBox { id: autoChk; text: "Qt自动保存" }',
          '        Button { text: "Qt执行"; onClicked: statusLbl.text = "Qt结果:" + nameField.text + ":" + autoChk.checked }',
          "    }",
          "}",
        ].join("\n"),
      );

      const core = new DeskCore({
        ...loadConfig(),
        workspaceCdpPort: 1,
        ephemeralCdpPort: 1,
        runtimeDir: dir,
        dataDir: dir,
        shotsDir: join(dir, "shots"),
      });

      const exec = core.desktop.getExec();
      const snapSeat = async () => {
        const active = JSON.parse((await exec.runFile("hyprctl", ["activewindow", "-j"])).stdout || "{}") as {
          stableId?: string;
        };
        const mons = JSON.parse((await exec.runFile("hyprctl", ["monitors", "-j"])).stdout || "[]") as Array<{
          specialWorkspace?: { name?: string };
        }>;
        return {
          activeStableId: active.stableId || "",
          specialVisible: mons.some((m) => m.specialWorkspace?.name === "special:agent"),
        };
      };

      try {
        const seatBefore = await snapSeat();
        const launchedStableIds = new Set<string>();
        const assertZeroFocusTheft = async (stage: string) => {
          const cur = await snapSeat();
          assert.ok(
            !launchedStableIds.has(cur.activeStableId),
            `background special:agent window stole active focus during ${stage}`,
          );
          if (!seatBefore.specialVisible) {
            assert.equal(cur.specialVisible, false, `special:agent became visible during ${stage}`);
          }
        };

        const gtkLaunch = (await core.invoke("desktop.launch", {
          space: liveSpace,
          cmd: "python3",
          args: [gtkScript, statePath],
          float: true,
          size: [520, 460],
        })) as { window: WindowInfo };
        const gtkWinId = gtkLaunch.window.winId;
        launchedStableIds.add(gtkLaunch.window.stableId);
        await assertZeroFocusTheft("gtk launch");

        // 1. Read visible Chinese text (passwords must not leak)
        const read1 = (await core.invoke("desktop.read", {
          space: liveSpace,
          winId: gtkWinId,
        })) as DesktopReadResult;
        assert.match(read1.text, /欢迎进入 Phase 2b 语义桌面测试/);
        assert.ok(!read1.text.includes("init-secret"));

        // 2. Snapshot & @uN refs
        const snap1 = (await core.invoke("desktop.snapshot", {
          space: liveSpace,
          winId: gtkWinId,
          interactiveOnly: true,
        })) as DesktopSnapshotResult;
        const refByName = (nm: string) => snap1.refs.find((r) => r.name === nm)!;
        assert.equal(refByName("ApiSecret").value, "***");
        assert.equal(refByName("DisabledTask").disabled, true);

        // 3. Zero-focus Chinese + Emoji fill, non-destructive append (clear=false), and GTK4 unfocused submit guard
        const fill1 = (await core.invoke("desktop.fill", {
          space: liveSpace,
          ref: refByName("SearchQuery").ref,
          text: "你好 Phase 2b 🚀",
        })) as DesktopFillResult;
        assert.equal(fill1.outcome, "delivered");

        const fillAppend = (await core.invoke("desktop.fill", {
          space: liveSpace,
          ref: refByName("SearchQuery").ref,
          text: " [已追加]",
          clear: false,
        })) as DesktopFillResult;
        assert.equal(fillAppend.outcome, "delivered");

        // Because InitialFocusedBtn holds GTK4 internal window focus and GTK4 does not expose
        // Component.grab_focus or focused state on unfocused Wayland surfaces, submit: true must
        // refuse BEFORE mutating the text with SUBMIT_UNAVAILABLE instead of half-writing or
        // firing Return onto InitialFocusedBtn!
        const gtkSubmitGuard = (await core.invoke("desktop.fill", {
          space: liveSpace,
          ref: refByName("SearchQuery").ref,
          text: " [若被拒绝绝不写入]",
          clear: false,
          submit: true,
        })) as DesktopFillResult;
        assert.equal(gtkSubmitGuard.outcome, "refused");
        assert.equal(gtkSubmitGuard.code, "SUBMIT_UNAVAILABLE");

        // Password fill & append with Emoji
        const pwdFill = (await core.invoke("desktop.fill", {
          space: liveSpace,
          ref: refByName("ApiSecret").ref,
          text: "密文🔑",
        })) as DesktopFillResult;
        assert.equal(pwdFill.outcome, "delivered");
        const pwdAppend = (await core.invoke("desktop.fill", {
          space: liveSpace,
          ref: refByName("ApiSecret").ref,
          text: "99",
          clear: false,
        })) as DesktopFillResult;
        assert.equal(pwdAppend.outcome, "delivered");

        // Multi-line TextView fill & SUBMIT_UNAVAILABLE guard
        const multiRefuse = (await core.invoke("desktop.fill", {
          space: liveSpace,
          ref: refByName("NotesBox").ref,
          text: "不应提交",
          submit: true,
        })) as DesktopFillResult;
        assert.equal(multiRefuse.outcome, "refused");
        assert.equal(multiRefuse.code, "SUBMIT_UNAVAILABLE");

        const notesFill = (await core.invoke("desktop.fill", {
          space: liveSpace,
          ref: refByName("NotesBox").ref,
          text: "第一行中文备注\n第二行备注",
        })) as DesktopFillResult;
        assert.equal(notesFill.outcome, "delivered");

        // SpinButton numeric Value path
        const spinFill = (await core.invoke("desktop.fill", {
          space: liveSpace,
          ref: refByName("RetrySpin").ref,
          text: "64",
        })) as DesktopFillResult;
        assert.equal(spinFill.outcome, "delivered");
        assert.equal(spinFill.via, "value");

        // 4. Clicks: DISABLED, NO_ACTION (Gtk.CheckButton), Switch toggle, Button click, Notebook Selection
        const disClick = (await core.invoke("desktop.click", {
          space: liveSpace,
          ref: refByName("DisabledTask").ref,
        })) as DesktopClickResult;
        assert.equal(disClick.outcome, "refused");
        assert.equal(disClick.code, "DISABLED");

        const chkClick = (await core.invoke("desktop.click", {
          space: liveSpace,
          ref: refByName("RawGtkCheck").ref,
        })) as DesktopClickResult;
        assert.equal(chkClick.outcome, "refused");
        assert.equal(chkClick.code, "NO_ACTION");

        assert.equal(
          ((await core.invoke("desktop.click", { space: liveSpace, ref: refByName("TurboSwitch").ref })) as DesktopClickResult)
            .outcome,
          "delivered",
        );
        assert.equal(
          ((await core.invoke("desktop.click", { space: liveSpace, ref: refByName("RunTask").ref })) as DesktopClickResult)
            .outcome,
          "delivered",
        );
        const tabClick = (await core.invoke("desktop.click", {
          space: liveSpace,
          ref: refByName("TabTwo").ref,
        })) as DesktopClickResult;
        assert.equal(tabClick.outcome, "delivered");
        assert.equal(tabClick.via, "selection");

        // 5. Secondary modal dialog containment via hl.on("window.open") (verified directly against Hyprland
        // without any DeskCore re-home eval!) + semantic desktop.wait
        let rehomeEvalCount = 0;
        const origRunFile = exec.runFile.bind(exec);
        core.desktop.setExec({
          ...exec,
          async runFile(file, args, opts) {
            if (file === "hyprctl" && args[0] === "eval" && (args[1] || "").includes('+agent-desk')) {
              rehomeEvalCount++;
            }
            return await origRunFile(file, args, opts);
          },
        });

        const openDlgRes = (await core.invoke("desktop.click", {
          space: liveSpace,
          ref: refByName("OpenConfirmDialog").ref,
        })) as DesktopClickResult;
        assert.equal(openDlgRes.outcome, "delivered");

        const waitedDlg = (await core.invoke("desktop.wait", {
          space: liveSpace,
          titleContains: "Phase2bConfirmDialog",
          text: "确认提交后台更改",
          timeoutMs: 5000,
        })) as { outcome: string; window?: WindowInfo };
        assert.equal(waitedDlg.outcome, "delivered");
        if (waitedDlg.window) launchedStableIds.add(waitedDlg.window.stableId);
        await assertZeroFocusTheft("secondary dialog open");
        assert.equal(waitedDlg.window?.workspace, "special:agent");
        assert.ok(
          waitedDlg.window?.tags.some((t) => t === "agent-desk" || t === "agent-desk*"),
          "secondary dialog must carry +agent-desk tag from compositor hl.on('window.open') hook",
        );
        assert.equal(
          rehomeEvalCount,
          0,
          "compositor hl.on('window.open') hook must pin secondary dialog directly with zero DeskCore re-homing",
        );

        const dlgSnap = (await core.invoke("desktop.snapshot", {
          space: liveSpace,
          winId: waitedDlg.window!.winId,
          interactiveOnly: true,
        })) as DesktopSnapshotResult;
        const confirmBtn = dlgSnap.refs.find((r) => r.name === "ConfirmNow")!;
        assert.ok(!snap1.refs.some((r) => r.ref === confirmBtn.ref), "daemon-wide @uN refs must never collide");

        await core.invoke("desktop.click", { space: liveSpace, ref: confirmBtn.ref });
        const dlgGone = (await core.invoke("desktop.wait", {
          space: liveSpace,
          winId: waitedDlg.window!.winId,
          gone: true,
          timeoutMs: 5000,
        })) as { outcome: string };
        assert.equal(dlgGone.outcome, "delivered");

        await sleep(120);
        const gtkState = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
        assert.equal(gtkState.entry, "你好 Phase 2b 🚀 [已追加]");
        assert.equal(gtkState.submitted, false);
        assert.equal(gtkState.notes, "第一行中文备注\n第二行备注");
        assert.equal(gtkState.spin, 64);
        assert.equal(gtkState.switched, true);
        assert.equal(gtkState.clicks, 1, "InitialFocusedBtn (+100) must never have received a stray Return");
        assert.equal(gtkState.tab, 1);
        assert.equal(gtkState.confirmed, true);

        // 6. Qt6 (qml6) end-to-end verification if qml6 is installed
        const hasQml6 = await exec
          .runFile("which", ["qml6"])
          .then(() => true)
          .catch(() => false);
        if (hasQml6) {
          const qtLaunch = (await core.invoke("desktop.launch", {
            space: liveSpace,
            cmd: "qml6",
            args: [qtScript],
            float: true,
            size: [420, 280],
          })) as { window: WindowInfo };
          const qtWinId = qtLaunch.window.winId;
          launchedStableIds.add(qtLaunch.window.stableId);
          const qtSnap = (await core.invoke("desktop.snapshot", {
            space: liveSpace,
            winId: qtWinId,
            interactiveOnly: true,
          })) as DesktopSnapshotResult;
          const qtInput = qtSnap.refs.find((r) => r.name === "QtNameInput")!;
          const qtChk = qtSnap.refs.find((r) => r.name === "Qt自动保存")!;
          const qtBtn = qtSnap.refs.find((r) => r.name === "Qt执行")!;

          await core.invoke("desktop.fill", {
            space: liveSpace,
            ref: qtInput.ref,
            text: "Qt6中文",
          });
          const qtAppend = (await core.invoke("desktop.fill", {
            space: liveSpace,
            ref: qtInput.ref,
            text: "🎯",
            clear: false,
            submit: true,
          })) as DesktopFillResult;
          assert.equal(qtAppend.outcome, "delivered");
          assert.equal(qtAppend.submitted, true);

          await core.invoke("desktop.click", { space: liveSpace, ref: qtChk.ref });
          await core.invoke("desktop.click", { space: liveSpace, ref: qtBtn.ref });

          const qtWait = (await core.invoke("desktop.wait", {
            space: liveSpace,
            winId: qtWinId,
            text: "Qt结果:Qt6中文🎯:true",
            timeoutMs: 4000,
          })) as { outcome: string };
          assert.equal(qtWait.outcome, "delivered");
        }

        await assertZeroFocusTheft("all Phase 2b AT-SPI actions");
      } finally {
        await core.invoke("space.close", { space: liveSpace }).catch(() => {});
        await core.shutdown();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
