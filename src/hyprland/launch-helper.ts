// Helper executed inside `systemd-run --user --scope` via Hyprland `hl.exec_cmd`.
// Reads argv/cwd/env from a 0600 JSON spec file, deletes it immediately so secrets or
// arguments never linger on disk, runs the target program, and records exit status + log tail
// only while the daemon's launch waiter sentinel file (`waitingPath`) still exists.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";

interface LaunchSpec {
  cmd: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
}

const TAIL_LIMIT = 8192;

function writeStatusIfWaiting(
  statusPath: string | undefined,
  waitingPath: string | undefined,
  payload: Record<string, unknown>,
): void {
  if (!statusPath || !waitingPath || !existsSync(waitingPath)) return;
  const tmp = `${statusPath}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    renameSync(tmp, statusPath);
  } catch {}
}

function main(): void {
  const [specPath, statusPath, waitingPath] = process.argv.slice(2);
  if (!specPath) {
    process.exit(2);
  }

  let spec: LaunchSpec;
  try {
    const raw = readFileSync(specPath, "utf8");
    try {
      unlinkSync(specPath);
    } catch {}
    spec = JSON.parse(raw) as LaunchSpec;
  } catch (err) {
    writeStatusIfWaiting(statusPath, waitingPath, {
      exitedAt: Date.now(),
      exitCode: 2,
      error: err instanceof Error ? err.message : String(err),
      tail: "",
    });
    process.exit(2);
  }

  let captureActive = Boolean(statusPath && waitingPath);
  let tail = "";
  let lastSentinelCheck = Date.now();

  const stopCapture = () => {
    if (!captureActive) return;
    captureActive = false;
    tail = "";
    child.stdout?.off("data", appendTail);
    child.stderr?.off("data", appendTail);
    child.stdout?.resume();
    child.stderr?.resume();
  };

  const appendTail = (chunk: Buffer | string) => {
    if (!captureActive) return;
    const now = Date.now();
    if (now - lastSentinelCheck >= 400) {
      lastSentinelCheck = now;
      if (!waitingPath || !existsSync(waitingPath)) {
        stopCapture();
        return;
      }
    }
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    tail += text;
    if (tail.length > TAIL_LIMIT) {
      tail = tail.slice(tail.length - TAIL_LIMIT);
    }
  };

  const child = spawn(spec.cmd, spec.args ?? [], {
    cwd: spec.cwd || process.cwd(),
    env: {
      ...process.env,
      ...(spec.env ?? {}),
    },
    stdio: captureActive ? ["ignore", "pipe", "pipe"] : "ignore",
  });

  child.stdout?.on("data", appendTail);
  child.stderr?.on("data", appendTail);

  const forwardSignal = (sig: NodeJS.Signals) => {
    try {
      child.kill(sig);
    } catch {}
  };
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));
  process.on("SIGINT", () => forwardSignal("SIGINT"));

  child.on("error", (err) => {
    writeStatusIfWaiting(statusPath, waitingPath, {
      exitedAt: Date.now(),
      exitCode: 127,
      error: err.message,
      tail: tail.trim(),
    });
    process.exit(127);
  });

  child.on("close", (code, signal) => {
    writeStatusIfWaiting(statusPath, waitingPath, {
      exitedAt: Date.now(),
      exitCode: code ?? 1,
      ...(signal ? { signal } : {}),
      tail: tail.trim(),
    });
    process.exit(code ?? 1);
  });
}

main();
