import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  DesktopBounds,
  DesktopClickResult,
  DesktopFillResult,
  DesktopReadResult,
  DesktopSnapshotRef,
  DesktopSnapshotResult,
  WindowInfo,
} from "../shared/protocol.ts";
import { DeskError } from "../shared/errors.ts";
import { errorMessage, throwIfAborted } from "../shared/util.ts";
import { defaultDesktopExec, type DesktopExec } from "./exec.ts";
import { pressWindowKey } from "./input.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ATSPI_HELPER_PATH = join(__dirname, "atspi-helper.py");

interface AtspiRulesConfig {
  noiseActionPrefixes: string[];
  noiseActionsExact: string[];
  virtualizedItemRoles: string[];
  nameSynthesisRoles: string[];
}

const ATSPI_RULES = JSON.parse(
  readFileSync(join(__dirname, "atspi-rules.json"), "utf8"),
) as AtspiRulesConfig;

const NOISE_ACTION_PREFIXES = ATSPI_RULES.noiseActionPrefixes.map((s) => s.toLowerCase());
const NOISE_ACTIONS_EXACT = new Set(ATSPI_RULES.noiseActionsExact.map((s) => s.toLowerCase()));

export const MAX_DESKTOP_FILL_CHARS = 16_384;

export interface RawAtspiValue {
  current: number;
  min: number;
  max: number;
}

export interface RawAtspiNode {
  busName: string;
  path: string;
  role: string;
  name: string;
  identityName?: string;
  description: string;
  states: string[];
  interfaces: string[];
  actions: string[];
  text?: string;
  value?: RawAtspiValue;
  bounds?: DesktopBounds;
  children: RawAtspiNode[];
}

export interface AtspiTargetWindowSpec {
  winId: string;
  space: string;
  pid: number;
  unit?: string;
  origin: string;
  class: string;
  initialClass: string;
  title: string;
  size: [number, number];
  focused: boolean;
  floating: boolean;
}

export type AtspiHelperRequest =
  | {
      op: "tree";
      target: AtspiTargetWindowSpec;
      siblings: AtspiTargetWindowSpec[];
      otherManagedPids: number[];
      maxDepth?: number;
      maxRawNodes?: number;
      maxTextChars?: number;
    }
  | {
      op: "click";
      target: AtspiTargetWindowSpec;
      siblings: AtspiTargetWindowSpec[];
      otherManagedPids: number[];
      node: {
        busName: string;
        path: string;
        triggerPath?: string;
        expectedRole: string;
        expectedName: string;
        checkName: boolean;
      };
      action?: string;
    }
  | {
      op: "fill";
      target: AtspiTargetWindowSpec;
      siblings: AtspiTargetWindowSpec[];
      otherManagedPids: number[];
      node: {
        busName: string;
        path: string;
        expectedRole: string;
        expectedName: string;
        checkName: boolean;
      };
      text: string;
      clear: boolean;
      submit: boolean;
    }
  | {
      op: "wait_query";
      candidates: AtspiTargetWindowSpec[];
      siblingsByWinId: Record<string, AtspiTargetWindowSpec[]>;
      otherManagedPids: number[];
      role?: string;
      text?: string;
    };

export interface AtspiTreeResponse {
  ok: true;
  busName: string;
  toolkit?: string;
  appPid: number;
  truncated: boolean;
  root: RawAtspiNode | null;
  auxRoots?: RawAtspiNode[];
}

export interface AtspiErrorResponse {
  ok: false;
  code: string;
  message: string;
}

export interface AtspiClickHelperResponse {
  ok: true;
  outcome: "delivered" | "refused";
  via?: "action" | "selection";
  action?: string;
  code?: string;
  detail?: string;
}

export interface AtspiFillHelperResponse {
  ok: true;
  outcome: "delivered" | "refused";
  via?: "editable_text" | "value";
  actualValue?: string;
  readyForReturn?: boolean;
  submitted?: boolean;
  code?: string;
  detail?: string;
}

export interface AtspiWaitQueryItem {
  winId: string;
  status: "matched" | "not_matched" | "incomplete" | "unavailable" | "error";
  matched?: { role: string; name: string };
  detail?: string;
}

export interface AtspiWaitQueryResponse {
  ok: true;
  results: AtspiWaitQueryItem[];
}

export type AtspiRunner = (
  req: AtspiHelperRequest,
  opts?: { timeoutMs?: number; signal?: AbortSignal; mutating?: boolean },
) => Promise<Record<string, unknown>>;

export interface AtspiRefTarget {
  nodeKey: string;
  busName: string;
  path: string;
  triggerPath?: string;
  role: string;
  name: string;
  checkName: boolean;
}

export interface AtspiRefEntry extends AtspiRefTarget {
  ref: string;
  winId: string;
  stableId: string;
}

const ATSPI_MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const ATSPI_IDLE_TTL_MS = 5 * 60_000;
const ATSPI_DEFAULT_MAX_REQUESTS = 200;

function unrefChildStreams(child: ChildProcessWithoutNullStreams, unref: boolean): void {
  const fn = unref ? "unref" : "ref";
  if (unref) child.unref();
  else child.ref();
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    const handle = (stream as unknown as { _handle?: { ref?: () => void; unref?: () => void } })
      ?._handle;
    handle?.[fn]?.();
  }
}

export async function runOneShotAtspi(
  req: AtspiHelperRequest,
  opts: { timeoutMs?: number; signal?: AbortSignal; mutating?: boolean; helperScriptPath?: string } = {},
): Promise<Record<string, unknown>> {
  throwIfAborted(opts.signal, "Desktop AT-SPI operation cancelled before completion");
  const timeoutMs = opts.timeoutMs ?? (opts.mutating ? 6000 : 8000);
  const mutating = Boolean(opts.mutating);
  const scriptPath = opts.helperScriptPath ?? ATSPI_HELPER_PATH;

  return await new Promise<Record<string, unknown>>((resolve, reject) => {
    const child = spawn("python3", [scriptPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const cleanupAbort = () => {
      if (!mutating && opts.signal) {
        opts.signal.removeEventListener("abort", onAbort);
      }
    };

    const onAbort = () => {
      if (settled || mutating) return;
      settled = true;
      clearTimeout(timer);
      cleanupAbort();
      child.kill("SIGKILL");
      reject(new DeskError("CANCELLED", "Desktop AT-SPI query cancelled"));
    };

    if (!mutating && opts.signal) {
      if (opts.signal.aborted) {
        child.kill("SIGKILL");
        reject(new DeskError("CANCELLED", "Desktop AT-SPI query cancelled"));
        return;
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanupAbort();
        child.kill("SIGKILL");
        if (mutating) {
          reject(
            new DeskError(
              "ATSPI_TIMEOUT",
              `AT-SPI ${req.op} timed out after ${timeoutMs}ms; outcome unknown — run desktop.snapshot to check state before retrying`,
            ),
          );
        } else {
          reject(new DeskError("ATSPI_TIMEOUT", `AT-SPI ${req.op} timed out after ${timeoutMs}ms`));
        }
      }
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < ATSPI_MAX_STDOUT_BYTES) stdout += chunk;
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 8192) stderr += chunk;
    });

    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        cleanupAbort();
        reject(new DeskError("ATSPI_ERROR", `Failed to run AT-SPI helper: ${errorMessage(err)}`));
      }
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupAbort();
      const trimmed = stdout.trim();
      if (!trimmed) {
        reject(
          new DeskError(
            "ATSPI_ERROR",
            stderr.trim() || `AT-SPI helper exited with code ${code ?? 1} without output`,
          ),
        );
        return;
      }
      try {
        resolve(JSON.parse(trimmed) as Record<string, unknown>);
      } catch (err) {
        reject(
          new DeskError(
            "ATSPI_ERROR",
            `Invalid JSON from AT-SPI helper: ${errorMessage(err)}${stderr ? ` (${stderr.trim()})` : ""}`,
          ),
        );
      }
    });

    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(req), "utf8");
  });
}

interface WarmAtspiSlot {
  child: ChildProcessWithoutNullStreams;
  busy: boolean;
  mutatingInFlight: boolean;
  dead: boolean;
  requestCount: number;
  stdoutBuf: string;
  stderrTail: string;
  idleTimer: ReturnType<typeof setTimeout> | null;
  onLine: ((line: string) => void) | null;
  onFatal: ((err: Error) => void) | null;
}

/**
 * Keeps at most one idle warm `atspi-helper.py --server` child process to eliminate ~65-78ms
 * Python/GI/Atspi startup on sequential requests.
 *
 * Concurrency invariant: NEVER queues behind a busy worker (avoids creating a second queue
 * outside SpaceQueue pause/cancel/authorization checks). Concurrent calls while busy fall back
 * cleanly to `runOneShotAtspi`. Any timeout or non-mutating abort kills ONLY its own worker.
 */
export class ReusableAtspiHelper {
  private readonly helperScriptPath: string;
  private readonly extraArgs: string[];
  private readonly maxRequests: number;
  private readonly idleTtlMs: number;
  private slot: WarmAtspiSlot | null = null;

  constructor(opts: { maxRequests?: number; idleTtlMs?: number; helperScriptPath?: string } = {}) {
    this.helperScriptPath = opts.helperScriptPath ?? ATSPI_HELPER_PATH;
    this.maxRequests =
      typeof opts.maxRequests === "number" && opts.maxRequests > 0
        ? Math.floor(opts.maxRequests)
        : ATSPI_DEFAULT_MAX_REQUESTS;
    // Give Python a slightly higher hard cap so TS always retires the slot deterministically
    // after response N without racing the child's self-exit on request N+1.
    this.extraArgs = ["--server", "--max-requests", String(this.maxRequests + 1)];
    this.idleTtlMs = opts.idleTtlMs ?? ATSPI_IDLE_TTL_MS;
  }

  private destroySlot(
    slot: WarmAtspiSlot,
    killSignal: NodeJS.Signals | null = "SIGKILL",
    abortReason?: string,
  ): void {
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
    const pendingFatal = slot.onFatal;
    const wasMutating = slot.mutatingInFlight;
    slot.dead = true;
    slot.busy = false;
    slot.mutatingInFlight = false;
    slot.onLine = null;
    slot.onFatal = null;
    if (this.slot === slot) {
      this.slot = null;
    }
    if (killSignal && slot.child.exitCode === null && !slot.child.killed) {
      try {
        slot.child.kill(killSignal);
      } catch {}
    }
    if (pendingFatal && abortReason) {
      const msg = wasMutating
        ? `${abortReason}; outcome unknown — run desktop.snapshot to check state before retrying`
        : abortReason;
      pendingFatal(new DeskError("ATSPI_ERROR", msg));
    }
  }

  private scheduleIdleReap(slot: WarmAtspiSlot): void {
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    if (slot.dead || slot.busy) return;
    unrefChildStreams(slot.child, true);
    slot.idleTimer = setTimeout(() => {
      if (this.slot === slot && !slot.busy) {
        this.destroySlot(slot, "SIGTERM");
      }
    }, this.idleTtlMs);
    slot.idleTimer.unref();
  }

  private spawnSlot(): WarmAtspiSlot {
    const child = spawn("python3", [this.helperScriptPath, ...this.extraArgs], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    const slot: WarmAtspiSlot = {
      child,
      busy: false,
      mutatingInFlight: false,
      dead: false,
      requestCount: 0,
      stdoutBuf: "",
      stderrTail: "",
      idleTimer: null,
      onLine: null,
      onFatal: null,
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (slot.dead) return;
      if (slot.stdoutBuf.length + chunk.length > ATSPI_MAX_STDOUT_BYTES) {
        const fatal = slot.onFatal;
        this.destroySlot(slot, "SIGKILL");
        fatal?.(new DeskError("ATSPI_ERROR", "AT-SPI helper output exceeded 8 MiB limit"));
        return;
      }
      slot.stdoutBuf += chunk;
      const nl = slot.stdoutBuf.indexOf("\n");
      if (nl >= 0) {
        const line = slot.stdoutBuf.slice(0, nl);
        slot.stdoutBuf = slot.stdoutBuf.slice(nl + 1);
        const cb = slot.onLine;
        slot.onLine = null;
        cb?.(line);
      }
    });

    // Always drain stderr so the helper can never wedge on a full OS pipe buffer.
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (slot.stderrTail.length < 8192) {
        slot.stderrTail += chunk;
      } else {
        slot.stderrTail = (slot.stderrTail + chunk).slice(-8192);
      }
    });

    child.stdin.on("error", () => {});

    const handleExit = (err?: Error, code?: number | null) => {
      if (slot.dead) return;
      const fatal = slot.onFatal;
      const tail = slot.stderrTail.trim();
      const partialOut = slot.stdoutBuf.trim();
      const onLine = slot.onLine;
      this.destroySlot(slot, null);
      // If helper wrote a complete JSON error envelope without trailing newline before exiting,
      // deliver it to onLine so structured startup errors (e.g. D-Bus unavailable) are preserved.
      if (partialOut && onLine) {
        onLine(partialOut);
        return;
      }
      if (fatal) {
        const msg = err
          ? `Failed to run AT-SPI helper: ${errorMessage(err)}`
          : tail || `AT-SPI helper exited with code ${code ?? 1} before responding`;
        fatal(new DeskError("ATSPI_ERROR", msg));
      }
    };

    child.on("error", (err) => handleExit(err));
    child.on("close", (code) => handleExit(undefined, code));

    this.slot = slot;
    return slot;
  }

  async run(
    req: AtspiHelperRequest,
    opts: { timeoutMs?: number; signal?: AbortSignal; mutating?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    throwIfAborted(opts.signal, "Desktop AT-SPI operation cancelled before completion");

    // If the single warm slot is currently busy, run concurrently in a dedicated one-shot helper
    // instead of queuing (preserves pause/abort/Space isolation with zero cross-Space blocking).
    if (this.slot && this.slot.busy) {
      return await runOneShotAtspi(req, { ...opts, helperScriptPath: this.helperScriptPath });
    }

    // Discard any already-exited idle warm child before deciding whether to reuse.
    if (
      this.slot &&
      (this.slot.dead || this.slot.child.exitCode !== null || this.slot.child.killed || this.slot.child.stdin.destroyed)
    ) {
      this.destroySlot(this.slot, null);
    }

    const slot = this.slot ?? this.spawnSlot();
    slot.busy = true;
    slot.mutatingInFlight = Boolean(opts.mutating);
    slot.stderrTail = "";
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
    unrefChildStreams(slot.child, false);

    const timeoutMs = opts.timeoutMs ?? (opts.mutating ? 6000 : 8000);
    const mutating = Boolean(opts.mutating);

    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      let settled = false;

      const cleanupAbort = () => {
        if (!mutating && opts.signal) {
          opts.signal.removeEventListener("abort", onAbort);
        }
      };

      const finishSuccess = (parsed: Record<string, unknown>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupAbort();
        slot.onLine = null;
        slot.onFatal = null;
        slot.busy = false;
        slot.mutatingInFlight = false;
        slot.requestCount += 1;
        if (slot.requestCount >= this.maxRequests) {
          this.destroySlot(slot, "SIGTERM");
        } else if (!slot.dead) {
          this.scheduleIdleReap(slot);
        }
        resolve(parsed);
      };

      const finishError = (err: Error, killSlot: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupAbort();
        slot.onLine = null;
        slot.onFatal = null;
        slot.busy = false;
        slot.mutatingInFlight = false;
        if (killSlot) {
          this.destroySlot(slot, "SIGKILL");
        } else if (!slot.dead) {
          this.scheduleIdleReap(slot);
        }
        reject(err);
      };

      const onAbort = () => {
        if (settled || mutating) return;
        finishError(new DeskError("CANCELLED", "Desktop AT-SPI query cancelled"), true);
      };

      if (!mutating && opts.signal) {
        if (opts.signal.aborted) {
          slot.busy = false;
          this.scheduleIdleReap(slot);
          reject(new DeskError("CANCELLED", "Desktop AT-SPI query cancelled"));
          return;
        }
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        const msg = mutating
          ? `AT-SPI ${req.op} timed out after ${timeoutMs}ms; outcome unknown — run desktop.snapshot to check state before retrying`
          : `AT-SPI ${req.op} timed out after ${timeoutMs}ms`;
        finishError(new DeskError("ATSPI_TIMEOUT", msg), true);
      }, timeoutMs);

      slot.onFatal = (err) => finishError(err, true);
      slot.onLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) {
          finishError(new DeskError("ATSPI_ERROR", "AT-SPI helper returned empty line"), true);
          return;
        }
        try {
          finishSuccess(JSON.parse(trimmed) as Record<string, unknown>);
        } catch (err) {
          finishError(
            new DeskError(
              "ATSPI_ERROR",
              `Invalid JSON from AT-SPI helper: ${errorMessage(err)}${slot.stderrTail ? ` (${slot.stderrTail.trim()})` : ""}`,
            ),
            true,
          );
        }
      };

      try {
        slot.child.stdin.write(`${JSON.stringify(req)}\n`, "utf8");
      } catch (err) {
        finishError(
          new DeskError("ATSPI_ERROR", `Failed to write AT-SPI request: ${errorMessage(err)}`),
          true,
        );
      }
    });
  }

  dispose(): void {
    if (this.slot) {
      this.destroySlot(this.slot, "SIGTERM", "AT-SPI helper disposed while request was in flight");
    }
  }
}

const sharedAtspiHelper = new ReusableAtspiHelper();

process.once("beforeExit", () => {
  sharedAtspiHelper.dispose();
});

export function disposeReusableAtspiHelper(): void {
  sharedAtspiHelper.dispose();
}

export const defaultAtspiRunner: AtspiRunner = async (req, opts = {}) =>
  await sharedAtspiHelper.run(req, opts);

export function toAtspiWindowSpec(win: WindowInfo): AtspiTargetWindowSpec {
  return {
    winId: win.winId,
    space: win.space,
    pid: win.pid,
    ...(win.unit ? { unit: win.unit } : {}),
    origin: win.origin,
    class: win.class,
    initialClass: win.initialClass,
    title: win.title,
    size: [win.size[0], win.size[1]],
    focused: win.focused,
    floating: win.floating,
  };
}

const INTERACTIVE_ROLES = new Set([
  "button",
  "push button",
  "toggle button",
  "menu button",
  "check box",
  "radio button",
  "switch",
  "link",
  "text",
  "entry",
  "password text",
  "spin button",
  "slider",
  "combo box",
  "menu item",
  "check menu item",
  "radio menu item",
  "page tab",
  "list item",
  "tree item",
  "option",
]);

export const VIRTUALIZED_ITEM_ROLES = new Set(ATSPI_RULES.virtualizedItemRoles);

const STRUCTURAL_KEEP_ROLES = new Set([
  "frame",
  "window",
  "dialog",
  "alert",
  "file chooser",
  "notification",
  "info bar",
  "status bar",
  "heading",
  "label",
  "static",
  "paragraph",
  "caption",
  "page tab list",
  "menu",
  "popup menu",
  "tool bar",
  "table",
  "column header",
  "row header",
  "section",
  "document text",
  "document web",
]);

const SKIP_WRAPPER_ROLES = new Set([
  "application",
  "panel",
  "filler",
  "grouping",
  "layered pane",
  "root pane",
  "glass pane",
  "scroll pane",
  "viewport",
  "split pane",
  "separator",
  "redundant object",
  "scroll bar",
  "unknown",
]);

const OVERLAY_ROLES = new Set([
  "dialog",
  "alert",
  "info bar",
  "notification",
  "file chooser",
  "menu",
  "popup menu",
]);

const NAME_SYNTHESIS_ROLES = new Set(ATSPI_RULES.nameSynthesisRoles);

const TRIGGER_ACTION_SET = new Set([
  "click",
  "press",
  "toggle",
  "activate",
  "open",
  "jump",
  "pick",
  "expand or contract",
]);

function cleanWs(raw: string | undefined): string {
  if (!raw) return "";
  return raw.replace(/\s+/g, " ").trim();
}

function isNoiseAction(action: string): boolean {
  const low = action.trim().toLowerCase();
  if (!low) return true;
  if (NOISE_ACTIONS_EXACT.has(low)) return true;
  return NOISE_ACTION_PREFIXES.some((prefix) => low.startsWith(prefix));
}

function filterSemanticActions(actions: string[], isEditableText: boolean): string[] {
  const out: string[] = [];
  for (const act of actions) {
    const clean = act.trim();
    if (!clean || isNoiseAction(clean)) continue;
    if (isEditableText && clean.toLowerCase() === "activate") continue;
    if (!out.includes(clean)) out.push(clean);
  }
  return out;
}

function collectDescendantLabelText(node: RawAtspiNode, maxDepth = 4): string {
  const parts: string[] = [];
  const walk = (cur: RawAtspiNode, depth: number) => {
    if (depth > maxDepth || parts.join(" ").length >= 140) return;
    if (cur.states.includes("defunct")) return;
    if (depth > 0 && !cur.states.includes("showing")) return;
    if (cur.role === "password text") return;

    const nm = cleanWs(cur.name);
    const txt = !nm && (cur.role === "label" || cur.role === "static") ? cleanWs(cur.text) : "";
    const candidate = nm || txt;
    if (candidate && !parts.includes(candidate)) {
      parts.push(candidate);
    }
    for (const ch of cur.children.slice(0, 12)) {
      walk(ch, depth + 1);
    }
  };
  for (const ch of node.children.slice(0, 12)) {
    walk(ch, 1);
  }
  return parts.join(" ").slice(0, 160);
}

function findCompositeTriggerChild(
  node: RawAtspiNode,
  maxDepth = 2,
  allowPlainButton = true,
): { busName: string; path: string; node: RawAtspiNode; actions: string[]; states: string[] } | undefined {
  const scan = (
    cur: RawAtspiNode,
    depth: number,
  ): { busName: string; path: string; node: RawAtspiNode; actions: string[]; states: string[] } | undefined => {
    if (depth > maxDepth) return undefined;
    for (const ch of cur.children.slice(0, 8)) {
      if (ch.states.includes("defunct") || !ch.states.includes("showing")) continue;
      const isTriggerRole =
        ch.role === "toggle button" ||
        (allowPlainButton && (ch.role === "button" || ch.role === "push button" || ch.role === "menu item"));
      if (isTriggerRole) {
        const acts = filterSemanticActions(ch.actions, false);
        if (acts.length > 0) {
          return { busName: ch.busName, path: ch.path, node: ch, actions: acts, states: ch.states };
        }
      }
      const deeper = scan(ch, depth + 1);
      if (deeper) return deeper;
    }
    return undefined;
  };
  return scan(node, 1);
}

export interface BuiltDesktopSnapshot {
  refs: DesktopSnapshotRef[];
  refTargets: Map<string, AtspiRefTarget>;
  text: string;
  truncated: boolean;
}

export function buildDesktopSnapshot(
  roots: RawAtspiNode[],
  opts: {
    interactiveOnly?: boolean;
    maxNodes?: number;
    helperTruncated?: boolean;
    allocateRef?: (nodeKey: string) => string;
  } = {},
): BuiltDesktopSnapshot {
  const interactiveOnly = opts.interactiveOnly ?? false;
  const maxNodes =
    typeof opts.maxNodes === "number" && Number.isFinite(opts.maxNodes)
      ? Math.max(1, Math.floor(opts.maxNodes))
      : 260;
  // Cap total text lines separately so exact-limit interactive snapshots keep trailing structural
  // labels/dialogs, while label-heavy windows with thousands of static nodes stay bounded.
  const maxLines = Math.max(500, maxNodes * 4);
  const refs: DesktopSnapshotRef[] = [];
  const refTargets = new Map<string, AtspiRefTarget>();
  const lines: string[] = [];
  let localCounter = 1;
  let truncated = Boolean(opts.helperTruncated);
  let lineCapReached = false;
  const visited = new Set<string>();
  const skipTriggerKeys = new Set<string>();

  const alloc = (nodeKey: string): string => {
    return opts.allocateRef ? opts.allocateRef(nodeKey) : `@u${localCounter++}`;
  };

  const walk = (
    node: RawAtspiNode,
    depth: number,
    isRoot: boolean,
    ancestorInteractiveName?: string,
  ): void => {
    if (!node || lineCapReached) return;

    const visitKey = `${node.busName}|${node.path}`;
    if (node.path && (visited.has(visitKey) || skipTriggerKeys.has(visitKey))) return;
    if (node.path) visited.add(visitKey);

    const stSet = new Set(node.states);
    if (stSet.has("defunct")) return;
    if (!isRoot && !stSet.has("showing")) return;
    if (isRoot && !stSet.has("showing") && !stSet.has("visible")) return;

    const role = cleanWs(node.role) || "unknown";
    let name = cleanWs(node.name);
    const description = cleanWs(node.description);
    const isPassword = role === "password text";
    const editable =
      node.interfaces.includes("EditableText") &&
      stSet.has("editable") &&
      !stSet.has("read-only");
    const isTextRole = editable || role === "text" || role === "entry" || isPassword;

    if (!name && (NAME_SYNTHESIS_ROLES.has(role) || VIRTUALIZED_ITEM_ROLES.has(role))) {
      name =
        typeof node.identityName === "string"
          ? cleanWs(node.identityName)
          : collectDescendantLabelText(node);
    }

    let semanticActions = filterSemanticActions(node.actions, isTextRole);
    let triggerPath: string | undefined;

    // GTK4 Gtk.DropDown (combo box) and Gtk.MenuButton (outer button with actions=[])
    // delegate their click trigger to an inner toggle/button child while keeping any
    // open popover list/menu or editable entry children visible in the snapshot.
    const isCompositeControl =
      role === "combo box" || role === "button" || role === "push button" || role === "menu button";
    if (isCompositeControl && semanticActions.length === 0) {
      const trig = findCompositeTriggerChild(
        node,
        role === "combo box" ? 2 : 1,
        role === "combo box" || node.children.length === 1,
      );
      if (trig && trig.path) {
        triggerPath = trig.path;
        skipTriggerKeys.add(`${trig.busName}|${trig.path}`);
        semanticActions = trig.actions;
        if (!name) {
          name =
            cleanWs(trig.node.name) ||
            cleanWs(trig.node.identityName) ||
            collectDescendantLabelText(trig.node);
        }
        for (const s of trig.states) {
          if (s === "expanded" || s === "expandable" || s === "checked" || s === "focused") {
            stSet.add(s);
          }
        }
      }
    }

    const hasTriggerAction = semanticActions.some((a) => TRIGGER_ACTION_SET.has(a.toLowerCase()));
    const isSelectableRow =
      (role === "table row" || role === "table cell") && (stSet.has("selectable") || editable);

    const isInteractive =
      !isRoot &&
      role !== "label" &&
      role !== "static" &&
      !SKIP_WRAPPER_ROLES.has(role) &&
      Boolean(node.path) &&
      (INTERACTIVE_ROLES.has(role) ||
        editable ||
        isSelectableRow ||
        stSet.has("checkable") ||
        hasTriggerAction);

    if (isInteractive && refs.length >= maxNodes) {
      truncated = true;
      return;
    }

    // Suppress static child label that simply repeats its interactive parent's label
    if (
      !isInteractive &&
      (role === "label" || role === "static") &&
      ancestorInteractiveName &&
      (name === ancestorInteractiveName || cleanWs(node.text) === ancestorInteractiveName)
    ) {
      return;
    }

    const labelText =
      !isInteractive && (role === "label" || role === "static" || role === "paragraph")
        ? name || cleanWs(node.text)
        : name;

    const shouldEmit =
      isInteractive ||
      (!interactiveOnly &&
        !SKIP_WRAPPER_ROLES.has(role) &&
        STRUCTURAL_KEEP_ROLES.has(role) &&
        (labelText.length > 0 ||
          isRoot ||
          role === "dialog" ||
          role === "alert" ||
          role === "menu" ||
          role === "popup menu"));

    let nextDepth = depth;
    if (shouldEmit) {
      if (lines.length >= maxLines) {
        truncated = true;
        lineCapReached = true;
        return;
      }
      const enabled = stSet.has("sensitive");
      const focused = stSet.has("focused") || undefined;
      const selected = stSet.has("selected") || undefined;
      const expanded =
        stSet.has("expandable") || stSet.has("expanded") ? stSet.has("expanded") : undefined;
      const checked: boolean | "mixed" | undefined = stSet.has("indeterminate")
        ? "mixed"
        : stSet.has("checked")
          ? true
          : stSet.has("checkable") ||
              role === "check box" ||
              role === "radio button" ||
              role === "switch" ||
              role === "check menu item" ||
              role === "radio menu item"
            ? false
            : undefined;

      let safeValue: string | undefined;
      if (isPassword) {
        safeValue = node.text ? "***" : undefined;
      } else if (isTextRole) {
        const rawTxt = node.text !== undefined ? node.text.replace(/\r\n/g, "\n") : undefined;
        if (rawTxt !== undefined && rawTxt.length > 0) {
          safeValue = rawTxt.slice(0, 120);
        } else if (node.value !== undefined) {
          safeValue = String(node.value.current);
        }
      } else if (node.value !== undefined) {
        safeValue = String(node.value.current);
      }

      let ref = "";
      if (isInteractive) {
        const displayName = (name || labelText).slice(0, 160);
        const checkName = VIRTUALIZED_ITEM_ROLES.has(role);
        // Preserve Python's canonical codepoint-based identityName verbatim (not UTF-16 sliced)
        // so emoji/surrogate-pair item names match compute_identity_name() on click/fill.
        const identityName =
          checkName && typeof node.identityName === "string"
            ? node.identityName
            : Array.from(name || labelText).slice(0, 160).join("");
        const nodeKey = checkName
          ? `${node.busName}|${node.path}|${identityName}`
          : `${node.busName}|${node.path}`;
        ref = alloc(nodeKey);
        const refItem: DesktopSnapshotRef = {
          ref,
          role,
          name: displayName,
          ...(safeValue !== undefined ? { value: safeValue } : {}),
          enabled,
          ...(!enabled ? { disabled: true } : {}),
          ...(checked !== undefined ? { checked } : {}),
          ...(focused ? { focused: true } : {}),
          ...(expanded !== undefined ? { expanded } : {}),
          ...(selected ? { selected: true } : {}),
          ...(editable ? { editable: true } : {}),
          ...(semanticActions.length > 0 ? { actions: semanticActions } : {}),
          ...(node.bounds ? { bounds: node.bounds } : {}),
          ...(description && description !== displayName
            ? { description: description.slice(0, 120) }
            : {}),
        };
        refs.push(refItem);
        refTargets.set(ref, {
          nodeKey,
          busName: node.busName,
          path: node.path,
          ...(triggerPath ? { triggerPath } : {}),
          role,
          name: checkName ? identityName : displayName,
          checkName,
        });
      }

      const indent = "  ".repeat(Math.min(depth, 8));
      const parts: string[] = [];
      if (ref) parts.push(`[${ref}]`);
      parts.push(role);
      const shownName = (isInteractive ? name : labelText).slice(0, 160);
      if (shownName) parts.push(JSON.stringify(shownName));
      if (safeValue !== undefined && safeValue !== shownName) {
        parts.push(`val=${JSON.stringify(safeValue)}`);
      }
      if (checked !== undefined) {
        parts.push(
          checked === true ? "(checked)" : checked === "mixed" ? "(mixed)" : "(unchecked)",
        );
      }
      if (expanded !== undefined) parts.push(expanded ? "(expanded)" : "(collapsed)");
      if (selected) parts.push("(selected)");
      if (editable) parts.push("(editable)");
      if (focused) parts.push("(focused)");
      if (!enabled && isInteractive) parts.push("(disabled)");
      if (description && description !== shownName) {
        parts.push(`desc=${JSON.stringify(description.slice(0, 80))}`);
      }

      lines.push(`${indent}${parts.join(" ")}`);
      nextDepth = depth + 1;
    }

    const nextAncestorName = isInteractive ? name || ancestorInteractiveName : ancestorInteractiveName;

    for (const ch of node.children) {
      if (lineCapReached) break;
      walk(ch, nextDepth, false, nextAncestorName);
    }
  };

  for (const root of roots) {
    if (lineCapReached) break;
    walk(root, 0, true);
  }

  return {
    refs,
    refTargets,
    text: lines.join("\n"),
    truncated,
  };
}

export function buildDesktopReadText(
  primaryRoot: RawAtspiNode | null,
  auxRoots: RawAtspiNode[] = [],
  maxChars = 16_000,
): { text: string; truncated: boolean } {
  const mainLines: string[] = [];
  const overlayBlocks: string[][] = [];

  const extractLines = (root: RawAtspiNode, intoOverlay: boolean): void => {
    const out: string[] = [];
    const pushUnique = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (out.length > 0 && out[out.length - 1] === trimmed) return;
      out.push(trimmed);
    };

    const walk = (node: RawAtspiNode, isRoot: boolean, insideOverlay: boolean) => {
      const stSet = new Set(node.states);
      if (stSet.has("defunct")) return;
      if (!isRoot && !stSet.has("showing")) return;
      if (isRoot && !stSet.has("showing") && !stSet.has("visible")) return;

      const role = cleanWs(node.role);
      if (role === "password text") return;

      const isOverlayNode =
        !isRoot &&
        !insideOverlay &&
        (OVERLAY_ROLES.has(role) || stSet.has("modal"));
      if (isOverlayNode) {
        extractLines(node, true);
        return;
      }

      const name = cleanWs(node.name);
      const rawText = node.text !== undefined ? node.text.replace(/\r\n/g, "\n").trim() : "";

      if (
        role === "label" ||
        role === "static" ||
        role === "paragraph" ||
        role === "heading" ||
        role === "status bar" ||
        role === "caption" ||
        role === "document text" ||
        role === "document web"
      ) {
        pushUnique(rawText || name);
      } else if (
        role === "text" ||
        role === "entry" ||
        role === "spin button" ||
        node.interfaces.includes("EditableText")
      ) {
        const val =
          rawText || (node.value !== undefined ? String(node.value.current) : "");
        if (name && val && name !== val) pushUnique(`${name}: ${val}`);
        else if (val) pushUnique(val);
        else if (name) pushUnique(name);
      } else if (
        role === "button" ||
        role === "push button" ||
        role === "toggle button" ||
        role === "check box" ||
        role === "radio button" ||
        role === "switch" ||
        role === "combo box" ||
        role === "page tab" ||
        role === "menu item" ||
        role === "link"
      ) {
        if (name) pushUnique(name);
        return; // Avoid repeating inner button label child
      }

      for (const ch of node.children) {
        walk(ch, false, insideOverlay);
      }
    };

    walk(root, true, intoOverlay);
    if (out.length > 0) {
      if (intoOverlay) overlayBlocks.push(out);
      else mainLines.push(...out);
    }
  };

  if (primaryRoot) {
    extractLines(primaryRoot, false);
  }
  for (const aux of auxRoots) {
    extractLines(aux, true);
  }

  const sections: string[] = [];
  if (overlayBlocks.length > 0) {
    sections.push(
      `[Dialog / Alert]\n${overlayBlocks.map((b) => b.join("\n")).join("\n---\n")}`,
    );
  }
  if (mainLines.length > 0) {
    sections.push(mainLines.join("\n"));
  }

  const combined = sections.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
  const limit = Number.isFinite(maxChars) ? Math.max(64, Math.floor(maxChars)) : 16_000;
  const truncated = combined.length > limit;
  return {
    text: truncated
      ? `${combined.slice(0, limit)}\n... [truncated ${combined.length - limit} chars]`
      : combined,
    truncated,
  };
}

export function normalizeUiRef(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new DeskError("INVALID_PARAMS", "Missing required 'ref' (e.g. '@u1')");
  }
  const trimmed = raw.trim();
  if (/^@?e\d+$/i.test(trimmed)) {
    throw new DeskError(
      "INVALID_PARAMS",
      `Ref '${trimmed}' is a browser page ref ('@eN'); desktop actions require a '@uN' ref from desktop.snapshot`,
    );
  }
  const withAt = trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
  if (!/^@u\d+$/.test(withAt)) {
    throw new DeskError(
      "INVALID_PARAMS",
      `Invalid desktop ref '${trimmed}' (expected '@uN', e.g. '@u1')`,
    );
  }
  return withAt;
}

function unwrapTreeResponse(raw: Record<string, unknown>): AtspiTreeResponse {
  if (raw.ok !== true) {
    const err = raw as unknown as AtspiErrorResponse;
    throw new DeskError(
      err.code || "ATSPI_ERROR",
      err.message || "Failed to inspect AT-SPI accessibility tree",
    );
  }
  return raw as unknown as AtspiTreeResponse;
}

export async function captureDesktopSnapshot(
  win: WindowInfo,
  context: {
    siblings: WindowInfo[];
    otherManagedPids: number[];
    interactiveOnly?: boolean;
    maxNodes?: number;
    allocateRef: (nodeKey: string) => string;
    storeSnapshot: (refTargets: Map<string, AtspiRefTarget>) => number;
    signal?: AbortSignal;
  },
  runner: AtspiRunner = defaultAtspiRunner,
): Promise<DesktopSnapshotResult> {
  const raw = await runner(
    {
      op: "tree",
      target: toAtspiWindowSpec(win),
      siblings: context.siblings.map(toAtspiWindowSpec),
      otherManagedPids: context.otherManagedPids,
      maxDepth: 24,
      maxRawNodes: 2500,
    },
    { signal: context.signal },
  );
  const tree = unwrapTreeResponse(raw);
  const roots: RawAtspiNode[] = [];
  if (tree.root) roots.push(tree.root);
  if (tree.auxRoots) roots.push(...tree.auxRoots);

  const built = buildDesktopSnapshot(roots, {
    interactiveOnly: context.interactiveOnly,
    maxNodes: context.maxNodes,
    helperTruncated: tree.truncated,
    allocateRef: context.allocateRef,
  });
  const snapshotId = context.storeSnapshot(built.refTargets);

  return {
    winId: win.winId,
    space: win.space,
    class: win.class,
    title: win.title,
    pid: win.pid,
    ...(tree.toolkit ? { toolkit: tree.toolkit } : {}),
    snapshotId,
    nodeCount: built.refs.length,
    truncated: built.truncated,
    text: built.text,
    refs: built.refs,
  };
}

export async function readDesktopWindowText(
  win: WindowInfo,
  context: {
    siblings: WindowInfo[];
    otherManagedPids: number[];
    maxChars?: number;
    signal?: AbortSignal;
  },
  runner: AtspiRunner = defaultAtspiRunner,
): Promise<DesktopReadResult> {
  const requestedMax =
    typeof context.maxChars === "number" && Number.isFinite(context.maxChars)
      ? Math.max(64, Math.floor(context.maxChars))
      : 16_000;
  const raw = await runner(
    {
      op: "tree",
      target: toAtspiWindowSpec(win),
      siblings: context.siblings.map(toAtspiWindowSpec),
      otherManagedPids: context.otherManagedPids,
      maxDepth: 24,
      maxRawNodes: 2500,
      maxTextChars: Math.min(200_000, Math.max(4000, requestedMax + 1024)),
    },
    { signal: context.signal },
  );
  const tree = unwrapTreeResponse(raw);
  const built = buildDesktopReadText(
    tree.root,
    tree.auxRoots ?? [],
    requestedMax,
  );
  return {
    winId: win.winId,
    space: win.space,
    class: win.class,
    title: win.title,
    text: built.text,
    truncated: built.truncated || tree.truncated,
  };
}

export async function clickDesktopRef(
  win: WindowInfo,
  entry: AtspiRefEntry,
  context: {
    siblings: WindowInfo[];
    otherManagedPids: number[];
    action?: string;
    signal?: AbortSignal;
  },
  runner: AtspiRunner = defaultAtspiRunner,
): Promise<DesktopClickResult> {
  const raw = await runner(
    {
      op: "click",
      target: toAtspiWindowSpec(win),
      siblings: context.siblings.map(toAtspiWindowSpec),
      otherManagedPids: context.otherManagedPids,
      node: {
        busName: entry.busName,
        path: entry.path,
        ...(entry.triggerPath ? { triggerPath: entry.triggerPath } : {}),
        expectedRole: entry.role,
        expectedName: entry.name,
        checkName: entry.checkName,
      },
      ...(context.action ? { action: context.action } : {}),
    },
    { mutating: true, signal: context.signal },
  );

  if (raw.ok !== true) {
    const err = raw as unknown as AtspiErrorResponse;
    throw new DeskError(err.code || "ATSPI_ERROR", err.message || "AT-SPI click failed");
  }

  const res = raw as unknown as AtspiClickHelperResponse;
  return {
    outcome: res.outcome,
    winId: win.winId,
    title: win.title,
    ref: entry.ref,
    ...(res.via ? { via: res.via } : {}),
    ...(res.action ? { action: res.action } : {}),
    ...(res.code ? { code: res.code } : {}),
    ...(res.detail ? { detail: res.detail } : {}),
  };
}

export async function fillDesktopRef(
  win: WindowInfo,
  entry: AtspiRefEntry,
  text: string,
  context: {
    siblings: WindowInfo[];
    otherManagedPids: number[];
    clear?: boolean;
    submit?: boolean;
    signal?: AbortSignal;
  },
  runner: AtspiRunner = defaultAtspiRunner,
  exec: DesktopExec = defaultDesktopExec,
): Promise<DesktopFillResult> {
  if (text.length > MAX_DESKTOP_FILL_CHARS) {
    throw new DeskError(
      "INVALID_PARAMS",
      `'text' length (${text.length}) exceeds maximum ${MAX_DESKTOP_FILL_CHARS} characters per fill call`,
    );
  }

  const wantSubmit = context.submit === true;
  const raw = await runner(
    {
      op: "fill",
      target: toAtspiWindowSpec(win),
      siblings: context.siblings.map(toAtspiWindowSpec),
      otherManagedPids: context.otherManagedPids,
      node: {
        busName: entry.busName,
        path: entry.path,
        expectedRole: entry.role,
        expectedName: entry.name,
        checkName: entry.checkName,
      },
      text,
      clear: context.clear !== false,
      submit: wantSubmit,
    },
    { mutating: true, signal: context.signal },
  );

  if (raw.ok !== true) {
    const err = raw as unknown as AtspiErrorResponse;
    throw new DeskError(err.code || "ATSPI_ERROR", err.message || "AT-SPI fill failed");
  }

  const res = raw as unknown as AtspiFillHelperResponse;
  if (res.outcome !== "delivered") {
    return {
      outcome: res.outcome,
      winId: win.winId,
      title: win.title,
      ref: entry.ref,
      ...(res.submitted !== undefined ? { submitted: res.submitted } : {}),
      ...(res.actualValue !== undefined ? { actualValue: res.actualValue } : {}),
      ...(res.code ? { code: res.code } : {}),
      ...(res.detail ? { detail: res.detail } : {}),
    };
  }

  let submitted = false;
  if (wantSubmit && res.readyForReturn) {
    throwIfAborted(context.signal);
    await pressWindowKey(win, "Return", exec);
    submitted = true;
  }

  return {
    outcome: "delivered",
    winId: win.winId,
    title: win.title,
    ref: entry.ref,
    ...(res.via ? { via: res.via } : {}),
    ...(wantSubmit ? { submitted } : {}),
    ...(res.actualValue !== undefined ? { actualValue: res.actualValue } : {}),
  };
}
