import type { CdpClient, CdpTargetInfo } from "../browser/cdp.ts";
import { DeskError } from "../shared/errors.ts";
import type { BrowserMode, TabInfo } from "../shared/protocol.ts";

export const MAX_TAB_REF_CACHE = 4096;

export interface ManagedTab {
  tabId: string;
  targetId: string;
  mode: BrowserMode;
  space: string;
  url: string;
  title: string;
  snapshotId: number;
  nextRefNum: number;
  refs: Map<string, number>;
  backendToRef: Map<number, string>;
}

// Owner of targets the daemon did not create (the user's own tabs, Chrome's initial tab, placeholders).
// Agent Spaces may only claim untouched about:blank tabs from this pool; clients cannot use it as a Space name.
export const UNOWNED_SPACE = "human";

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

  /** Mark a Space as used now (no-op if it does not exist). */
  touch(mode: BrowserMode, space: string): void {
    const rec = this.spaces.get(this.spaceKey(mode, space));
    if (rec) rec.lastUsedAt = Date.now();
  }

  /** Agent Spaces not used for at least idleMs. */
  getIdleSpaces(idleMs: number, now = Date.now()): Array<{ mode: BrowserMode; name: string }> {
    const out: Array<{ mode: BrowserMode; name: string }> = [];
    for (const sp of this.spaces.values()) {
      if (sp.name !== UNOWNED_SPACE && now - sp.lastUsedAt >= idleMs) {
        out.push({ mode: sp.mode, name: sp.name });
      }
    }
    return out;
  }

  hasSpace(mode: BrowserMode, space: string): boolean {
    return this.spaces.has(this.spaceKey(mode, space));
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
                this.clearTabRefs(tab);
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
              this.clearTabRefs(tab);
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
      // A concurrent syncTargets may have filed a target we just created as unowned; take it back.
      if (existing.space === UNOWNED_SPACE && space !== UNOWNED_SPACE) {
        return this.claimTabForSpace(existing.tabId, space, setActive);
      }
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
      nextRefNum: 1,
      refs: new Map(),
      backendToRef: new Map(),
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

    // Register unknown live tabs: popups inherit their opener's Space, everything else is unowned.
    for (const target of liveTargets) {
      const existingId = this.tabIdByTarget.get(target.targetId);
      if (existingId) {
        const tab = this.tabsById.get(existingId)!;
        tab.url = target.url;
        tab.title = target.title;
      } else {
        const openerTabId = target.openerId ? this.tabIdByTarget.get(target.openerId) : undefined;
        const opener = openerTabId ? this.tabsById.get(openerTabId) : undefined;
        const owner = opener && opener.mode === mode ? opener.space : UNOWNED_SPACE;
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
      this.pickNextActive(sp);
    }
  }

  private pickNextActive(sp: SpaceRecord): void {
    const next = [...this.tabsById.values()].find((t) => t.mode === sp.mode && t.space === sp.name);
    sp.activeTabId = next ? next.tabId : null;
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
      throw new DeskError("TAB_NOT_FOUND", `Tab '${tabId}' not found in mode '${mode}'`);
    }
    if (!allowForeign && tab.space !== space && tab.space !== UNOWNED_SPACE) {
      throw new DeskError(
        "TAB_OWNED_BY_OTHER_SPACE",
        `Tab '${tabId}' belongs to space '${tab.space}', not '${space}'. Pass allowForeign=true or specify space='${tab.space}'.`,
      );
    }
    const sp = this.ensureSpace(mode, space);
    sp.activeTabId = tabId;
    return tab;
  }

  claimTabForSpace(tabId: string, space: string, setActive = true): ManagedTab {
    const tab = this.tabsById.get(tabId);
    if (!tab) throw new DeskError("TAB_NOT_FOUND", `Tab '${tabId}' not found`);
    const prevSpace = tab.space;
    tab.space = space;
    // The previous owner must not keep driving this tab through its activeTabId.
    const prev = this.spaces.get(this.spaceKey(tab.mode, prevSpace));
    if (prevSpace !== space && prev?.activeTabId === tabId) {
      this.pickNextActive(prev);
    }
    const sp = this.ensureSpace(tab.mode, space);
    if (setActive || !sp.activeTabId) sp.activeTabId = tabId;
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

  private clearTabRefs(tab: ManagedTab): void {
    tab.refs.clear();
    tab.backendToRef.clear();
  }

  clearRefs(tabId: string): void {
    const tab = this.tabsById.get(tabId);
    if (tab) this.clearTabRefs(tab);
  }

  /**
   * Stable per-tab ref allocation: the same DOM node keeps its @eN across snapshots on the
   * same document, and monotonic numbering ensures a stale ref never collides with a new element.
   */
  allocateRef(tabId: string, backendNodeId: number): string {
    const tab = this.tabsById.get(tabId);
    if (!tab) throw new DeskError("TAB_NOT_FOUND", `Tab '${tabId}' not found`);
    const existing = tab.backendToRef.get(backendNodeId);
    if (existing) return existing;
    const ref = `@e${tab.nextRefNum++}`;
    tab.backendToRef.set(backendNodeId, ref);
    tab.refs.set(ref, backendNodeId);
    return ref;
  }

  storeSnapshotRefs(tabId: string, refs: Map<string, number>): number {
    const tab = this.tabsById.get(tabId);
    if (!tab) throw new DeskError("TAB_NOT_FOUND", `Tab '${tabId}' not found`);
    tab.snapshotId += 1;
    for (const [ref, backendNodeId] of refs.entries()) {
      const prevBackend = tab.refs.get(ref);
      if (prevBackend !== backendNodeId) {
        if (prevBackend !== undefined && tab.backendToRef.get(prevBackend) === ref) {
          tab.backendToRef.delete(prevBackend);
        }
        tab.refs.set(ref, backendNodeId);
      }
      if (tab.backendToRef.get(backendNodeId) !== ref) {
        tab.backendToRef.set(backendNodeId, ref);
      }
    }
    // Bound per-tab ref cache growth on long-lived SPAs with churning DOM nodes.
    if (tab.refs.size > MAX_TAB_REF_CACHE) {
      for (const [ref, backendNodeId] of [...tab.refs.entries()]) {
        if (!refs.has(ref)) {
          tab.refs.delete(ref);
          if (tab.backendToRef.get(backendNodeId) === ref) {
            tab.backendToRef.delete(backendNodeId);
          }
        }
      }
    }
    return tab.snapshotId;
  }

  resolveRef(tabId: string, ref: string): number | undefined {
    const tab = this.tabsById.get(tabId);
    if (!tab) return undefined;
    const normalized = ref.startsWith("@") ? ref : `@${ref}`;
    return tab.refs.get(normalized);
  }
}
