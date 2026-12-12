import {
  existsSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { readdir, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DeskConfig } from "../shared/config.ts";
import type { ActionOutcome, WindowInfo } from "../shared/protocol.ts";
import { DeskError } from "../shared/errors.ts";
import {
  ensureDir,
  errorMessage,
  normalizeSpaceName,
  shellQuote,
  sleep,
  throwIfAborted,
} from "../shared/util.ts";
import { UNOWNED_SPACE } from "../daemon/spaces.ts";
import { HyprSocketError } from "./hypr-ipc.ts";
import { luaQuote, type DesktopExec } from "./exec.ts";

export const BROWSER_WINDOW_SPACE = "browser";

const __dirname = dirname(fileURLToPath(import.meta.url));
const LAUNCH_HELPER_PATH = join(__dirname, "launch-helper.ts");
const CGROUP_UNIT_RE = /\b(agent-desk-app-([0-9a-f]{2,120})-([a-z0-9]+)\.scope)\b/;
const STALE_LAUNCH_FILE_MS = 5 * 60_000;

interface LaunchStatusPayload {
  exitedAt?: number;
  exitCode?: number;
  signal?: string;
  error?: string;
  tail?: string;
}

export interface LaunchDesktopAppOptions {
  cmd: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  enableIme?: boolean;
  float?: boolean;
  size?: [number, number];
  waitWindow?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface LaunchDesktopAppContext {
  config: Pick<DeskConfig, "runtimeDir" | "hyprWorkspace">;
  exec: DesktopExec;
  syncWindows(opts?: { requireHyprland?: boolean }): Promise<void>;
  beginWindowWait?: () => {
    wait: (maxMs: number, signal?: AbortSignal) => Promise<boolean>;
    dispose: () => void;
  };
  registerSpaceUnit(space: string, unit: string): void;
  unregisterSpaceUnit(space: string, unit: string): void;
  findWindowByUnit(unit: string): WindowInfo | undefined;
  getWindowById(winId: string): WindowInfo | undefined;
  setActiveWindow(space: string, winId: string): void;
}

function safeUnlink(path: string | undefined): void {
  if (!path) return;
  try {
    unlinkSync(path);
  } catch {}
}

const LAUNCH_PRUNE_THROTTLE_MS = 5 * 60_000;
const lastLaunchPruneByDir = new Map<string, number>();
const activeLaunchPruneDirs = new Set<string>();

export function pruneStaleLaunchFiles(launchDir: string): void {
  const now = Date.now();
  const last = lastLaunchPruneByDir.get(launchDir) ?? 0;
  if (now - last < LAUNCH_PRUNE_THROTTLE_MS || activeLaunchPruneDirs.has(launchDir)) return;
  lastLaunchPruneByDir.set(launchDir, now);
  activeLaunchPruneDirs.add(launchDir);
  const cutoff = now - STALE_LAUNCH_FILE_MS;

  void (async () => {
    try {
      const names = await readdir(launchDir);
      for (const name of names) {
        const file = join(launchDir, name);
        try {
          const st = await stat(file);
          if (st.mtimeMs < cutoff) await unlink(file);
        } catch {}
      }
    } catch {
      lastLaunchPruneByDir.delete(launchDir);
    } finally {
      activeLaunchPruneDirs.delete(launchDir);
    }
  })();
}

export function encodeSpaceHex(space: string): string {
  return Buffer.from(space, "utf8").toString("hex");
}

export function parseUnitFromCgroup(cgroupText: string | null): { unit: string; space: string } | null {
  if (!cgroupText) return null;
  const m = CGROUP_UNIT_RE.exec(cgroupText);
  if (!m) return null;
  const unit = m[1];
  const hex = m[2];
  if (hex.length % 2 !== 0) return null;
  try {
    const decoded = Buffer.from(hex, "hex").toString("utf8");
    const norm = normalizeSpaceName(decoded);
    if (!decoded || norm !== decoded || norm === UNOWNED_SPACE || norm === BROWSER_WINDOW_SPACE) {
      return null;
    }
    return { unit, space: norm };
  } catch {
    return null;
  }
}

export async function listActiveAgentScopes(
  exec: DesktopExec,
): Promise<{ ok: boolean; scopes: Array<{ unit: string; space: string }> }> {
  const scopes: Array<{ unit: string; space: string }> = [];
  try {
    const res = await exec.runFile(
      "systemctl",
      [
        "--user",
        "list-units",
        "--type=scope",
        "--state=active",
        "--no-legend",
        "--plain",
        "agent-desk-app-*.scope",
      ],
      { timeoutMs: 2500 },
    );
    for (const line of res.stdout.split(/\r?\n/)) {
      const parsed = parseUnitFromCgroup(line);
      if (parsed) scopes.push(parsed);
    }
    return { ok: true, scopes };
  } catch {
    return { ok: false, scopes };
  }
}

export async function getScopeActiveState(
  exec: DesktopExec,
  unit: string,
): Promise<"active" | "inactive" | "unknown"> {
  try {
    const res = await exec.runFile(
      "systemctl",
      ["--user", "show", "-p", "ActiveState", "--value", unit],
      { timeoutMs: 2000 },
    );
    const state = res.stdout.trim();
    if (!state) return "unknown";
    return state === "active" || state === "activating" ? "active" : "inactive";
  } catch {
    return "unknown";
  }
}

export async function stopScopeUnit(exec: DesktopExec, unit: string): Promise<boolean> {
  try {
    await exec.runFile("systemctl", ["--user", "stop", unit], { timeoutMs: 3000 });
    return true;
  } catch {
    return false;
  }
}

export async function stopScopeUnits(exec: DesktopExec, units: string[]): Promise<Set<string>> {
  const failedUnits = new Set<string>();
  if (units.length === 0) return failedUnits;
  try {
    await exec.runFile("systemctl", ["--user", "stop", ...units], { timeoutMs: 4000 });
  } catch {
    for (const unit of units) {
      if (!(await stopScopeUnit(exec, unit))) {
        failedUnits.add(unit);
      }
    }
  }
  return failedUnits;
}

export async function launchDesktopApp(
  space: string,
  opts: LaunchDesktopAppOptions,
  ctx: LaunchDesktopAppContext,
): Promise<{ outcome: ActionOutcome; space: string; unit: string; window?: WindowInfo }> {
  const cmd = opts.cmd.trim();
  if (!cmd) throw new DeskError("INVALID_PARAMS", "Missing 'cmd'");
  if (opts.size) {
    const [w, h] = opts.size;
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
      throw new DeskError("INVALID_PARAMS", "'size' must be positive [width, height]");
    }
  }
  throwIfAborted(opts.signal);

  // Ensure initial sync runs before launching so newly mapped windows can be distinguished cleanly.
  await ctx.syncWindows({ requireHyprland: true });

  const launchDir = join(ctx.config.runtimeDir, "launch");
  ensureDir(launchDir, 0o700);
  pruneStaleLaunchFiles(launchDir);

  const launchId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const unitBase = `agent-desk-app-${encodeSpaceHex(space)}-${launchId}`;
  const unit = `${unitBase}.scope`;
  const waitWindow = opts.waitWindow !== false;
  const specPath = join(launchDir, `${launchId}.spec.json`);
  const statusPath = waitWindow ? join(launchDir, `${launchId}.status.json`) : undefined;
  const waitingPath = waitWindow ? join(launchDir, `${launchId}.waiting`) : undefined;

  const defaultEnv: Record<string, string> = {
    GTK_A11Y: "atspi",
    QT_LINUX_ACCESSIBILITY_ALWAYS_ON: "1",
    ...(opts.enableIme
      ? {}
      : {
          GTK_IM_MODULE: "simple",
          QT_IM_MODULE: "none",
          XMODIFIERS: "@im=none",
        }),
  };

  const env: Record<string, string> = { ...defaultEnv };
  if (opts.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (typeof v === "string") env[k] = v;
    }
  }

  writeFileSync(
    specPath,
    JSON.stringify({
      cmd,
      args: opts.args ?? [],
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      env,
    }),
    { mode: 0o600 },
  );
  if (waitingPath) {
    writeFileSync(waitingPath, "", { mode: 0o600 });
  }

  const helperArgs = [
    shellQuote(process.execPath),
    shellQuote(LAUNCH_HELPER_PATH),
    shellQuote(specPath),
    ...(statusPath && waitingPath ? [shellQuote(statusPath), shellQuote(waitingPath)] : []),
  ];

  const shellCmd = [
    "systemd-run",
    "--user",
    "--scope",
    "--quiet",
    "--collect",
    `--unit=${unitBase}`,
    "--",
    ...helperArgs,
  ].join(" ");

  const ruleParts = [
    `workspace = ${luaQuote(`${ctx.config.hyprWorkspace} silent`)}`,
    "no_initial_focus = true",
    `tag = "+agent-desk"`,
  ];
  if (opts.float) ruleParts.push("float = true");
  if (opts.size) {
    ruleParts.push(`size = { ${Math.round(opts.size[0])}, ${Math.round(opts.size[1])} }`);
  }

  const lua = `hl.exec_cmd(${luaQuote(shellCmd)}, { ${ruleParts.join(", ")} })`;
  ctx.registerSpaceUnit(space, unit);

  try {
    const res = await ctx.exec.runFile("hyprctl", ["eval", lua], { timeoutMs: 3000 });
    if (res.stdout.trim() !== "ok") {
      throw new DeskError("HYPRCTL_ERROR", `hyprctl eval hl.exec_cmd failed: ${res.stdout.trim()}`);
    }
  } catch (err) {
    if (err instanceof HyprSocketError && err.dispatched) {
      // Hyprland may have executed hl.exec_cmd before the socket closed/timed out: never drop
      // scope tracking unless we confirm the unit stopped, and warn caller not to blindly retry.
      const stopped = await stopScopeUnit(ctx.exec, unit);
      if (stopped) {
        ctx.unregisterSpaceUnit(space, unit);
        safeUnlink(waitingPath);
        safeUnlink(statusPath);
        safeUnlink(specPath);
      }
      throw new DeskError(
        "LAUNCH_UNKNOWN",
        `'${cmd}' launch dispatch outcome unknown (${err.message}); check desktop.windows before retrying`,
      );
    }
    ctx.unregisterSpaceUnit(space, unit);
    safeUnlink(waitingPath);
    safeUnlink(statusPath);
    safeUnlink(specPath);
    if (err instanceof DeskError) throw err;
    throw new DeskError("LAUNCH_FAILED", `Failed to dispatch launch: ${errorMessage(err)}`);
  }

  if (!waitWindow) {
    return { outcome: "delivered", space, unit };
  }

  const rawTimeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs)
      ? opts.timeoutMs
      : 15_000;
  const timeoutMs = Math.max(200, Math.min(rawTimeoutMs, 60_000));
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let shouldStopUnitOnExit = true;
  let cachedExitZeroStatus: LaunchStatusPayload | undefined;

  const waiter = ctx.beginWindowWait?.();
  try {
    while (Date.now() < deadline) {
      throwIfAborted(opts.signal);
      await ctx.syncWindows();
      const matched = ctx.findWindowByUnit(unit);
      if (matched) {
        shouldStopUnitOnExit = false;
        ctx.setActiveWindow(space, matched.winId);
        // Remove sentinel first so launch-helper never writes a status file when the app exits later.
        safeUnlink(waitingPath);
        safeUnlink(statusPath);
        // Brief settle so the client commits its initial Wayland buffer before follow-up grim -T.
        await sleep(80);
        await ctx.syncWindows();
        const refreshed = ctx.getWindowById(matched.winId) ?? matched;
        return {
          outcome: "delivered",
          space,
          unit,
          window: refreshed,
        };
      }

      if (statusPath && existsSync(statusPath)) {
        let status: LaunchStatusPayload = {};
        try {
          status = JSON.parse(readFileSync(statusPath, "utf8")) as LaunchStatusPayload;
        } catch {}
        safeUnlink(statusPath);

        const code = status.exitCode ?? 1;
        if (code !== 0) {
          shouldStopUnitOnExit = true;
          const tailSuffix = status.tail ? ` Output: ${status.tail.slice(0, 600)}` : "";
          throw new DeskError(
            "LAUNCH_FAILED",
            `'${cmd}' exited with code ${code}${status.error ? ` (${status.error})` : ""} before opening a window.${tailSuffix}`,
            status,
          );
        }
        // Parent exited 0: a double-forking launcher may still have a live child in the scope
        // about to map its window. Keep waiting while the scope stays active.
        cachedExitZeroStatus = status;
      }

      if (cachedExitZeroStatus) {
        const state = await getScopeActiveState(ctx.exec, unit);
        if (state === "inactive") {
          // Re-sync one final time in case the window mapped just before checking scope state.
          await ctx.syncWindows();
          const lateMatch = ctx.findWindowByUnit(unit);
          if (lateMatch) {
            shouldStopUnitOnExit = false;
            ctx.setActiveWindow(space, lateMatch.winId);
            return {
              outcome: "delivered",
              space,
              unit,
              window: lateMatch,
            };
          }
          shouldStopUnitOnExit = false;
          ctx.unregisterSpaceUnit(space, unit);
          const tailSuffix = cachedExitZeroStatus.tail
            ? ` Output: ${cachedExitZeroStatus.tail.slice(0, 600)}`
            : "";
          throw new DeskError(
            "LAUNCH_HANDED_OFF",
            `'${cmd}' exited 0 without opening a window in its scope (likely handed off to an existing running instance).${tailSuffix}`,
            cachedExitZeroStatus,
          );
        }
      }

      const rem = deadline - Date.now();
      if (rem <= 0) break;
      const step = Math.min(120, rem);
      if (waiter) {
        await waiter.wait(step, opts.signal);
      } else {
        await sleep(step);
      }
    }

    throw new DeskError("LAUNCH_NO_WINDOW", `'${cmd}' did not open a window within ${timeoutMs}ms`);
  } finally {
    waiter?.dispose();
    safeUnlink(waitingPath);
    safeUnlink(statusPath);
    safeUnlink(specPath);
    if (shouldStopUnitOnExit) {
      if (await stopScopeUnit(ctx.exec, unit)) {
        ctx.unregisterSpaceUnit(space, unit);
      }
    }
  }
}
