import type { CdpClient, CdpEvent } from "./cdp.ts";
import type { TelemetryEntry } from "../shared/protocol.ts";

const MAX_ENTRIES_PER_TAB = 200;

export class TelemetryStore {
  private byTarget = new Map<string, TelemetryEntry[]>();
  private inflightUrls = new Map<string, string>();
  private targetsByClient = new WeakMap<CdpClient, Set<string>>();

  attachClient(cdp: CdpClient): () => void {
    const offEvent = cdp.onEvent((event) => this.handleEvent(cdp, event));
    const offClose = cdp.onClose(() => this.clearClient(cdp));
    return () => {
      offEvent();
      offClose();
      this.clearClient(cdp);
    };
  }

  private trackTarget(cdp: CdpClient, targetId: string): void {
    let targets = this.targetsByClient.get(cdp);
    if (!targets) {
      targets = new Set();
      this.targetsByClient.set(cdp, targets);
    }
    targets.add(targetId);
  }

  private clearInflightForTarget(targetId: string): void {
    const prefix = `${targetId}:`;
    for (const key of [...this.inflightUrls.keys()]) {
      if (key.startsWith(prefix)) {
        this.inflightUrls.delete(key);
      }
    }
  }

  clearClient(cdp: CdpClient): void {
    const targets = this.targetsByClient.get(cdp);
    if (!targets) return;
    for (const targetId of targets) {
      this.byTarget.delete(targetId);
      this.clearInflightForTarget(targetId);
    }
    targets.clear();
    this.targetsByClient.delete(cdp);
  }

  private push(targetId: string, entry: TelemetryEntry): void {
    let list = this.byTarget.get(targetId);
    if (!list) {
      list = [];
      this.byTarget.set(targetId, list);
    }
    list.push(entry);
    if (list.length > MAX_ENTRIES_PER_TAB) {
      list.splice(0, list.length - MAX_ENTRIES_PER_TAB);
    }
  }

  private handleEvent(cdp: CdpClient, event: CdpEvent): void {
    if (event.method === "Target.targetDestroyed") {
      const tid = typeof event.params.targetId === "string" ? event.params.targetId : undefined;
      if (tid) {
        this.byTarget.delete(tid);
        this.clearInflightForTarget(tid);
        this.targetsByClient.get(cdp)?.delete(tid);
      }
      return;
    }

    if (!event.sessionId) return;
    const targetId = cdp.getTargetIdForSession(event.sessionId);
    if (!targetId) return;
    this.trackTarget(cdp, targetId);

    const now = Date.now();

    if (event.method === "Runtime.consoleAPICalled") {
      const level = String(event.params.type || "log");
      const args = Array.isArray(event.params.args) ? event.params.args : [];
      const text = args
        .map((a: Record<string, unknown>) => {
          if (typeof a.value === "string") return a.value;
          if (a.value !== undefined) return JSON.stringify(a.value);
          if (typeof a.description === "string") return a.description;
          return String(a.type ?? "");
        })
        .join(" ")
        .slice(0, 1000);
      this.push(targetId, { kind: "console", level, text, ts: now });
    } else if (event.method === "Runtime.exceptionThrown") {
      const details = (event.params.exceptionDetails || {}) as Record<string, unknown>;
      const exception = (details.exception || {}) as Record<string, unknown>;
      const text = String(exception.description || details.text || "Uncaught exception").slice(0, 1000);
      const url = typeof details.url === "string" ? details.url : undefined;
      this.push(targetId, { kind: "exception", level: "error", text, url, ts: now });
    } else if (event.method === "Log.entryAdded") {
      const entry = (event.params.entry || {}) as Record<string, unknown>;
      this.push(targetId, {
        kind: "console",
        level: String(entry.level || "info"),
        text: String(entry.text || "").slice(0, 1000),
        url: typeof entry.url === "string" ? entry.url : undefined,
        ts: now,
      });
    } else if (event.method === "Network.requestWillBeSent") {
      const reqId = typeof event.params.requestId === "string" ? event.params.requestId : undefined;
      const req = (event.params.request || {}) as Record<string, unknown>;
      if (reqId && typeof req.url === "string") {
        this.inflightUrls.set(`${targetId}:${reqId}`, req.url);
        if (this.inflightUrls.size > 1000) {
          const firstKey = this.inflightUrls.keys().next().value;
          if (firstKey) this.inflightUrls.delete(firstKey);
        }
      }
    } else if (event.method === "Network.responseReceived") {
      const reqId = typeof event.params.requestId === "string" ? event.params.requestId : undefined;
      const res = (event.params.response || {}) as Record<string, unknown>;
      const status = typeof res.status === "number" ? res.status : 0;
      if (reqId) this.inflightUrls.delete(`${targetId}:${reqId}`);
      if (status >= 400) {
        this.push(targetId, {
          kind: "network",
          level: status >= 500 ? "error" : "warning",
          status,
          url: typeof res.url === "string" ? res.url : undefined,
          text: `HTTP ${status} ${String(res.statusText || "")}`.trim(),
          ts: now,
        });
      }
    } else if (event.method === "Network.loadingFailed") {
      const reqId = typeof event.params.requestId === "string" ? event.params.requestId : undefined;
      const key = reqId ? `${targetId}:${reqId}` : "";
      const url = key ? this.inflightUrls.get(key) : undefined;
      if (key) this.inflightUrls.delete(key);
      if (event.params.canceled) return;
      this.push(targetId, {
        kind: "network",
        level: "error",
        url,
        text: String(event.params.errorText || "Network request failed"),
        ts: now,
      });
    }
  }

  getEntries(
    targetId: string,
    opts: { kind?: TelemetryEntry["kind"]; onlyErrors?: boolean; limit?: number } = {},
  ): TelemetryEntry[] {
    const all = this.byTarget.get(targetId) || [];
    let filtered = all;
    if (opts.kind) {
      filtered = filtered.filter((e) => e.kind === opts.kind);
    }
    if (opts.onlyErrors) {
      filtered = filtered.filter(
        (e) => e.kind === "exception" || e.level === "error" || (e.status !== undefined && e.status >= 400),
      );
    }
    const limit = opts.limit ?? 50;
    if (limit <= 0) return [];
    return filtered.slice(-limit);
  }

  clear(targetId: string): void {
    this.byTarget.delete(targetId);
  }
}
