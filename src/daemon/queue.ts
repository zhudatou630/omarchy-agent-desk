import { DeskError } from "../shared/errors.ts";

export const PAUSE_WAIT_MS = 120_000;

function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DeskError("CANCELLED", "Action cancelled before it started (caller gave up, e.g. desk run timed out)");
}

export class SpaceQueue {
  private tails = new Map<string, Promise<unknown>>();
  private paused = false;
  private pauseReason = "";
  private pauseWaiters: Array<() => void> = [];

  get isPaused(): boolean {
    return this.paused;
  }

  get reason(): string {
    return this.pauseReason;
  }

  pause(reason = "Paused for human takeover"): void {
    this.paused = true;
    this.pauseReason = reason;
  }

  resume(): void {
    this.paused = false;
    this.pauseReason = "";
    const waiters = this.pauseWaiters.splice(0, this.pauseWaiters.length);
    for (const wake of waiters) wake();
  }

  async waitIfPaused(respectPause: boolean, timeoutMs = PAUSE_WAIT_MS, signal?: AbortSignal): Promise<void> {
    if (!respectPause || !this.paused) return;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const idx = this.pauseWaiters.indexOf(onWake);
        if (idx >= 0) this.pauseWaiters.splice(idx, 1);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Action timed out while desk is paused (${this.pauseReason})`));
      }, timeoutMs);
      const onAbort = () => {
        cleanup();
        reject(new DeskError("CANCELLED", "Action cancelled while waiting for the desk to resume"));
      };
      const onWake = () => {
        cleanup();
        resolve();
      };
      this.pauseWaiters.push(onWake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async run<T>(
    key: string,
    fn: () => Promise<T>,
    // respectPause: block while a human has paused the desk. Set for anything that changes page/tab
    // state or Chrome's visible tab (input, navigation, eval, screenshot's activateTarget, closing tabs).
    // signal: once aborted, a task that has not started yet is rejected instead of run (a running fn is not interrupted).
    opts: { respectPause?: boolean; signal?: AbortSignal } = {},
  ): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const task = prev
      .catch(() => {})
      .then(async () => {
        throwIfCancelled(opts.signal);
        await this.waitIfPaused(Boolean(opts.respectPause), PAUSE_WAIT_MS, opts.signal);
        throwIfCancelled(opts.signal);
        return await fn();
      });

    this.tails.set(key, task);
    try {
      return await task;
    } finally {
      if (this.tails.get(key) === task) {
        this.tails.delete(key);
      }
    }
  }
}
