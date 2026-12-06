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

  async waitIfPaused(respectPause: boolean, timeoutMs = 120_000): Promise<void> {
    if (!respectPause || !this.paused) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.pauseWaiters.indexOf(onWake);
        if (idx >= 0) this.pauseWaiters.splice(idx, 1);
        reject(new Error(`Action timed out while desk is paused (${this.pauseReason})`));
      }, timeoutMs);

      const onWake = () => {
        clearTimeout(timer);
        resolve();
      };
      this.pauseWaiters.push(onWake);
    });
  }

  async run<T>(
    key: string,
    fn: () => Promise<T>,
    opts: { mutating?: boolean } = {},
  ): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const task = prev
      .catch(() => {})
      .then(async () => {
        await this.waitIfPaused(Boolean(opts.mutating));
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
