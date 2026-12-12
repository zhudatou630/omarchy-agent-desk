// Runs a `desk run` script in its own worker thread so the daemon can hard-kill it
// (worker.terminate()) on timeout, including synchronous infinite loops.
// Not a security boundary: callers are already trusted (same user via 0600 socket / guarded loopback HTTP).
import vm from "node:vm";
import { parentPort, workerData } from "node:worker_threads";
import {
  DESKTOP_SCRIPT_API_METHODS,
  DESKTOP_SCRIPT_API_OPTION_SPECS,
  SCRIPT_API_METHODS,
  SCRIPT_API_OPTION_SPECS,
  type DesktopScriptApiMethod,
  type ParentToWorker,
  type ScriptApiMethod,
  type ScriptOptionSpec,
  type WorkerToParent,
} from "./script-api.ts";

const port = parentPort!;
const initData = workerData as
  | { standby: true }
  | { standby?: false; code: string; space: string; mode: string };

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
    // JSON clone strips non-serializable values; top-level undefined array items become null and are restored in runner.ts.
    post({ type: "call", id, method, args: JSON.parse(JSON.stringify(args)) as unknown[] });
  });
}

function invalidParams(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = "INVALID_PARAMS";
  return err;
}

function validateOptionObject(label: string, spec: ScriptOptionSpec, opts: unknown): void {
  if (opts === undefined || opts === null) return;
  if (typeof opts !== "object" || Array.isArray(opts)) {
    throw invalidParams(`Invalid options for ${label}(): expected an object`);
  }
  const allowed = new Set(spec.keys);
  for (const key of Object.keys(opts as Record<string, unknown>)) {
    if (!allowed.has(key)) {
      const hint = spec.hints?.[key];
      const suggestion = hint ? ` Did you mean '${hint}'?` : "";
      throw invalidParams(
        `Unknown option '${key}' for ${label}().${suggestion} Valid options: ${spec.keys.join(", ")}`,
      );
    }
  }
}

function validatePageOptions(method: ScriptApiMethod, args: unknown[]): void {
  const spec = SCRIPT_API_OPTION_SPECS[method];
  if (!spec) return;
  validateOptionObject(`page.${method}`, spec, args[spec.argIndex]);
}

function validateDesktopOptions(method: DesktopScriptApiMethod, args: unknown[]): void {
  const spec = DESKTOP_SCRIPT_API_OPTION_SPECS[method];
  if (!spec) return;
  validateOptionObject(`desktop.${method}`, spec, args[spec.argIndex]);
}

function unwrapActionResult(label: string, unwrapData: boolean, res: unknown): unknown {
  if (res && typeof res === "object" && "outcome" in res) {
    const r = res as { outcome?: unknown; code?: unknown; detail?: unknown; data?: unknown };
    if (r.outcome === "refused") {
      const code = typeof r.code === "string" && r.code ? r.code : "ACTION_REFUSED";
      const detail = typeof r.detail === "string" && r.detail ? r.detail : `${label}() was refused`;
      const err = new Error(`[${code}] ${detail}`) as Error & { code?: string };
      err.code = code;
      throw err;
    }
    if (unwrapData) {
      return r.data;
    }
  }
  return res;
}

const api: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
for (const name of SCRIPT_API_METHODS) {
  if (name === "eval") {
    api[name] = async (fnOrExpr: unknown, ...rest: unknown[]) => {
      if (typeof fnOrExpr === "function") {
        const serializedArgs = rest
          .map((a) => (a === undefined ? "undefined" : JSON.stringify(a)))
          .join(",");
        const expr = `(${Function.prototype.toString.call(fnOrExpr)})(${serializedArgs})`;
        return unwrapActionResult("page.eval", true, await call("eval", [expr]));
      }
      validatePageOptions("eval", [fnOrExpr, ...rest]);
      return unwrapActionResult("page.eval", true, await call("eval", [fnOrExpr, ...rest]));
    };
  } else {
    api[name] = async (...args: unknown[]) => {
      validatePageOptions(name, args);
      return unwrapActionResult(`page.${name}`, false, await call(name, args));
    };
  }
}

const desktop: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
for (const name of DESKTOP_SCRIPT_API_METHODS) {
  if (name === "launch") {
    desktop[name] = async (cmd: unknown, argsOrOpts?: unknown, maybeOpts?: unknown) => {
      let argv: unknown[] = [];
      let opts: unknown = maybeOpts;
      if (Array.isArray(argsOrOpts)) {
        argv = argsOrOpts;
      } else if (argsOrOpts !== undefined && argsOrOpts !== null) {
        if (maybeOpts !== undefined) {
          throw invalidParams(
            "desktop.launch(): second argument must be an args array when three arguments are passed",
          );
        }
        opts = argsOrOpts;
      }
      const normalized = [cmd, argv, opts];
      validateDesktopOptions("launch", normalized);
      return unwrapActionResult("desktop.launch", false, await call("desktop.launch", normalized));
    };
  } else if (name === "close") {
    desktop[name] = async (winIdOrOpts?: unknown, maybeOpts?: unknown) => {
      let winId: unknown;
      let opts: unknown = maybeOpts;
      if (typeof winIdOrOpts === "string") {
        winId = winIdOrOpts;
      } else if (winIdOrOpts !== undefined && winIdOrOpts !== null) {
        opts = winIdOrOpts;
      }
      const normalized = [winId, opts];
      validateDesktopOptions("close", normalized);
      return unwrapActionResult("desktop.close", false, await call("desktop.close", normalized));
    };
  } else if (name === "focus") {
    desktop[name] = async (winIdOrOpts?: unknown, maybeOpts?: unknown) => {
      let opts: unknown = winIdOrOpts;
      if (typeof winIdOrOpts === "string") {
        if (maybeOpts !== undefined && (typeof maybeOpts !== "object" || Array.isArray(maybeOpts))) {
          throw invalidParams("Invalid options for desktop.focus(): expected an object");
        }
        opts = { ...(maybeOpts as Record<string, unknown> | undefined), winId: winIdOrOpts };
      }
      validateDesktopOptions("focus", [opts]);
      return unwrapActionResult("desktop.focus", false, await call("desktop.focus", [opts]));
    };
  } else {
    desktop[name] = async (...args: unknown[]) => {
      validateDesktopOptions(name, args);
      return unwrapActionResult(`desktop.${name}`, false, await call(`desktop.${name}`, args));
    };
  }
}

const fmt = (args: unknown[]) =>
  args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");

async function executeScript(code: string, space: string, mode: string): Promise<void> {
  const sandbox = {
    desk: api,
    page: api,
    desktop,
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
}

if (initData.standby === true) {
  let started = false;
  const onExec = (msg: ParentToWorker) => {
    if (msg.type !== "exec" || started) return;
    started = true;
    port.off("message", onExec);
    void executeScript(msg.code, msg.space, msg.mode);
  };
  port.on("message", onExec);
  post({ type: "ready" });
} else {
  await executeScript(initData.code, initData.space, initData.mode);
}
