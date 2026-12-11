import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { DesktopShotResult, WindowInfo } from "../shared/protocol.ts";
import { DeskError } from "../shared/errors.ts";
import { ensureDir, errorMessage, sanitizeFilename, sleep } from "../shared/util.ts";
import { defaultDesktopExec, type DesktopExec } from "./exec.ts";

const SHOT_MAX_AGE_MS = 24 * 3_600_000;
const REGION_RE = /^-?\d+,-?\d+\s+\d+x\d+$/;
const TOPLEVEL_RETRY_DELAYS_MS = [100, 250, 500];

interface HyprMonitorInfo {
  name?: string;
  focused?: boolean;
  dpmsStatus?: boolean;
}

export function pruneOldDesktopShots(shotsDir: string): void {
  const cutoff = Date.now() - SHOT_MAX_AGE_MS;
  try {
    for (const name of readdirSync(shotsDir)) {
      if (!/^\d{13}-[A-Za-z0-9._-]+\.png$/.test(name)) continue;
      const file = join(shotsDir, name);
      try {
        if (statSync(file).mtimeMs < cutoff) unlinkSync(file);
      } catch {}
    }
  } catch {}
}

async function getMonitorsAndAssertDpms(exec: DesktopExec): Promise<HyprMonitorInfo[]> {
  const res = await exec.runFile("hyprctl", ["monitors", "-j"], { timeoutMs: 2000 });
  const monitors = JSON.parse(res.stdout || "[]") as HyprMonitorInfo[];
  if (monitors.length > 0 && !monitors.some((m) => m.dpmsStatus !== false)) {
    throw new DeskError(
      "DISPLAY_OFF",
      "All Hyprland displays have DPMS off; Wayland screencopy cannot capture frames",
    );
  }
  return monitors;
}

export async function captureDesktopShot(
  shotsDir: string,
  opts: {
    win?: WindowInfo;
    output?: string;
    region?: string;
    scale?: number;
    outPath?: string;
    includeBase64?: boolean;
  },
  exec: DesktopExec = defaultDesktopExec,
): Promise<DesktopShotResult> {
  if (!(await exec.isHyprlandAvailable())) {
    throw new DeskError("HYPRLAND_UNAVAILABLE", "Hyprland is not running in this session");
  }

  if (opts.outPath && !isAbsolute(opts.outPath)) {
    throw new DeskError("INVALID_PARAMS", `'outPath' must be an absolute path (got '${opts.outPath}')`);
  }

  const targetCount =
    (opts.region ? 1 : 0) + (opts.output ? 1 : 0) + (opts.win && (opts.region || opts.output) ? 1 : 0);
  if (targetCount > 1) {
    throw new DeskError(
      "INVALID_PARAMS",
      "Specify only one capture target: window (winId), output, or region",
    );
  }

  if (opts.scale !== undefined) {
    if (!Number.isFinite(opts.scale) || opts.scale <= 0 || opts.scale > 4) {
      throw new DeskError("INVALID_PARAMS", "'scale' must be a number between 0 and 4");
    }
  }

  const monitors = await getMonitorsAndAssertDpms(exec);

  let target: "window" | "output" | "region";
  const grimArgs: string[] = [];
  if (opts.scale !== undefined) {
    grimArgs.push("-s", String(opts.scale));
  }

  let fileLabel: string;
  if (opts.region) {
    const region = opts.region.trim();
    if (!REGION_RE.test(region)) {
      throw new DeskError(
        "INVALID_PARAMS",
        `Invalid region '${opts.region}' (expected 'X,Y WxH', e.g. '0,0 800x600')`,
      );
    }
    target = "region";
    grimArgs.push("-g", region);
    fileLabel = "region";
  } else if (opts.output) {
    const rawOut = opts.output.trim();
    let resolvedOut = rawOut;
    if (rawOut === "focused") {
      resolvedOut =
        monitors.find((m) => m.focused && m.name)?.name ||
        monitors.find((m) => m.name)?.name ||
        "";
    }
    if (!resolvedOut || resolvedOut.startsWith("-")) {
      throw new DeskError("INVALID_PARAMS", `Invalid output name '${opts.output}'`);
    }
    target = "output";
    grimArgs.push("-o", resolvedOut);
    fileLabel = `out-${resolvedOut}`;
  } else {
    if (!opts.win) {
      throw new DeskError(
        "NO_ACTIVE_WINDOW",
        "No target window found. Launch an app or pass winId / output / region.",
      );
    }
    if (!opts.win.stableId || opts.win.stableId.startsWith("-")) {
      throw new DeskError("WINDOW_NOT_FOUND", `Window '${opts.win.winId}' has no valid stableId`);
    }
    target = "window";
    grimArgs.push("-T", opts.win.stableId);
    fileLabel = opts.win.winId;
  }

  ensureDir(shotsDir, 0o700);
  if (!opts.outPath) {
    pruneOldDesktopShots(shotsDir);
  } else {
    ensureDir(dirname(opts.outPath), 0o755);
  }

  const filePath =
    opts.outPath || join(shotsDir, `${Date.now()}-${sanitizeFilename(fileLabel)}.png`);

  // grim 1.5.0 dereferences NULL capture->output->name if ext_image_copy_capture_frame fails
  // before a newly mapped toplevel commits its first Wayland buffer. Run under `prlimit --core=0`
  // so transient pre-first-frame crashes never dump core, and retry briefly for window targets.
  const maxAttempts = target === "window" ? TOPLEVEL_RETRY_DELAYS_MS.length + 1 : 1;
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await exec.runFile("prlimit", ["--core=0", "--", "grim", ...grimArgs, filePath], {
        timeoutMs: 5000,
      });
      if (existsSync(filePath) && statSync(filePath).size > 0) {
        lastErr = undefined;
        break;
      }
      lastErr = new Error("grim produced an empty file");
    } catch (err) {
      lastErr = err;
    }
    if (attempt + 1 < maxAttempts) {
      await sleep(TOPLEVEL_RETRY_DELAYS_MS[attempt]);
    }
  }

  if (lastErr) {
    throw new DeskError(
      "SCREENSHOT_FAILED",
      `grim capture (${target}) failed: ${errorMessage(lastErr)}`,
    );
  }

  const out: DesktopShotResult = {
    outcome: "delivered",
    path: filePath,
    target,
    ...(opts.win ? { winId: opts.win.winId, title: opts.win.title } : {}),
  };

  if (opts.includeBase64) {
    out.base64 = readFileSync(filePath).toString("base64");
  }
  return out;
}
