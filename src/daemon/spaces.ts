import type { CdpClient, CdpTargetInfo } from "../browser/cdp.ts";
import type { BrowserMode, TabInfo } from "../shared/protocol.ts";

interface ManagedTab {
  tabId: string;
  targetId: string;
  mode: BrowserMode;
  space: string;
  url: string;
  title: string;
  snapshotId: number;
  refs: Map<string, number>;
}

interface SpaceRecord {
  name: string;
  mode: BrowserMode;
  activeTabId: string | null;
  createdAt: number;
  lastUsedAt: number;
}

export class SpaceManager {
  private nextTabNum = 1;
  private tabsById = new Map<string, ManagedTab>();
  private tabIdByTarget = new Map<string, string>();
  private spaces = new Map<string, SpaceRecord>();

  private spaceKey(mode: BrowserMode, space: string): string {
    return `${mode}:${space}`;
  }

  ensureSpace(mode: BrowserMode, space: string): SpaceRecord {
    const key = this.spaceKey(mode, space);
    let rec = this.spaces.get(key);
    if (!rec) {
      rec = {
        name: space,
        mode,
        activeTabId: null,
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
      };
      this.spaces.set(key, rec);
    } else {
      rec.lastUsedAt = Date.now();
    }
    return rec;
  }

  bindCdpEvents(mode: BrowserMode, cdp: CdpClient): void {
    cdp.onEvent((ev) => {
      if (ev.method === "Target.targetDestroyed") {
        const targetId = typeof ev.params.targetId === "string" ? ev.params.targetId : "";
        if (targetId) this.forgetTarget(targetId);
      } else if (ev.method === "Target.targetInfoChanged") {
        const info = ev.params.targetInfo as CdpTargetInfo | undefined;
        if (info && info.type === "page") {
          const tabId = this.tabIdByTarget.get(info.targetId);
          if (tabId) {
            const tab = this.tabsById.get(tabId);
            if (tab) {
              if (tab.url !== info.url) {
                tab.refs.clear();
              }
              tab.url = info.url;
              tab.title = info.title;
            }
          }
        }
      } else if (ev.method === "Page.frameNavigated" && ev.sessionId) {
        const frame = ev.params.frame as { parentId?: string; url?: string } | undefined;
        if (!frame?.parentId) {
          const targetId = cdp.getTargetIdForSession(ev.sessionId);
          if (targetId) {
            const tabId = this.tabIdByTarget.get(targetId);
            const tab = tabId ? this.tabsById.get(tabId) : undefined;
            if (tab) {
              tab.refs.clear();
              if (frame?.url) tab.url = frame.url;
            }
          }
        }
      }
    });
  }

  registerTarget(
    mode: BrowserMode,
    space: string,
    target: { targetId: string; url?: string; title?: string },
    setActive = true,
  ): ManagedTab {
    const existingId = this.tabIdByTarget.get(target.targetId);
    if (existingId) {
      const existing = this.tabsById.get(existingId)!;
      if (target.url !== undefined) existing.url = target.url;
      if (target.title !== undefined) existing.title = target.title;
      return existing;
    }

    const tabId = `t${this.nextTabNum++}`;
    const tab: ManagedTab = {
      tabId,
      targetId: target.targetId,
      mode,
      space,
      url: target.url || "about:blank",
      title: target.title || "",
      snapshotId: 0,
      refs: new Map(),
    };
    this.tabsById.set(tabId, tab);
    this.tabIdByTarget.set(target.targetId, tabId);

    const sp = this.ensureSpace(mode, space);
    if (setActive || !sp.activeTabId) {
      sp.activeTabId = tabId;
    }
    return tab;
  }

  syncTargets(mode: BrowserMode, liveTargets: CdpTargetInfo[]): void {
    const liveIds = new Set(liveTargets.map((t) => t.targetId));

    // Prune dead targets for this mode
    for (const tab of [...this.tabsById.values()]) {
      if (tab.mode === mode && !liveIds.has(tab.targetId)) {
        this.forgetTarget(tab.targetId);
      }
    }

    // Register unknown live tabs as owned by "human" (in workspace) or "default" (ephemeral)
    for (const target of liveTargets) {
      const existingId = this.tabIdByTarget.get(target.targetId);
      if (existingId) {
        const tab = this.tabsById.get(existingId)!;
        tab.url = target.url;
        tab.title = target.title;
      } else {
        const owner = mode === "workspace" ? "human" : "default";
        this.registerTarget(mode, owner, target, false);
      }
    }
  }

  forgetTarget(targetId: string): void {
    const tabId = this.tabIdByTarget.get(targetId);
    if (!tabId) return;
    const tab = this.tabsById.get(tabId);
    this.tabIdByTarget.delete(targetId);
    this.tabsById.delete(tabId);
    if (!tab) return;

    const sp = this.spaces.get(this.spaceKey(tab.mode, tab.space));
    if (sp && sp.activeTabId === tabId) {
      const next = [...this.tabsById.values()].find(
        (t) => t.mode === tab.mode && t.space === tab.space,
      );
      sp.activeTabId = next ? next.tabId : null;
    }
  }

  getTab(tabId: string): ManagedTab | undefined {
    return this.tabsById.get(tabId);
  }

  getActiveTab(mode: BrowserMode, space: string): ManagedTab | undefined {
    const sp = this.spaces.get(this.spaceKey(mode, space));
    if (sp?.activeTabId) {
      const tab = this.tabsById.get(sp.activeTabId);
      if (tab) return tab;
    }
    const fallback = [...this.tabsById.values()].find(
      (t) => t.mode === mode && t.space === space,
    );
    if (fallback && sp) {
      sp.activeTabId = fallback.tabId;
    }
    return fallback;
  }

  setActiveTab(mode: BrowserMode, space: string, tabId: string, allowForeign = false): ManagedTab {
    const tab = this.tabsById.get(tabId);
    if (!tab || tab.mode !== mode) {
      throw new Error(`Tab '${tabId}' not found in mode '${mode}'`);
    }
    if (!allowForeign && tab.space !== space && tab.space !== "human") {
      throw new Error(
        `Tab '${tabId}' belongs to space '${tab.space}', not '${space}'. Pass allowForeign=true or specify space='${tab.space}'.`,
      );
    }
    const sp = this.ensureSpace(mode, space);
    sp.activeTabId = tabId;
    return tab;
  }

  claimTabForSpace(tabId: string, space: string): ManagedTab {
    const tab = this.tabsById.get(tabId);
    if (!tab) throw new Error(`Tab '${tabId}' not found`);
    tab.space = space;
    const sp = this.ensureSpace(tab.mode, space);
    sp.activeTabId = tabId;
    return tab;
  }

  listTabs(mode: BrowserMode, space?: string, includeAll = false): TabInfo[] {
    const list: TabInfo[] = [];
    for (const tab of this.tabsById.values()) {
      if (tab.mode !== mode) continue;
      if (!includeAll && space && tab.space !== space) continue;
      const sp = this.spaces.get(this.spaceKey(tab.mode, tab.space));
      list.push({
        tabId: tab.tabId,
        targetId: tab.targetId,
        mode: tab.mode,
        space: tab.space,
        url: tab.url,
        title: tab.title,
        activeInSpace: sp?.activeTabId === tab.tabId,
      });
    }
    return list;
  }

  listSpaces(): Array<{ name: string; mode: BrowserMode; tabCount: number; activeTabId: string | null }> {
    const out: Array<{ name: string; mode: BrowserMode; tabCount: number; activeTabId: string | null }> = [];
    for (const sp of this.spaces.values()) {
      const tabCount = [...this.tabsById.values()].filter(
        (t) => t.mode === sp.mode && t.space === sp.name,
      ).length;
      out.push({
        name: sp.name,
        mode: sp.mode,
        tabCount,
        activeTabId: sp.activeTabId,
      });
    }
    return out;
  }

  getSpaceTabs(mode: BrowserMode, space: string): ManagedTab[] {
    return [...this.tabsById.values()].filter((t) => t.mode === mode && t.space === space);
  }

  deleteSpaceRecord(mode: BrowserMode, space: string): void {
    this.spaces.delete(this.spaceKey(mode, space));
  }

  clearMode(mode: BrowserMode): void {
    for (const tab of [...this.tabsById.values()]) {
      if (tab.mode === mode) {
        this.tabIdByTarget.delete(tab.targetId);
        this.tabsById.delete(tab.tabId);
      }
    }
    for (const [key, sp] of [...this.spaces.entries()]) {
      if (sp.mode === mode) this.spaces.delete(key);
    }
  }

  storeSnapshotRefs(tabId: string, refs: Map<string, number>): number {
    const tab = this.tabsById.get(tabId);
    if (!tab) throw new Error(`Tab '${tabId}' not found`);
    tab.snapshotId += 1;
    tab.refs = refs;
    return tab.snapshotId;
  }

  resolveRef(tabId: string, ref: string): number | undefined {
    const tab = this.tabsById.get(tabId);
    if (!tab) return undefined;
    const normalized = ref.startsWith("@") ? ref : `@${ref}`;
    return tab.refs.get(normalized);
  }
}
