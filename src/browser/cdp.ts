export interface CdpEvent {
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

export type CdpEventListener = (event: CdpEvent) => void;

interface PendingCall {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

export interface CdpTargetInfo {
  targetId: string;
  type: string;
  title: string;
  url: string;
  attached?: boolean;
  openerId?: string;
  browserContextId?: string;
}

export class CdpClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private listeners = new Set<CdpEventListener>();
  private targetToSession = new Map<string, string>();
  private sessionToTarget = new Map<string, string>();
  private attaching = new Map<string, Promise<string>>();
  private focusEmulatedSessions = new Set<string>();
  private closeListeners = new Set<() => void>();

  get isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  onEvent(listener: CdpEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  async connect(wsUrl: string, timeoutMs = 8000): Promise<void> {
    if (this.ws) {
      this.close();
    }

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            ws.close();
          } catch {}
          reject(new Error(`CDP connect timed out: ${wsUrl}`));
        }
      }, timeoutMs);

      ws.addEventListener("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.ws = ws;
        resolve();
      });

      ws.addEventListener("error", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`CDP WebSocket error connecting to ${wsUrl}`));
        }
      });

      ws.addEventListener("message", (ev) => {
        const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
        this.handleMessage(raw);
      });

      ws.addEventListener("close", () => {
        const wasCurrent = this.ws === ws;
        if (wasCurrent) {
          this.ws = null;
          this.targetToSession.clear();
          this.sessionToTarget.clear();
          this.attaching.clear();
          this.focusEmulatedSessions.clear();
          this.rejectAllPending(new Error("CDP WebSocket closed"));
          for (const cb of this.closeListeners) {
            try {
              cb();
            } catch {}
          }
        }
      });
    });

    await this.send("Target.setDiscoverTargets", { discover: true });
  }

  close(): void {
    const ws = this.ws;
    this.ws = null;
    this.targetToSession.clear();
    this.sessionToTarget.clear();
    this.attaching.clear();
    this.focusEmulatedSessions.clear();
    this.rejectAllPending(new Error("CDP client closed"));
    if (ws) {
      try {
        ws.close();
      } catch {}
    }
  }

  async send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = 20_000,
  ): Promise<T> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error(`CDP not connected (calling ${method})`);
    }
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;

    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: resolve as (v: Record<string, unknown>) => void,
        reject,
        timer,
        method,
      });

      try {
        this.ws!.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async getPageTargets(): Promise<CdpTargetInfo[]> {
    const res = await this.send<{ targetInfos: CdpTargetInfo[] }>("Target.getTargets");
    return (res.targetInfos || []).filter((t) => t.type === "page");
  }

  async createTarget(url = "about:blank"): Promise<string> {
    const res = await this.send<{ targetId: string }>("Target.createTarget", { url });
    return res.targetId;
  }

  async closeTarget(targetId: string): Promise<boolean> {
    const res = await this.send<{ success: boolean }>("Target.closeTarget", { targetId });
    this.attaching.delete(targetId);
    const sessionId = this.targetToSession.get(targetId);
    if (sessionId) {
      this.targetToSession.delete(targetId);
      this.sessionToTarget.delete(sessionId);
      this.focusEmulatedSessions.delete(sessionId);
    }
    return Boolean(res.success);
  }

  async attachTarget(targetId: string): Promise<string> {
    const inflight = this.attaching.get(targetId);
    if (inflight) return await inflight;

    const existing = this.targetToSession.get(targetId);
    if (existing) return existing;

    const task = (async () => {
      const res = await this.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      const sessionId = res.sessionId;
      this.targetToSession.set(targetId, sessionId);
      this.sessionToTarget.set(sessionId, targetId);

      // Enable essential domains for this tab session
      const settled = await Promise.allSettled([
        this.send("Page.enable", {}, sessionId, 5000),
        this.send("DOM.enable", {}, sessionId, 5000),
        this.send("Runtime.enable", {}, sessionId, 5000),
        this.send("Accessibility.enable", {}, sessionId, 5000),
        this.send("Network.enable", {}, sessionId, 5000),
        this.send("Log.enable", {}, sessionId, 5000),
        // Critical on Wayland/Hyprland hidden special workspaces so CDP mouse/keyboard events
        // are delivered without stealing OS focus.
        this.send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId, 5000),
      ]);

      if (
        !this.isConnected ||
        this.targetToSession.get(targetId) !== sessionId ||
        this.sessionToTarget.get(sessionId) !== targetId
      ) {
        this.focusEmulatedSessions.delete(sessionId);
        throw new Error(`Target '${targetId}' detached or disconnected during attach`);
      }

      // Only cache focus emulation when the CDP call actually fulfilled (allows retry if it failed).
      if (settled[6].status === "fulfilled") {
        this.focusEmulatedSessions.add(sessionId);
      }

      return sessionId;
    })();

    this.attaching.set(targetId, task);
    try {
      return await task;
    } finally {
      if (this.attaching.get(targetId) === task) {
        this.attaching.delete(targetId);
      }
    }
  }

  /**
   * Ensure focus emulation is enabled for `sessionId` without sending redundant CDP calls once
   * it has succeeded for this live session. If a previous attempt failed, retries transparently.
   */
  async ensureFocusEmulation(sessionId: string): Promise<void> {
    if (this.focusEmulatedSessions.has(sessionId)) return;
    try {
      await this.send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId, 2000);
      if (this.sessionToTarget.has(sessionId)) {
        this.focusEmulatedSessions.add(sessionId);
      }
    } catch {}
  }

  getTargetIdForSession(sessionId: string): string | undefined {
    return this.sessionToTarget.get(sessionId);
  }

  private handleMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof msg.id === "number") {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error && typeof msg.error === "object") {
        const e = msg.error as { code?: number; message?: string; data?: string };
        pending.reject(
          new Error(`CDP ${pending.method} failed (${e.code ?? "?"}): ${e.message ?? "unknown"}${e.data ? ` — ${e.data}` : ""}`),
        );
      } else {
        pending.resolve((msg.result as Record<string, unknown>) || {});
      }
      return;
    }

    if (typeof msg.method === "string") {
      const params = (msg.params as Record<string, unknown>) || {};
      const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : undefined;

      if (msg.method === "Target.detachedFromTarget") {
        const detachedSession = typeof params.sessionId === "string" ? params.sessionId : undefined;
        const detachedTarget = typeof params.targetId === "string" ? params.targetId : undefined;
        if (detachedSession) {
          const tid = this.sessionToTarget.get(detachedSession);
          this.sessionToTarget.delete(detachedSession);
          this.focusEmulatedSessions.delete(detachedSession);
          if (tid) {
            this.targetToSession.delete(tid);
            this.attaching.delete(tid);
          }
        }
        if (detachedTarget) {
          const sid = this.targetToSession.get(detachedTarget);
          this.targetToSession.delete(detachedTarget);
          this.attaching.delete(detachedTarget);
          if (sid) {
            this.sessionToTarget.delete(sid);
            this.focusEmulatedSessions.delete(sid);
          }
        }
      } else if (msg.method === "Target.targetDestroyed") {
        const tid = typeof params.targetId === "string" ? params.targetId : undefined;
        if (tid) {
          const sid = this.targetToSession.get(tid);
          this.targetToSession.delete(tid);
          this.attaching.delete(tid);
          if (sid) {
            this.sessionToTarget.delete(sid);
            this.focusEmulatedSessions.delete(sid);
          }
        }
      }

      const event: CdpEvent = { method: msg.method, params, sessionId };
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch {}
      }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, call] of this.pending.entries()) {
      clearTimeout(call.timer);
      call.reject(err);
      this.pending.delete(id);
    }
  }
}
