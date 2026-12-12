import { Worker } from "node:worker_threads";
import type { BrowserMode } from "../shared/protocol.ts";
import { DeskError } from "../shared/errors.ts";
import { errorMessage } from "../shared/util.ts";
import type {
  ParentToWorker,
  ScriptDeskApi,
  ScriptDesktopApi,
  WorkerToParent,
} from "./script-api.ts";

export type { ScriptDeskApi, ScriptDesktopApi } from "./script-api.ts";

const WORKER_URL = new URL("./script-worker.ts", import.meta.url);
const MAX_LOG_LINES = 500;
const WORKER_RESOURCE_LIMITS = { maxOldGenerationSizeMb: 256 };
const WARM_IDLE_TTL_MS = 5 * 60_000;
export const SCRIPT_MAX_TIMEOUT_MS = 120_000;

interface StandbySlot {
  worker: Worker;
  ready: boolean;
  dead: boolean;
  idleTimer: ReturnType<typeof setTimeout>;
  onReadyMsg: (msg: WorkerToParent) => void;
  onStandbyErr: () => void;
  onStandbyExit: () => void;
}

let standbySlot: StandbySlot | null = null;
let warmPoolDisposed = false;
let beforeExitHookBound = false;

function bindBeforeExitCleanup(): void {
  if (beforeExitHookBound) return;
  beforeExitHookBound = true;
  process.once("beforeExit", () => {
    disposeWarmScriptWorker();
  });
}

function clearStandbySlot(slot: StandbySlot, terminate: boolean): void {
  clearTimeout(slot.idleTimer);
  slot.worker.off("message", slot.onReadyMsg);
  slot.worker.off("error", slot.onStandbyErr);
  slot.worker.off("exit", slot.onStandbyExit);
  if (standbySlot === slot) {
    standbySlot = null;
  }
  if (terminate) {
    slot.dead = true;
    void slot.worker.terminate().catch(() => {});
  }
}

/**
 * Maintain at most one pre-warmed standby Worker so sequential `desk run` calls avoid ~20-30ms
 * V8 isolate + TS module cold start. Each acquired worker executes exactly one script and is
 * terminated immediately afterward (zero cross-script state reuse).
 */
function ensureStandbyWorker(): void {
  if (warmPoolDisposed || standbySlot) return;
  let worker: Worker;
  try {
    worker = new Worker(WORKER_URL, {
      workerData: { standby: true },
      resourceLimits: WORKER_RESOURCE_LIMITS,
    });
  } catch {
    return;
  }
  worker.unref();

  const slot: StandbySlot = {
    worker,
    ready: false,
    dead: false,
    idleTimer: setTimeout(() => {
      clearStandbySlot(slot, true);
    }, WARM_IDLE_TTL_MS),
    onReadyMsg: (msg: WorkerToParent) => {
      if (msg.type === "ready") {
        slot.ready = true;
      }
    },
    onStandbyErr: () => {
      slot.dead = true;
      clearStandbySlot(slot, false);
    },
    onStandbyExit: () => {
      slot.dead = true;
      clearStandbySlot(slot, false);
    },
  };
  slot.idleTimer.unref();

  worker.on("message", slot.onReadyMsg);
  worker.on("error", slot.onStandbyErr);
  worker.on("exit", slot.onStandbyExit);
  // IMPORTANT: worker.on("message") implicitly ref()s the Worker in Node.js;
  // unref() MUST be called AFTER attaching listeners so idle standby never blocks exit.
  worker.unref();
  bindBeforeExitCleanup();
  standbySlot = slot;
}

let warmHitsCount = 0;

export function getWarmScriptWorkerState(): { hasStandby: boolean; ready: boolean; warmHits: number } {
  return {
    hasStandby: Boolean(standbySlot && !standbySlot.dead),
    ready: Boolean(standbySlot && standbySlot.ready && !standbySlot.dead),
    warmHits: warmHitsCount,
  };
}

function acquireScriptWorker(code: string, space: string, mode: BrowserMode): Worker {
  warmPoolDisposed = false;
  const slot = standbySlot;
  if (slot && slot.ready && !slot.dead) {
    warmHitsCount += 1;
    clearStandbySlot(slot, false);
    slot.worker.ref();
    const execMsg: ParentToWorker = { type: "exec", code, space, mode };
    slot.worker.postMessage(execMsg);
    // Replenish the single standby slot asynchronously for the next call.
    queueMicrotask(() => ensureStandbyWorker());
    return slot.worker;
  }

  // Standby slot missing, still warming, or concurrent call: fall back cleanly to cold Worker.
  if (!slot) {
    queueMicrotask(() => ensureStandbyWorker());
  }
  return new Worker(WORKER_URL, {
    workerData: { code, space, mode },
    resourceLimits: WORKER_RESOURCE_LIMITS,
  });
}

export function disposeWarmScriptWorker(): void {
  warmPoolDisposed = true;
  if (standbySlot) {
    clearStandbySlot(standbySlot, true);
  }
}

export async function runDeskScript(
  code: string,
  api: ScriptDeskApi,
  meta: { space: string; mode: BrowserMode; timeoutMs?: number },
  desktopApi?: ScriptDesktopApi,
): Promise<{ result: unknown; logs: string[] }> {
  const logs: string[] = [];
  const timeoutMs = Math.max(1, Math.min(meta.timeoutMs ?? 60_000, SCRIPT_MAX_TIMEOUT_MS));
  const apiTable = api as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const desktopTable = (desktopApi ?? {}) as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;

  const worker = acquireScriptWorker(code, meta.space, meta.mode);

  return await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
      // Hard stop: kills pending awaits and synchronous loops alike; no further API calls are served.
      void worker.terminate();
    };

    const timer = setTimeout(() => {
      finish(() =>
        reject(new DeskError("SCRIPT_TIMEOUT", `desk run timed out after ${timeoutMs}ms`, { logs })),
      );
    }, timeoutMs);

    worker.on("message", (msg: WorkerToParent) => {
      if (settled) return;
      switch (msg.type) {
        case "ready":
          return;
        case "log":
          if (logs.length < MAX_LOG_LINES) logs.push(msg.line);
          return;
        case "done":
          finish(() => resolve({ result: msg.result, logs }));
          return;
        case "error":
          finish(() => reject(new DeskError("SCRIPT_ERROR", msg.message, { logs })));
          return;
        case "call": {
          let fn: ((...args: unknown[]) => Promise<unknown>) | undefined;
          if (msg.method.startsWith("desktop.")) {
            const sub = msg.method.slice("desktop.".length);
            fn = Object.hasOwn(desktopTable, sub) ? desktopTable[sub] : undefined;
          } else {
            fn = Object.hasOwn(apiTable, msg.method) ? apiTable[msg.method] : undefined;
          }
          const reply = (r: ParentToWorker) => {
            if (!settled) worker.postMessage(r);
          };
          if (!fn) {
            reply({
              type: "reply",
              id: msg.id,
              ok: false,
              error: { code: "UNKNOWN_METHOD", message: `Unknown desk method: ${msg.method}` },
            });
            return;
          }
          // Restore null placeholders created by JSON cloning of middle undefined args to undefined.
          const normalizedArgs = msg.args.map((a) => (a === null ? undefined : a));
          fn(...normalizedArgs).then(
            (result) => reply({ type: "reply", id: msg.id, ok: true, result }),
            (err: unknown) =>
              reply({
                type: "reply",
                id: msg.id,
                ok: false,
                error: {
                  code: err instanceof DeskError ? err.code : "INTERNAL_ERROR",
                  message: errorMessage(err),
                },
              }),
          );
          return;
        }
      }
    });

    worker.on("error", (err) => {
      finish(() => reject(new DeskError("SCRIPT_ERROR", errorMessage(err), { logs })));
    });
    worker.on("exit", (exitCode) => {
      finish(() =>
        reject(
          new DeskError("SCRIPT_ERROR", `Script worker exited unexpectedly (code ${exitCode})`, {
            logs,
          }),
        ),
      );
    });
  });
}
