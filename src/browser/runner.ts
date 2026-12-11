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
export const SCRIPT_MAX_TIMEOUT_MS = 120_000;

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

  const worker = new Worker(WORKER_URL, {
    workerData: { code, space: meta.space, mode: meta.mode },
    resourceLimits: { maxOldGenerationSizeMb: 256 },
  });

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
