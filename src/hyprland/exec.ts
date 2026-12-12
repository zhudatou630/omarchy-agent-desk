import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import {
  batchHyprReadOnlyJson,
  HyprSocketError,
  mapHyprctlArgsToSocketCommand,
  sendHyprSocketCommand,
  type ReadOnlyHyprJsonCmd,
} from "./hypr-ipc.ts";

const execFileAsync = promisify(execFile);

export interface ExecResult {
  stdout: string;
  stderr: string;
}

export interface RunFileOptions {
  timeoutMs?: number;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
}

export interface DesktopExec {
  isHyprlandAvailable(): Promise<boolean>;
  runFile(file: string, args: string[], opts?: RunFileOptions): Promise<ExecResult>;
  batchHyprJson?(
    cmds: readonly ReadOnlyHyprJsonCmd[],
    opts?: RunFileOptions,
  ): Promise<string[]>;
  spawnStdin(
    file: string,
    args: string[],
    input: string,
    opts?: { timeoutMs?: number; ignoreStdio?: boolean },
  ): Promise<{ exitCode: number }>;
  readProcessCgroup(pid: number): string | null;
}

/**
 * Quote a string as a valid Lua 5.4 double-quoted literal.
 * JSON.stringify emits \u00XX for control chars, which Lua 5.4 rejects (\xXX is required).
 */
export function luaQuote(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x22) out += '\\"';
    else if (code === 0x5c) out += "\\\\";
    else if (code === 0x0a) out += "\\n";
    else if (code === 0x0d) out += "\\r";
    else if (code === 0x09) out += "\\t";
    else if (code < 0x20 || code === 0x7f) {
      out += `\\x${code.toString(16).padStart(2, "0")}`;
    } else {
      out += value[i];
    }
  }
  return `${out}"`;
}

export const defaultDesktopExec: DesktopExec = {
  async isHyprlandAvailable(): Promise<boolean> {
    if (!process.env.HYPRLAND_INSTANCE_SIGNATURE) return false;
    try {
      await sendHyprSocketCommand("j/activeworkspace", { timeoutMs: 1500 });
      return true;
    } catch (err) {
      if (err instanceof HyprSocketError && err.dispatched) {
        return false;
      }
      try {
        await execFileAsync("hyprctl", ["activeworkspace", "-j"], { timeout: 1500 });
        return true;
      } catch {
        return false;
      }
    }
  },

  async runFile(file: string, args: string[], opts: RunFileOptions = {}): Promise<ExecResult> {
    if (file === "hyprctl" && !opts.env) {
      const wireCmd = mapHyprctlArgsToSocketCommand(args);
      if (wireCmd !== null) {
        try {
          const stdout = await sendHyprSocketCommand(wireCmd, {
            timeoutMs: opts.timeoutMs ?? 5000,
            maxBuffer: opts.maxBuffer ?? 4 * 1024 * 1024,
          });
          return { stdout, stderr: "" };
        } catch (err) {
          // Strict non-replay rule: once bytes were written to the socket, never fall back or replay.
          if (err instanceof HyprSocketError && err.dispatched) {
            throw err;
          }
          // Pre-send failure (e.g. socket unavailable): fall through to hyprctl CLI.
        }
      }
    }

    const res = await execFileAsync(file, args, {
      timeout: opts.timeoutMs ?? 5000,
      maxBuffer: opts.maxBuffer ?? 4 * 1024 * 1024,
      ...(opts.env ? { env: opts.env } : {}),
    });
    return {
      stdout: String(res.stdout ?? ""),
      stderr: String(res.stderr ?? ""),
    };
  },

  async batchHyprJson(
    cmds: readonly ReadOnlyHyprJsonCmd[],
    opts: RunFileOptions = {},
  ): Promise<string[]> {
    try {
      return await batchHyprReadOnlyJson(cmds, {
        timeoutMs: opts.timeoutMs ?? 5000,
        maxBuffer: opts.maxBuffer ?? 4 * 1024 * 1024,
      });
    } catch (err) {
      // Never fallback on forbidden commands; only fall back for whitelisted read-only queries.
      if (err instanceof HyprSocketError && err.code === "HYPR_BATCH_FORBIDDEN") {
        throw err;
      }
      // Safe read-only fallback: query each whitelisted JSON endpoint individually.
      return await Promise.all(
        cmds.map(async (cmd) => {
          const sub = cmd.slice(2); // strip "j/"
          const res = await execFileAsync("hyprctl", [sub, "-j"], {
            timeout: opts.timeoutMs ?? 5000,
            maxBuffer: opts.maxBuffer ?? 4 * 1024 * 1024,
          });
          return String(res.stdout ?? "");
        }),
      );
    }
  },

  async spawnStdin(
    file: string,
    args: string[],
    input: string,
    opts: { timeoutMs?: number; ignoreStdio?: boolean } = {},
  ): Promise<{ exitCode: number }> {
    const timeoutMs = opts.timeoutMs ?? 3000;
    return await new Promise((resolve, reject) => {
      // ignoreStdio is essential for wl-copy, which forks a background paste server that would
      // otherwise keep stdout/stderr pipes open forever.
      const child = spawn(file, args, {
        stdio: opts.ignoreStdio ? ["pipe", "ignore", "ignore"] : ["pipe", "pipe", "pipe"],
      });
      let stderr = "";
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill("SIGKILL");
          reject(new Error(`${file} timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);

      if (!opts.ignoreStdio && child.stderr) {
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => {
          if (stderr.length < 4096) stderr += chunk;
        });
      }

      child.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      child.on("close", (code, signal) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (code !== 0) {
            reject(
              new Error(
                stderr.trim() ||
                  (signal
                    ? `${file} terminated by signal ${signal}`
                    : `${file} exited with code ${code}`),
              ),
            );
          } else {
            resolve({ exitCode: 0 });
          }
        }
      });

      if (!child.stdin) {
        settled = true;
        clearTimeout(timer);
        child.kill("SIGKILL");
        reject(new Error(`${file} spawned without stdin pipe`));
        return;
      }
      child.stdin.on("error", () => {});
      child.stdin.end(input, "utf8");
    });
  },

  readProcessCgroup(pid: number): string | null {
    if (!Number.isInteger(pid) || pid <= 0) return null;
    try {
      return readFileSync(`/proc/${pid}/cgroup`, "utf8");
    } catch {
      return null;
    }
  },
};
