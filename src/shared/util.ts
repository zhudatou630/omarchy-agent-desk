import { mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { DeskError } from "./errors.ts";

const SHOT_MAX_AGE_MS = 24 * 3_600_000;

export function ensureDir(dir: string, mode = 0o700): void {
  mkdirSync(dir, { recursive: true, mode });
}

export function pruneOldShots(shotsDir: string): void {
  const cutoff = Date.now() - SHOT_MAX_AGE_MS;
  try {
    for (const name of readdirSync(shotsDir)) {
      // Only our own auto-named files (`<epochMs>-<label>.png`), in case shotsDir points at a user folder.
      if (!/^\d{13}-[A-Za-z0-9._-]+\.png$/.test(name)) continue;
      const file = join(shotsDir, name);
      try {
        if (statSync(file).mtimeMs < cutoff) unlinkSync(file);
      } catch {}
    }
  } catch {}
}

export function throwIfAborted(
  signal?: AbortSignal,
  message = "Operation cancelled before completion",
): void {
  if (signal?.aborted) {
    throw new DeskError("CANCELLED", message);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label = "operation",
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function normalizeSpaceName(raw: unknown): string {
  if (typeof raw !== "string") return "default";
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 48);
  return cleaned || "default";
}

export function sanitizeFilename(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
