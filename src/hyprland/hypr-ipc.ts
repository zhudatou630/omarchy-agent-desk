import { existsSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";

export type ReadOnlyHyprJsonCmd =
  | "j/clients"
  | "j/activewindow"
  | "j/monitors"
  | "j/activeworkspace"
  | "j/devices";

const READ_ONLY_HYPR_BATCH_WHITELIST: ReadonlySet<string> = new Set<ReadOnlyHyprJsonCmd>([
  "j/clients",
  "j/activewindow",
  "j/monitors",
  "j/activeworkspace",
  "j/devices",
]);

const ARRAY_JSON_COMMANDS: ReadonlySet<string> = new Set(["j/clients", "j/monitors"]);

export interface HyprSocketOptions {
  socketPath?: string;
  timeoutMs?: number;
  maxBuffer?: number;
}

export class HyprSocketError extends Error {
  /**
   * True once bytes were handed to the Hyprland socket (the compositor may have received/executed
   * the request). Non-idempotent callers MUST NOT replay/fallback when dispatched is true.
   */
  readonly dispatched: boolean;
  readonly code: string;

  constructor(code: string, message: string, dispatched: boolean) {
    super(message);
    this.name = "HyprSocketError";
    this.code = code;
    this.dispatched = dispatched;
  }
}

export function resolveHyprSocketPath(
  kind: "cmd" | "events",
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const sig = env.HYPRLAND_INSTANCE_SIGNATURE;
  if (!sig) return null;
  const filename = kind === "cmd" ? ".socket.sock" : ".socket2.sock";
  const xdg = env.XDG_RUNTIME_DIR;
  if (xdg) {
    const candidate = join(xdg, "hypr", sig, filename);
    if (existsSync(candidate)) return candidate;
  }
  const tmpCandidate = join("/tmp", "hypr", sig, filename);
  if (existsSync(tmpCandidate)) return tmpCandidate;
  return xdg ? join(xdg, "hypr", sig, filename) : tmpCandidate;
}

/**
 * Translate known `hyprctl` CLI argv forms to Hyprland `.socket.sock` wire syntax.
 * Returns null for unrecognized commands so callers can fall back to spawning `hyprctl`.
 */
export function mapHyprctlArgsToSocketCommand(args: readonly string[]): string | null {
  if (args.length === 2 && args[1] === "-j") {
    const cmd = `j/${args[0]}`;
    if (READ_ONLY_HYPR_BATCH_WHITELIST.has(cmd)) return cmd;
    return null;
  }
  if (args.length === 2 && args[0] === "-j") {
    const cmd = `j/${args[1]}`;
    if (READ_ONLY_HYPR_BATCH_WHITELIST.has(cmd)) return cmd;
    return null;
  }
  if (args.length === 2 && args[0] === "eval") {
    // Always standalone (never batched): Lua scripts routinely contain semicolons.
    return `eval ${args[1]}`;
  }
  return null;
}

/**
 * Send a single raw command directly to Hyprland's `.socket.sock` and read until EOF.
 * Tracks `dispatched` so callers strictly distinguish pre-send failures from unknown outcomes.
 */
export function sendHyprSocketCommand(
  command: string,
  opts: HyprSocketOptions = {},
): Promise<string> {
  const socketPath = opts.socketPath ?? resolveHyprSocketPath("cmd");
  if (!socketPath) {
    return Promise.reject(
      new HyprSocketError("HYPR_NO_SOCKET", "HYPRLAND_INSTANCE_SIGNATURE is not set", false),
    );
  }
  const timeoutMs = opts.timeoutMs ?? 5000;
  const maxBuffer = opts.maxBuffer ?? 4 * 1024 * 1024;

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let dispatched = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];

    const socket = net.createConnection(socketPath);

    const finishError = (err: HyprSocketError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };

    const timer = setTimeout(() => {
      finishError(
        new HyprSocketError(
          "HYPR_TIMEOUT",
          `Hyprland IPC timed out after ${timeoutMs}ms`,
          dispatched,
        ),
      );
    }, timeoutMs);

    socket.on("connect", () => {
      if (settled) return;
      dispatched = true;
      socket.write(command, "utf8");
    });

    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBuffer) {
        finishError(
          new HyprSocketError(
            "HYPR_MAX_BUFFER",
            `Hyprland IPC response exceeded maxBuffer (${maxBuffer} bytes)`,
            true,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });

    socket.on("end", () => {
      if (settled) return;
      if (totalBytes === 0) {
        finishError(
          new HyprSocketError(
            "HYPR_EMPTY_RESPONSE",
            "Hyprland IPC socket closed without sending a response",
            dispatched,
          ),
        );
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks, totalBytes).toString("utf8"));
    });

    socket.on("error", (err) => {
      const code = (err as NodeJS.ErrnoException)?.code || "HYPR_SOCKET_ERROR";
      finishError(new HyprSocketError(code, err.message, dispatched));
    });

    socket.on("close", (hadError) => {
      if (!settled && !hadError) {
        // Premature close without 'end'
        finishError(
          new HyprSocketError(
            "HYPR_CLOSED",
            "Hyprland IPC socket closed before EOF",
            dispatched,
          ),
        );
      }
    });
  });
}

function validateJsonSegment(cmd: ReadOnlyHyprJsonCmd, rawSegment: string): string {
  const trimmed = rawSegment.trim();
  if (!trimmed) {
    throw new HyprSocketError(
      "HYPR_BATCH_EMPTY",
      `Empty Hyprland BATCH segment for '${cmd}'`,
      true,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new HyprSocketError(
      "HYPR_BATCH_INVALID_JSON",
      `Invalid JSON in Hyprland BATCH segment for '${cmd}': ${err instanceof Error ? err.message : String(err)}`,
      true,
    );
  }
  if (ARRAY_JSON_COMMANDS.has(cmd)) {
    if (!Array.isArray(parsed)) {
      throw new HyprSocketError(
        "HYPR_BATCH_TYPE_MISMATCH",
        `Expected JSON array for Hyprland '${cmd}', got ${typeof parsed}`,
        true,
      );
    }
  } else if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HyprSocketError(
      "HYPR_BATCH_TYPE_MISMATCH",
      `Expected JSON object for Hyprland '${cmd}', got ${Array.isArray(parsed) ? "array" : typeof parsed}`,
      true,
    );
  }
  return trimmed;
}

/**
 * Execute a fixed whitelist of read-only JSON queries in a single `[[BATCH]]` socket round-trip.
 * Never accepts `eval` or arbitrary dispatchers. Validates segment count and JSON structure strictly.
 */
export async function batchHyprReadOnlyJson(
  cmds: readonly ReadOnlyHyprJsonCmd[],
  opts: HyprSocketOptions = {},
): Promise<string[]> {
  if (cmds.length === 0) return [];
  for (const cmd of cmds) {
    if (!READ_ONLY_HYPR_BATCH_WHITELIST.has(cmd)) {
      throw new HyprSocketError(
        "HYPR_BATCH_FORBIDDEN",
        `Command '${cmd}' is not allowed in read-only Hyprland BATCH`,
        false,
      );
    }
  }
  if (cmds.length === 1) {
    const raw = await sendHyprSocketCommand(cmds[0], opts);
    return [validateJsonSegment(cmds[0], raw)];
  }

  const wire = `[[BATCH]]${cmds.join(";")}`;
  const raw = await sendHyprSocketCommand(wire, opts);
  const parts = raw.split("\n\n\n");
  if (parts.length !== cmds.length) {
    throw new HyprSocketError(
      "HYPR_BATCH_FRAMING",
      `Hyprland BATCH returned ${parts.length} segments for ${cmds.length} commands`,
      true,
    );
  }
  return cmds.map((cmd, idx) => validateJsonSegment(cmd, parts[idx]));
}

export interface HyprSocketEvent {
  type: string;
  data: string;
}

const WINDOW_WAKEUP_EVENTS: ReadonlySet<string> = new Set([
  "openwindow",
  "closewindow",
  "activewindowv2",
  "windowtitlev2",
  "movewindowv2",
  "changefloatingmode",
  "fullscreen",
  "activespecial",
  "configreloaded",
]);

/**
 * Lightweight ref-counted listener on Hyprland's `.socket2.sock` used purely as a wakeup
 * accelerator (never as an authorization or window-state cache).
 * Only connects while waiters are registered (plus a short unref'd linger) and tears down cleanly.
 */
export class HyprEventWakeup {
  private readonly socketPathProvider: () => string | null;
  private readonly lingerMs: number;
  private socket: net.Socket | null = null;
  private lingerTimer: ReturnType<typeof setTimeout> | null = null;
  private buf = "";
  private listeners = new Set<(ev: HyprSocketEvent) => void>();

  constructor(opts: { socketPath?: string; lingerMs?: number } = {}) {
    this.socketPathProvider = opts.socketPath
      ? () => opts.socketPath!
      : () => resolveHyprSocketPath("events");
    this.lingerMs = opts.lingerMs ?? 5000;
  }

  private ensureConnected(): void {
    if (this.lingerTimer) {
      clearTimeout(this.lingerTimer);
      this.lingerTimer = null;
    }
    if (this.socket && !this.socket.destroyed) return;
    const sockPath = this.socketPathProvider();
    if (!sockPath) return;

    const sock = net.createConnection(sockPath);
    sock.setEncoding("utf8");
    // Never prevent Node process exit.
    sock.unref();
    this.socket = sock;
    this.buf = "";

    sock.on("data", (chunk: string) => {
      this.buf += chunk;
      let idx = this.buf.indexOf("\n");
      while (idx >= 0) {
        const line = this.buf.slice(0, idx);
        this.buf = this.buf.slice(idx + 1);
        idx = this.buf.indexOf("\n");
        const sep = line.indexOf(">>");
        if (sep <= 0) continue;
        const type = line.slice(0, sep);
        if (!WINDOW_WAKEUP_EVENTS.has(type)) continue;
        const ev: HyprSocketEvent = { type, data: line.slice(sep + 2) };
        for (const cb of [...this.listeners]) {
          try {
            cb(ev);
          } catch {}
        }
      }
      // Guard against malformed endless stream without newlines.
      if (this.buf.length > 65_536) {
        this.buf = "";
      }
    });

    const cleanup = () => {
      if (this.socket === sock) {
        this.socket = null;
        this.buf = "";
      }
    };
    sock.on("error", cleanup);
    sock.on("close", cleanup);
  }

  private scheduleDisconnectIfIdle(): void {
    if (this.listeners.size > 0 || !this.socket) return;
    if (this.lingerTimer) clearTimeout(this.lingerTimer);
    this.lingerTimer = setTimeout(() => {
      this.lingerTimer = null;
      if (this.listeners.size === 0) {
        this.close();
      }
    }, this.lingerMs);
    this.lingerTimer.unref();
  }

  /**
   * Subscribe BEFORE performing a check so no wakeup event can be missed between check and wait.
   * Returns a waiter handle whose `wait(maxMs, signal)` resolves as soon as an event arrives
   * (including one that arrived between `begin()` and `wait()`), or when `maxMs` elapses.
   */
  beginWindowWait(): {
    wait: (maxMs: number, signal?: AbortSignal) => Promise<boolean>;
    dispose: () => void;
  } {
    let pendingEvent = false;
    let wake: (() => void) | null = null;
    const onEvent = () => {
      pendingEvent = true;
      if (wake) {
        const fn = wake;
        wake = null;
        fn();
      }
    };

    this.listeners.add(onEvent);
    this.ensureConnected();

    return {
      wait: (maxMs: number, signal?: AbortSignal): Promise<boolean> => {
        if (pendingEvent) {
          pendingEvent = false;
          return Promise.resolve(true);
        }
        if (maxMs <= 0 || signal?.aborted) {
          return Promise.resolve(false);
        }
        return new Promise<boolean>((resolve) => {
          let done = false;
          const finish = (gotEvent: boolean) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            if (wake === onWake) wake = null;
            resolve(gotEvent);
          };
          const onWake = () => {
            pendingEvent = false;
            finish(true);
          };
          const onAbort = () => finish(false);
          wake = onWake;
          const timer = setTimeout(() => finish(false), maxMs);
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
      dispose: () => {
        this.listeners.delete(onEvent);
        wake = null;
        this.scheduleDisconnectIfIdle();
      },
    };
  }

  close(): void {
    if (this.lingerTimer) {
      clearTimeout(this.lingerTimer);
      this.lingerTimer = null;
    }
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch {}
      this.socket = null;
    }
    this.buf = "";
  }
}
