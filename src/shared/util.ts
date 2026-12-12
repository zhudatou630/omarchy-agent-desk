import { mkdirSync } from "node:fs";
import { readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { DeskError } from "./errors.ts";

const SHOT_MAX_AGE_MS = 24 * 3_600_000;
const PRUNE_THROTTLE_MS = 5 * 60_000;
const lastPruneByDir = new Map<string, number>();
const activePruneDirs = new Set<string>();

export function ensureDir(dir: string, mode = 0o700): void {
  mkdirSync(dir, { recursive: true, mode });
}

export function pruneOldShots(shotsDir: string): void {
  const now = Date.now();
  const last = lastPruneByDir.get(shotsDir) ?? 0;
  if (now - last < PRUNE_THROTTLE_MS || activePruneDirs.has(shotsDir)) return;
  lastPruneByDir.set(shotsDir, now);
  activePruneDirs.add(shotsDir);
  const cutoff = now - SHOT_MAX_AGE_MS;

  void (async () => {
    try {
      const names = await readdir(shotsDir);
      for (const name of names) {
        // Only our own auto-named files (`<epochMs>-<label>.png`), in case shotsDir points at a user folder.
        if (!/^\d{13}-[A-Za-z0-9._-]+\.png$/.test(name)) continue;
        const file = join(shotsDir, name);
        try {
          const st = await stat(file);
          if (st.mtimeMs < cutoff) await unlink(file);
        } catch {}
      }
    } catch {
      // Allow retry sooner if directory wasn't readable yet.
      lastPruneByDir.delete(shotsDir);
    } finally {
      activePruneDirs.delete(shotsDir);
    }
  })();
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

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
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
