// Runs a `desk run` script in its own worker thread so the daemon can hard-kill it
// (worker.terminate()) on timeout, including synchronous infinite loops.
// Not a security boundary: callers are already trusted (same user via 0600 socket / guarded loopback HTTP).
import vm from "node:vm";
import { parentPort, workerData } from "node:worker_threads";
import { SCRIPT_API_METHODS, type ParentToWorker, type WorkerToParent } from "./script-api.ts";

const port = parentPort!;
const { code, space, mode } = workerData as { code: string; space: string; mode: string };

function post(msg: WorkerToParent): void {
  port.postMessage(msg);
}

let nextId = 1;
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

port.on("message", (msg: ParentToWorker) => {
  if (msg.type !== "reply") return;
  const p = pending.get(msg.id);
  if (!p) return;
  pending.delete(msg.id);
  if (msg.ok) {
    p.resolve(msg.result);
  } else {
    const err = new Error(msg.error.message) as Error & { code?: string };
    err.code = msg.error.code;
    p.reject(err);
  }
});

function call(method: string, args: unknown[]): Promise<unknown> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    // Drop trailing undefined args so structured clone stays simple.
    post({ type: "call", id, method, args: JSON.parse(JSON.stringify(args)) as unknown[] });
  });
}

const api: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
for (const name of SCRIPT_API_METHODS) {
  api[name] = (...args: unknown[]) => call(name, args);
}

const fmt = (args: unknown[]) =>
  args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");

const sandbox = {
  desk: api,
  page: api,
  space,
  mode,
  sleep: (ms: number) => new Promise((r) => setTimeout(r, Math.min(Number(ms) || 0, 30_000))),
  console: {
    log: (...args: unknown[]) => post({ type: "log", line: fmt(args) }),
    warn: (...args: unknown[]) => post({ type: "log", line: `[warn] ${fmt(args)}` }),
    error: (...args: unknown[]) => post({ type: "log", line: `[error] ${fmt(args)}` }),
  },
};

try {
  const context = vm.createContext(sandbox);
  const script = new vm.Script(`(async () => {\n${code}\n})()`, { filename: "desk-run.js" });
  const result = await (script.runInContext(context) as Promise<unknown>);
  // Results travel back over JSON-RPC anyway; normalize to plain JSON here.
  post({ type: "done", result: result === undefined ? null : JSON.parse(JSON.stringify(result)) });
} catch (err) {
  post({ type: "error", message: err instanceof Error ? (err.stack || err.message) : String(err) });
}
