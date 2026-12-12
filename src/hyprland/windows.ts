import type { DeskConfig } from "../shared/config.ts";
import type { ActionOutcome, WindowInfo, WindowOrigin } from "../shared/protocol.ts";
import { DeskError } from "../shared/errors.ts";
import { sleep, throwIfAborted } from "../shared/util.ts";
import { UNOWNED_SPACE } from "../daemon/spaces.ts";
import { defaultDesktopExec, luaQuote, type DesktopExec } from "./exec.ts";
import { HyprEventWakeup } from "./hypr-ipc.ts";
import {
  computeAgentWindowState,
  type AgentWindowState,
  type HyprMonitorSummary,
} from "./workspace.ts";
import {
  defaultAtspiRunner,
  normalizeUiRef,
  toAtspiWindowSpec,
  type AtspiRefEntry,
  type AtspiRefTarget,
  type AtspiRunner,
  type AtspiWaitQueryResponse,
} from "./atspi.ts";
import {
  BROWSER_WINDOW_SPACE,
  encodeSpaceHex,
  getScopeActiveState,
  launchDesktopApp,
  listActiveAgentScopes,
  parseUnitFromCgroup,
  stopScopeUnit,
  stopScopeUnits,
  type LaunchDesktopAppOptions,
} from "./launcher.ts";
import { WindowUiRefRegistry } from "./ui-refs.ts";

export { BROWSER_WINDOW_SPACE, encodeSpaceHex, parseUnitFromCgroup };

// Never allow automated mutations against lock-screen or privilege-escalation prompts.
const PROTECTED_SYSTEM_CLASS_RE =
  /^(hyprlock|hyprpolkitagent|polkit-gnome-authentication-agent-1|lxqt-policykit-agent|gcr-prompter|pinentry.*)$/i;

interface HyprClientRaw {
  address: string;
  stableId?: string;
  mapped?: boolean;
  hidden?: boolean;
  visible?: boolean;
  at?: [number, number];
  size?: [number, number];
  workspace?: { id?: number; name?: string };
  floating?: boolean;
  fullscreen?: number;
  class?: string;
  initialClass?: string;
  title?: string;
  pid?: number;
  xwayland?: boolean;
  tags?: string[];
}

interface ManagedWindow {
  winId: string;
  stableId: string;
  address: string;
  pid: number;
  space: string;
  origin: WindowOrigin;
  unit?: string;
  class: string;
  initialClass: string;
  title: string;
  workspace: string;
  floating: boolean;
  fullscreen: number;
  xwayland: boolean;
  visible: boolean;
  focused: boolean;
  at: [number, number];
  size: [number, number];
  tags: string[];
}

interface DesktopSpaceRecord {
  name: string;
  activeWinId: string | null;
  createdAt: number;
  lastUsedAt: number;
  units: Set<string>;
}

function hasAgentDeskTag(tags: string[]): boolean {
  return tags.some((t) => t === "agent-desk" || t === "agent-desk*");
}

export class DesktopWindowManager {
  private readonly config: DeskConfig;
  private exec: DesktopExec;
  private atspi: AtspiRunner;
  private nextWinNum = 1;
  private readonly windowsById = new Map<string, ManagedWindow>();
  private readonly winIdByStableId = new Map<string, string>();
  private readonly spaces = new Map<string, DesktopSpaceRecord>();
  private readonly uiRefRegistry = new WindowUiRefRegistry();
  private readonly eventWakeup = new HyprEventWakeup();
  private syncChain: Promise<void> = Promise.resolve();
  private initialSyncDone = false;
  private scopesRecovered = false;

  constructor(
    config: DeskConfig,
    exec: DesktopExec = defaultDesktopExec,
    atspi: AtspiRunner = defaultAtspiRunner,
  ) {
    this.config = config;
    this.exec = exec;
    this.atspi = atspi;
  }

  setExec(exec: DesktopExec): void {
    this.exec = exec;
  }

  getExec(): DesktopExec {
    return this.exec;
  }

  setAtspiRunner(atspi: AtspiRunner): void {
    this.atspi = atspi;
  }

  getAtspiRunner(): AtspiRunner {
    return this.atspi;
  }

  dispose(): void {
    this.eventWakeup.close();
  }

  private beginEventWakeup() {
    if (this.exec !== defaultDesktopExec || !process.env.HYPRLAND_INSTANCE_SIGNATURE) {
      return undefined;
    }
    return this.eventWakeup.beginWindowWait();
  }

  ensureSpace(space: string): DesktopSpaceRecord {
    let rec = this.spaces.get(space);
    if (!rec) {
      rec = {
        name: space,
        activeWinId: null,
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
        units: new Set(),
      };
      this.spaces.set(space, rec);
    } else {
      rec.lastUsedAt = Date.now();
    }
    return rec;
  }

  touch(space: string): void {
    const rec = this.spaces.get(space);
    if (rec) rec.lastUsedAt = Date.now();
  }

  hasSpace(space: string): boolean {
    return this.spaces.has(space);
  }

  getIdleSpaces(idleMs: number, now = Date.now()): string[] {
    const out: string[] = [];
    for (const sp of this.spaces.values()) {
      if (
        sp.name !== UNOWNED_SPACE &&
        sp.name !== BROWSER_WINDOW_SPACE &&
        now - sp.lastUsedAt >= idleMs
      ) {
        out.push(sp.name);
      }
    }
    return out;
  }

  listSpaces(): Array<{ name: string; windowCount: number; activeWinId: string | null }> {
    const out: Array<{ name: string; windowCount: number; activeWinId: string | null }> = [];
    for (const sp of this.spaces.values()) {
      if (sp.name === UNOWNED_SPACE || sp.name === BROWSER_WINDOW_SPACE) continue;
      const windowCount = [...this.windowsById.values()].filter((w) => w.space === sp.name).length;
      out.push({
        name: sp.name,
        windowCount,
        activeWinId: sp.activeWinId,
      });
    }
    return out;
  }

  private pickNextActive(sp: DesktopSpaceRecord): void {
    const candidates = [...this.windowsById.values()].filter((w) => w.space === sp.name);
    sp.activeWinId = candidates.length > 0 ? candidates[candidates.length - 1].winId : null;
  }

  private toWindowInfo(win: ManagedWindow): WindowInfo {
    const sp = this.spaces.get(win.space);
    return {
      winId: win.winId,
      stableId: win.stableId,
      address: win.address,
      pid: win.pid,
      space: win.space,
      origin: win.origin,
      ...(win.unit ? { unit: win.unit } : {}),
      class: win.class,
      initialClass: win.initialClass,
      title: win.title,
      workspace: win.workspace,
      floating: win.floating,
      fullscreen: win.fullscreen,
      xwayland: win.xwayland,
      visible: win.visible,
      focused: win.focused,
      at: [win.at[0], win.at[1]],
      size: [win.size[0], win.size[1]],
      tags: [...win.tags],
      activeInSpace: sp?.activeWinId === win.winId,
    };
  }

  private async recoverActiveScopes(): Promise<void> {
    const res = await listActiveAgentScopes(this.exec);
    if (!res.ok) return;
    for (const { space, unit } of res.scopes) {
      const sp = this.ensureSpace(space);
      sp.units.add(unit);
    }
    this.scopesRecovered = true;
  }

  private async stopUnitAndReleaseIfStopped(unit: string, sp?: DesktopSpaceRecord): Promise<void> {
    if (await stopScopeUnit(this.exec, unit)) {
      sp?.units.delete(unit);
    }
  }

  /** Serialized so concurrent sync callers can never apply an older snapshot over a newer one. */
  async syncWindows(opts: { requireHyprland?: boolean } = {}): Promise<void> {
    const requireHyprland = Boolean(opts.requireHyprland);
    const next = this.syncChain.catch(() => {}).then(async () => {
      await this.doSyncWindows(requireHyprland, false);
    });
    this.syncChain = next;
    await next;
  }

  /**
   * Serialized on `syncChain`: fetches clients, activewindow, and monitors in a single read-only
   * Hyprland BATCH (when available), updates window state, and returns AgentWindowState from the
   * same snapshot so `status` does not query Hyprland twice.
   */
  async syncWindowsAndGetAgentState(
    chromeClass: string,
    hyprWorkspace: string,
  ): Promise<AgentWindowState> {
    let result: AgentWindowState = {
      hyprlandAvailable: false,
      windowOpen: false,
      humanFocused: false,
      specialVisible: false,
    };
    const next = this.syncChain.catch(() => {}).then(async () => {
      const snap = await this.doSyncWindows(false, true);
      if (!snap.hyprlandAvailable) {
        result = {
          hyprlandAvailable: false,
          windowOpen: false,
          humanFocused: false,
          specialVisible: false,
        };
        return;
      }
      if (snap.clients && snap.active && snap.monitors) {
        result = computeAgentWindowState(
          chromeClass,
          hyprWorkspace,
          snap.clients,
          snap.active,
          snap.monitors,
        );
      } else {
        result = {
          hyprlandAvailable: true,
          windowOpen: false,
          humanFocused: false,
          specialVisible: false,
        };
      }
    });
    this.syncChain = next;
    await next;
    return result;
  }

  private async doSyncWindows(
    requireHyprland: boolean,
    includeMonitors: boolean,
  ): Promise<{
    hyprlandAvailable: boolean;
    clients?: HyprClientRaw[];
    active?: HyprClientRaw;
    monitors?: HyprMonitorSummary[];
  }> {
    if (this.exec === defaultDesktopExec) {
      if (!process.env.HYPRLAND_INSTANCE_SIGNATURE) {
        if (requireHyprland) {
          throw new DeskError("HYPRLAND_UNAVAILABLE", "Hyprland is not running in this session");
        }
        return { hyprlandAvailable: false };
      }
    } else if (!(await this.exec.isHyprlandAvailable())) {
      if (requireHyprland) {
        throw new DeskError("HYPRLAND_UNAVAILABLE", "Hyprland is not running in this session");
      }
      return { hyprlandAvailable: false };
    }

    const isInitialSync = !this.initialSyncDone;
    if (!this.scopesRecovered) {
      await this.recoverActiveScopes();
    }

    let clientsRaw: string;
    let activeRaw: string;
    let monitorsRaw: string | undefined;
    try {
      if (this.exec.batchHyprJson) {
        const cmds = includeMonitors
          ? (["j/clients", "j/activewindow", "j/monitors"] as const)
          : (["j/clients", "j/activewindow"] as const);
        const parts = await this.exec.batchHyprJson(cmds, { timeoutMs: 2500 });
        clientsRaw = parts[0];
        activeRaw = parts[1];
        monitorsRaw = includeMonitors ? parts[2] : undefined;
      } else if (includeMonitors) {
        const [clientsRes, activeRes, monitorsRes] = await Promise.all([
          this.exec.runFile("hyprctl", ["clients", "-j"], { timeoutMs: 2500 }),
          this.exec.runFile("hyprctl", ["activewindow", "-j"], { timeoutMs: 2500 }),
          this.exec.runFile("hyprctl", ["monitors", "-j"], { timeoutMs: 2500 }),
        ]);
        clientsRaw = clientsRes.stdout || "[]";
        activeRaw = activeRes.stdout || "{}";
        monitorsRaw = monitorsRes.stdout || "[]";
      } else {
        const [clientsRes, activeRes] = await Promise.all([
          this.exec.runFile("hyprctl", ["clients", "-j"], { timeoutMs: 2500 }),
          this.exec.runFile("hyprctl", ["activewindow", "-j"], { timeoutMs: 2500 }),
        ]);
        clientsRaw = clientsRes.stdout || "[]";
        activeRaw = activeRes.stdout || "{}";
      }
    } catch (err) {
      if (this.exec === defaultDesktopExec && !(await this.exec.isHyprlandAvailable())) {
        if (requireHyprland) {
          throw new DeskError("HYPRLAND_UNAVAILABLE", "Hyprland is not running in this session");
        }
        return { hyprlandAvailable: false };
      }
      throw err;
    }

    const allClients = JSON.parse(clientsRaw || "[]") as HyprClientRaw[];
    const clients = allClients.filter(
      (c) => c.mapped !== false && Boolean(c.address),
    );
    const active = JSON.parse(activeRaw || "{}") as HyprClientRaw;
    const monitors = monitorsRaw !== undefined ? (JSON.parse(monitorsRaw || "[]") as HyprMonitorSummary[]) : undefined;
    const activeStableId = active.stableId || (active.address ? `addr:${active.address}` : "");

    const liveStableIds = new Set<string>();
    const rehomeTargets: string[] = [];

    for (const c of clients) {
      const stableId = c.stableId || `addr:${c.address}`;
      liveStableIds.add(stableId);
      const pid = typeof c.pid === "number" ? c.pid : 0;
      const cls = c.class || "";
      const initialCls = c.initialClass || cls;
      const title = c.title || "";
      const workspace = c.workspace?.name || "";
      const floating = Boolean(c.floating);
      const fullscreen = typeof c.fullscreen === "number" ? c.fullscreen : 0;
      const xwayland = Boolean(c.xwayland);
      const visible = c.visible !== false && !c.hidden;
      const focused = Boolean(activeStableId && stableId === activeStableId);
      const at: [number, number] =
        Array.isArray(c.at) && c.at.length >= 2 ? [Number(c.at[0]) || 0, Number(c.at[1]) || 0] : [0, 0];
      const size: [number, number] =
        Array.isArray(c.size) && c.size.length >= 2
          ? [Number(c.size[0]) || 0, Number(c.size[1]) || 0]
          : [0, 0];
      const tags = Array.isArray(c.tags) ? c.tags.map(String) : [];

      const existingWinId = this.winIdByStableId.get(stableId);
      if (existingWinId) {
        const win = this.windowsById.get(existingWinId)!;
        win.address = c.address;
        win.pid = pid;
        win.class = cls;
        win.initialClass = initialCls;
        win.title = title;
        win.workspace = workspace;
        win.floating = floating;
        win.fullscreen = fullscreen;
        win.xwayland = xwayland;
        win.visible = visible;
        win.focused = focused;
        win.at = at;
        win.size = size;
        win.tags = tags;
        continue;
      }

      // Newly discovered window: classify once from Chrome class or systemd scope cgroup.
      let space = UNOWNED_SPACE;
      let origin: WindowOrigin = "unowned";
      let unit: string | undefined;

      if (cls === this.config.chromeClass || initialCls === this.config.chromeClass) {
        space = BROWSER_WINDOW_SPACE;
        origin = "browser";
      } else {
        const parsed = parseUnitFromCgroup(this.exec.readProcessCgroup(pid));
        if (parsed) {
          space = parsed.space;
          origin = "launched";
          unit = parsed.unit;
        }
      }

      const winId = `w${this.nextWinNum++}`;
      const win: ManagedWindow = {
        winId,
        stableId,
        address: c.address,
        pid,
        space,
        origin,
        ...(unit ? { unit } : {}),
        class: cls,
        initialClass: initialCls,
        title,
        workspace,
        floating,
        fullscreen,
        xwayland,
        visible,
        focused,
        at,
        size,
        tags,
      };
      this.windowsById.set(winId, win);
      this.winIdByStableId.set(stableId, winId);

      if (origin === "launched") {
        const sp = this.ensureSpace(space);
        if (unit) sp.units.add(unit);
        sp.activeWinId = winId;
        // One-time silent re-homing for secondary dialogs spawned after Hyprland's one-shot exec_cmd
        // rule was consumed. Skip during initial startup sync so a daemon restart never yanks back
        // a window the human deliberately dragged onto a normal workspace.
        if (!isInitialSync && (workspace !== this.config.hyprWorkspace || !hasAgentDeskTag(tags))) {
          rehomeTargets.push(c.address);
          win.workspace = this.config.hyprWorkspace;
        }
      }
    }

    // Mark initial sync complete only after pre-existing clients are safely registered.
    this.initialSyncDone = true;

    // Prune closed windows and drop finished systemd scopes from space tracking
    const maybeEndedUnits: Array<{ space: string; unit: string }> = [];
    for (const [winId, win] of [...this.windowsById.entries()]) {
      if (!liveStableIds.has(win.stableId)) {
        this.windowsById.delete(winId);
        this.winIdByStableId.delete(win.stableId);
        this.clearWindowUiRefs(winId);
        const sp = this.spaces.get(win.space);
        if (sp && sp.activeWinId === winId) {
          this.pickNextActive(sp);
        }
        if (win.origin === "launched" && win.unit) {
          maybeEndedUnits.push({ space: win.space, unit: win.unit });
        }
      }
    }

    for (const { space, unit } of maybeEndedUnits) {
      const sp = this.spaces.get(space);
      if (!sp || !sp.units.has(unit)) continue;
      const stillReferenced = [...this.windowsById.values()].some((w) => w.unit === unit);
      if (!stillReferenced && (await getScopeActiveState(this.exec, unit)) === "inactive") {
        sp.units.delete(unit);
      }
    }

    for (const addr of rehomeTargets) {
      const target = luaQuote(`address:${addr}`);
      const ws = luaQuote(this.config.hyprWorkspace);
      const lua = [
        `hl.dispatch(hl.dsp.window.tag({ tag = "+agent-desk", window = ${target} }))`,
        `hl.dispatch(hl.dsp.window.move({ workspace = ${ws}, follow = false, window = ${target} }))`,
      ].join("; ");
      await this.exec.runFile("hyprctl", ["eval", lua], { timeoutMs: 2000 }).catch(() => {});
    }

    return {
      hyprlandAvailable: true,
      clients: allClients,
      active,
      monitors,
    };
  }

  async listWindows(space: string, includeAll = false): Promise<WindowInfo[]> {
    await this.syncWindows();
    const out: WindowInfo[] = [];
    for (const win of this.windowsById.values()) {
      if (!includeAll && win.space !== space) continue;
      out.push(this.toWindowInfo(win));
    }
    return out;
  }

  private isBrowserWindow(win: ManagedWindow): boolean {
    return (
      win.origin === "browser" ||
      win.space === BROWSER_WINDOW_SPACE ||
      win.class === this.config.chromeClass ||
      win.initialClass === this.config.chromeClass
    );
  }

  private isProtectedSystemWindow(win: ManagedWindow): boolean {
    return (
      PROTECTED_SYSTEM_CLASS_RE.test(win.class) ||
      PROTECTED_SYSTEM_CLASS_RE.test(win.initialClass)
    );
  }

  private assertNotProtectedWindow(win: ManagedWindow): void {
    if (this.isBrowserWindow(win)) {
      throw new DeskError(
        "PROTECTED_BROWSER_WINDOW",
        `Window '${win.winId}' is Agent Chrome; use browser 'page.*' commands instead of 'desktop.*' so per-Space tab isolation stays intact`,
      );
    }
    if (this.isProtectedSystemWindow(win)) {
      throw new DeskError(
        "PROTECTED_WINDOW",
        `Refusing to automate or inspect protected system/authentication window '${win.class || win.title}'`,
      );
    }
  }

  private assertMutateAllowed(win: ManagedWindow, space: string, allowForeign: boolean): void {
    this.assertNotProtectedWindow(win);
    if (win.space === space) return;
    if (win.space === UNOWNED_SPACE) {
      if (!allowForeign) {
        throw new DeskError(
          "FOREIGN_WINDOW_DENIED",
          `Window '${win.winId}' (${win.class || win.title}) is a user window ('${UNOWNED_SPACE}'). Pass allowForeign=true / --allow-foreign to control it.`,
        );
      }
      return;
    }
    if (!allowForeign) {
      throw new DeskError(
        "WINDOW_OWNED_BY_OTHER_SPACE",
        `Window '${win.winId}' belongs to space '${win.space}', not '${space}'. Pass allowForeign=true / --allow-foreign or switch space.`,
      );
    }
  }

  private assertReadAllowed(win: ManagedWindow, space: string, allowForeign: boolean): void {
    this.assertNotProtectedWindow(win);
    if (win.space === space || win.space === UNOWNED_SPACE) {
      return;
    }
    if (!allowForeign) {
      throw new DeskError(
        "WINDOW_OWNED_BY_OTHER_SPACE",
        `Window '${win.winId}' belongs to space '${win.space}', not '${space}'`,
      );
    }
  }

  allocateUiRef(winId: string, nodeKey: string): string {
    return this.uiRefRegistry.allocateUiRef(winId, nodeKey);
  }

  storeWindowSnapshotRefs(winId: string, refTargets: Map<string, AtspiRefTarget>): number {
    const win = this.windowsById.get(winId);
    if (!win) {
      throw new DeskError("WINDOW_NOT_FOUND", `Window '${winId}' not found`);
    }
    return this.uiRefRegistry.storeWindowSnapshotRefs(winId, win.stableId, refTargets);
  }

  clearWindowUiRefs(winId: string): void {
    this.uiRefRegistry.clearWindowUiRefs(winId);
  }

  getAtspiMatchContext(win: Pick<WindowInfo, "winId" | "pid" | "unit">): {
    siblings: WindowInfo[];
    otherManagedPids: number[];
  } {
    const siblings: WindowInfo[] = [];
    const siblingIds = new Set<string>([win.winId]);
    for (const w of this.windowsById.values()) {
      if (w.winId === win.winId) continue;
      const samePid = win.pid > 0 && w.pid === win.pid;
      const sameUnit = Boolean(win.unit && w.unit === win.unit);
      if (samePid || sameUnit) {
        siblings.push(this.toWindowInfo(w));
        siblingIds.add(w.winId);
      }
    }

    const otherPids = new Set<number>();
    for (const w of this.windowsById.values()) {
      if (!siblingIds.has(w.winId) && w.pid > 0 && w.pid !== win.pid) {
        otherPids.add(w.pid);
      }
    }

    return {
      siblings,
      otherManagedPids: [...otherPids],
    };
  }

  private resolveSyncedWindow(
    space: string,
    opts: { winId?: string; forMutation: boolean; allowForeign?: boolean },
  ): WindowInfo {
    this.touch(space);

    let win: ManagedWindow | undefined;
    if (opts.winId) {
      win = this.windowsById.get(opts.winId);
      if (!win) {
        throw new DeskError("WINDOW_NOT_FOUND", `Window '${opts.winId}' not found`);
      }
    } else {
      const sp = this.spaces.get(space);
      if (sp?.activeWinId) {
        win = this.windowsById.get(sp.activeWinId);
      }
      if (!win) {
        const owned = [...this.windowsById.values()].filter((w) => w.space === space);
        win = owned.length > 0 ? owned[owned.length - 1] : undefined;
        if (win && sp) sp.activeWinId = win.winId;
      }
      if (!win) {
        throw new DeskError(
          "NO_ACTIVE_WINDOW",
          `Space '${space}' has no active desktop window. Launch an app or pass winId.`,
        );
      }
    }

    if (opts.forMutation) {
      this.assertMutateAllowed(win, space, Boolean(opts.allowForeign));
    } else {
      this.assertReadAllowed(win, space, Boolean(opts.allowForeign));
    }

    return this.toWindowInfo(win);
  }

  async resolveAtspiActionTarget(
    space: string,
    opts: { winId?: string; ref: unknown; allowForeign?: boolean },
  ): Promise<{ win: WindowInfo; ref: string; entry?: AtspiRefEntry }> {
    const ref = normalizeUiRef(opts.ref);
    await this.syncWindows({ requireHyprland: true });

    if (opts.winId) {
      const win = this.resolveSyncedWindow(space, {
        winId: opts.winId,
        forMutation: true,
        allowForeign: opts.allowForeign,
      });
      const entry = this.uiRefRegistry.getEntry(ref);
      if (!entry || entry.winId !== win.winId || entry.stableId !== win.stableId) {
        return { win, ref, entry: undefined };
      }
      return { win, ref, entry };
    }

    const entry = this.uiRefRegistry.getEntry(ref);
    if (entry && this.windowsById.has(entry.winId)) {
      const win = this.resolveSyncedWindow(space, {
        winId: entry.winId,
        forMutation: true,
        allowForeign: opts.allowForeign,
      });
      if (entry.stableId !== win.stableId) {
        return { win, ref, entry: undefined };
      }
      return { win, ref, entry };
    }

    const win = this.resolveSyncedWindow(space, {
      forMutation: true,
      allowForeign: opts.allowForeign,
    });
    return { win, ref, entry: undefined };
  }

  async resolveTargetWindow(
    space: string,
    opts: { winId?: string; forMutation: boolean; allowForeign?: boolean },
  ): Promise<WindowInfo> {
    await this.syncWindows({ requireHyprland: true });
    return this.resolveSyncedWindow(space, opts);
  }

  async useWindow(
    space: string,
    winId: string,
    opts: { claim?: boolean; allowForeign?: boolean } = {},
  ): Promise<WindowInfo> {
    if (!winId) throw new DeskError("INVALID_PARAMS", "Missing 'winId'");
    await this.syncWindows();
    const win = this.windowsById.get(winId);
    if (!win) {
      throw new DeskError("WINDOW_NOT_FOUND", `Window '${winId}' not found`);
    }

    const allowForeign = Boolean(opts.allowForeign);
    if (opts.claim) {
      if (win.space !== space && win.space !== UNOWNED_SPACE) {
        if (win.origin === "browser" || win.space === BROWSER_WINDOW_SPACE) {
          throw new DeskError(
            "PROTECTED_BROWSER_WINDOW",
            `Window '${win.winId}' is Agent Chrome and cannot be claimed as a desktop window`,
          );
        }
        throw new DeskError(
          "WINDOW_OWNED_BY_OTHER_SPACE",
          `Window '${winId}' is owned by space '${win.space}' and cannot be claimed; pass allowForeign=true without claim or switch to space '${win.space}'`,
        );
      }
      this.assertMutateAllowed(win, space, allowForeign);
      if (win.space === UNOWNED_SPACE) {
        win.origin = "claimed";
        win.space = space;
      }
    } else if (win.space !== space) {
      this.assertMutateAllowed(win, space, allowForeign);
    }

    const sp = this.ensureSpace(space);
    sp.activeWinId = win.winId;
    return this.toWindowInfo(win);
  }

  async launchApp(
    space: string,
    opts: LaunchDesktopAppOptions,
  ): Promise<{ outcome: ActionOutcome; space: string; unit: string; window?: WindowInfo }> {
    return await launchDesktopApp(space, opts, {
      config: this.config,
      exec: this.exec,
      syncWindows: (syncOpts) => this.syncWindows(syncOpts),
      beginWindowWait: () =>
        this.beginEventWakeup() ?? {
          wait: async (ms) => {
            await sleep(ms);
            return false;
          },
          dispose: () => {},
        },
      registerSpaceUnit: (spName, unit) => {
        this.ensureSpace(spName).units.add(unit);
      },
      unregisterSpaceUnit: (spName, unit) => {
        this.spaces.get(spName)?.units.delete(unit);
      },
      findWindowByUnit: (unit) => {
        const win = [...this.windowsById.values()].find((w) => w.unit === unit);
        return win ? this.toWindowInfo(win) : undefined;
      },
      getWindowById: (winId) => {
        const win = this.windowsById.get(winId);
        return win ? this.toWindowInfo(win) : undefined;
      },
      setActiveWindow: (spName, winId) => {
        this.ensureSpace(spName).activeWinId = winId;
      },
    });
  }

  async waitForWindow(
    space: string,
    opts: {
      winId?: string;
      appClass?: string;
      titleContains?: string;
      text?: string;
      role?: string;
      gone?: boolean;
      all?: boolean;
      allowForeign?: boolean;
      timeMs?: number;
      timeoutMs?: number;
      signal?: AbortSignal;
      waitIfPaused?: () => Promise<boolean>;
    },
  ): Promise<{
    outcome: ActionOutcome;
    window?: WindowInfo;
    matched?: { role: string; name: string };
    code?: string;
    detail?: string;
  }> {
    const wantSemantic = Boolean(opts.text?.trim() || opts.role?.trim());
    const pureSleep =
      !opts.winId && !opts.appClass && !opts.titleContains && !opts.gone && !wantSemantic;

    if (pureSleep && !(await this.exec.isHyprlandAvailable())) {
      throw new DeskError("HYPRLAND_UNAVAILABLE", "Hyprland is not running in this session");
    }

    if (typeof opts.timeMs === "number" && Number.isFinite(opts.timeMs) && opts.timeMs > 0) {
      const waitMs = Math.min(opts.timeMs, 60_000);
      const end = Date.now() + waitMs;
      while (Date.now() < end) {
        throwIfAborted(opts.signal);
        await sleep(Math.min(100, end - Date.now()));
      }
      if (pureSleep) {
        return { outcome: "delivered" };
      }
    }

    const rawTimeoutMs =
      typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs)
        ? opts.timeoutMs
        : 15_000;
    const timeoutMs = Math.max(100, Math.min(rawTimeoutMs, 60_000));
    const deadline = Date.now() + timeoutMs;
    const includeForeign = Boolean(opts.all || opts.allowForeign || opts.winId);
    const classNeedle = opts.appClass?.toLowerCase();
    const titleNeedle = opts.titleContains?.toLowerCase();
    const pollSleepMs = wantSemantic ? 250 : 120;

    const waiter = !wantSemantic ? this.beginEventWakeup() : undefined;
    try {
      while (Date.now() < deadline) {
        throwIfAborted(opts.signal);
        await this.syncWindows({ requireHyprland: true });

        if (opts.winId) {
          const explicit = this.windowsById.get(opts.winId);
          if (explicit) {
            this.assertReadAllowed(explicit, space, Boolean(opts.allowForeign));
          }
        }

        const matches = [...this.windowsById.values()].filter((w) => {
          if (!includeForeign && w.space !== space) return false;
          if (!opts.allowForeign && w.space !== space && w.space !== UNOWNED_SPACE) {
            return false;
          }
          if (this.isBrowserWindow(w) || this.isProtectedSystemWindow(w)) {
            return false;
          }
          if (opts.winId && w.winId !== opts.winId) return false;
          if (
            classNeedle &&
            w.class.toLowerCase() !== classNeedle &&
            w.initialClass.toLowerCase() !== classNeedle
          ) {
            return false;
          }
          if (titleNeedle && !w.title.toLowerCase().includes(titleNeedle)) return false;
          return true;
        });

        if (!wantSemantic) {
          if (opts.gone) {
            if (matches.length === 0) return { outcome: "delivered" };
          } else if (matches.length > 0) {
            return { outcome: "delivered", window: this.toWindowInfo(matches[0]) };
          }
          const rem = deadline - Date.now();
          if (rem <= 0) break;
          const step = Math.min(pollSleepMs, rem);
          if (waiter) await waiter.wait(step, opts.signal);
          else await sleep(step);
          continue;
        }

        // Semantic AT-SPI wait (text and/or role)
        if (matches.length === 0) {
          if (opts.gone) {
            return { outcome: "delivered" };
          }
          const rem = deadline - Date.now();
          if (rem <= 0) break;
          await sleep(Math.min(pollSleepMs, rem));
          continue;
        }

        if (opts.waitIfPaused && matches.some((w) => w.space !== space)) {
          const didBlockOnPause = await opts.waitIfPaused();
          if (didBlockOnPause) {
            // Discard pre-pause window selection; re-sync and re-authorize after human takeover ends.
            continue;
          }
        }

        const remainingBeforeCall = deadline - Date.now();
        if (remainingBeforeCall <= 0) break;

        const candidates = matches.map((m) => toAtspiWindowSpec(this.toWindowInfo(m)));
        const siblingsByWinId: Record<string, ReturnType<typeof toAtspiWindowSpec>[]> = {};
        const otherPids = new Set<number>();
        for (const m of matches) {
          const ctx = this.getAtspiMatchContext(m);
          siblingsByWinId[m.winId] = ctx.siblings.map(toAtspiWindowSpec);
          for (const p of ctx.otherManagedPids) otherPids.add(p);
        }

        try {
          const raw = await this.atspi(
            {
              op: "wait_query",
              candidates,
              siblingsByWinId,
              otherManagedPids: [...otherPids],
              ...(opts.role?.trim() ? { role: opts.role.trim() } : {}),
              ...(opts.text?.trim() ? { text: opts.text.trim() } : {}),
            },
            { signal: opts.signal, timeoutMs: Math.max(80, Math.min(4000, remainingBeforeCall)) },
          );
          if (Date.now() > deadline) break;
          if (raw.ok === true) {
            const parsed = raw as unknown as AtspiWaitQueryResponse;
            const items = parsed.results ?? [];
            if (opts.gone) {
              // Only treat gone=true as satisfied when every open candidate window returned an
              // exhaustive "not_matched" (never on "incomplete", "unavailable", or "error").
              if (items.length === matches.length && items.every((r) => r.status === "not_matched")) {
                return { outcome: "delivered", window: this.toWindowInfo(matches[0]) };
              }
            } else {
              const hit = items.find((r) => r.status === "matched");
              if (hit) {
                const hitWin = matches.find((m) => m.winId === hit.winId) ?? matches[0];
                return {
                  outcome: "delivered",
                  window: this.toWindowInfo(hitWin),
                  ...(hit.matched ? { matched: hit.matched } : {}),
                };
              }
            }
          }
        } catch (err) {
          if (err instanceof DeskError && err.code === "CANCELLED") throw err;
          // Transient helper timeout/error: keep polling until deadline.
        }

        const rem = deadline - Date.now();
        if (rem <= 0) break;
        await sleep(Math.min(pollSleepMs, rem));
      }
    } finally {
      waiter?.dispose();
    }

    return {
      outcome: "refused",
      code: "WAIT_TIMEOUT",
      detail: wantSemantic
        ? `Desktop semantic wait condition (${[opts.role ? `role=${opts.role}` : "", opts.text ? `text=${JSON.stringify(opts.text)}` : "", opts.gone ? "gone=true" : ""].filter(Boolean).join(", ")}) not met within ${timeoutMs}ms`
        : `Window wait condition not met within ${timeoutMs}ms`,
    };
  }

  async configureWindow(
    space: string,
    opts: {
      winId?: string;
      resize?: [number, number];
      move?: [number, number];
      workspace?: string;
      silent?: boolean;
      float?: boolean;
      fullscreen?: boolean;
      center?: boolean;
      focus?: boolean;
      allowForeign?: boolean;
    },
  ): Promise<{ outcome: ActionOutcome; window: WindowInfo }> {
    const win = await this.resolveTargetWindow(space, {
      winId: opts.winId,
      forMutation: true,
      allowForeign: opts.allowForeign,
    });

    const target = luaQuote(`address:${win.address}`);
    const statements: string[] = [];

    if (opts.float !== undefined) {
      const action = opts.float ? "set" : "unset";
      statements.push(
        `hl.dispatch(hl.dsp.window.float({ action = ${luaQuote(action)}, window = ${target} }))`,
      );
    }
    if (opts.fullscreen !== undefined) {
      const action = opts.fullscreen ? "set" : "unset";
      statements.push(
        `hl.dispatch(hl.dsp.window.fullscreen({ mode = "fullscreen", action = ${luaQuote(action)}, window = ${target} }))`,
      );
    }
    if (opts.resize) {
      const [w, h] = opts.resize;
      if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
        throw new DeskError("INVALID_PARAMS", "'resize' must be positive [width, height]");
      }
      statements.push(
        `hl.dispatch(hl.dsp.window.resize({ window = ${target}, x = ${Math.round(w)}, y = ${Math.round(h)}, relative = false }))`,
      );
    }
    if (opts.move) {
      const [x, y] = opts.move;
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new DeskError("INVALID_PARAMS", "'move' must be finite [x, y]");
      }
      statements.push(
        `hl.dispatch(hl.dsp.window.move({ window = ${target}, x = ${Math.round(x)}, y = ${Math.round(y)}, relative = false }))`,
      );
    }
    if (opts.center) {
      statements.push(`hl.dispatch(hl.dsp.window.center({ window = ${target} }))`);
    }
    if (opts.workspace) {
      const follow = opts.silent === false;
      statements.push(
        `hl.dispatch(hl.dsp.window.move({ window = ${target}, workspace = ${luaQuote(opts.workspace)}, follow = ${follow ? "true" : "false"} }))`,
      );
    }
    if (opts.focus) {
      statements.push(`hl.dispatch(hl.dsp.focus({ window = ${target} }))`);
    }

    if (statements.length === 0) {
      throw new DeskError(
        "INVALID_PARAMS",
        "No configuration option specified (expected resize, move, workspace, float, fullscreen, center, or focus)",
      );
    }

    const res = await this.exec.runFile("hyprctl", ["eval", statements.join("; ")], {
      timeoutMs: 3000,
    });
    if (res.stdout.trim() !== "ok") {
      throw new DeskError("HYPRCTL_ERROR", `hyprctl eval configure failed: ${res.stdout.trim()}`);
    }

    await sleep(40);
    await this.syncWindows();
    const updated = this.windowsById.get(win.winId);
    return {
      outcome: "delivered",
      window: updated ? this.toWindowInfo(updated) : win,
    };
  }

  async closeWindow(
    space: string,
    opts: {
      winId?: string;
      force?: boolean;
      allowForeign?: boolean;
      graceMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{
    outcome: ActionOutcome;
    closed: boolean;
    winId: string;
    code?: string;
    detail?: string;
  }> {
    const win = await this.resolveTargetWindow(space, {
      winId: opts.winId,
      forMutation: true,
      allowForeign: opts.allowForeign,
    });

    const target = luaQuote(`address:${win.address}`);
    await this.exec.runFile(
      "hyprctl",
      ["eval", `hl.dispatch(hl.dsp.window.close({ window = ${target} }))`],
      { timeoutMs: 2500 },
    );

    const defaultGrace = opts.force ? 800 : 2500;
    const graceMs =
      typeof opts.graceMs === "number" && Number.isFinite(opts.graceMs)
        ? Math.max(0, opts.graceMs)
        : defaultGrace;
    const deadline = Date.now() + graceMs;
    const closeWaiter = this.beginEventWakeup();
    try {
      while (Date.now() < deadline) {
        throwIfAborted(opts.signal);
        await this.syncWindows();
        if (!this.winIdByStableId.has(win.stableId)) {
          return { outcome: "delivered", closed: true, winId: win.winId };
        }
        const rem = deadline - Date.now();
        if (rem <= 0) break;
        const step = Math.min(80, rem);
        if (closeWaiter) await closeWaiter.wait(step, opts.signal);
        else await sleep(step);
      }
    } finally {
      closeWaiter?.dispose();
    }

    if (opts.force) {
      const samePidSiblings = [...this.windowsById.values()].filter(
        (w) => w.stableId !== win.stableId && win.pid > 1 && w.pid === win.pid,
      );
      if (samePidSiblings.length > 0) {
        return {
          outcome: "refused",
          closed: false,
          winId: win.winId,
          code: "CLOSE_SHARED_PROCESS",
          detail: `Window '${win.winId}' did not close gracefully and shares PID ${win.pid} with window '${samePidSiblings[0].winId}'; refusing SIGKILL to avoid killing sibling windows`,
        };
      }

      const sameUnitSiblings = win.unit
        ? [...this.windowsById.values()].filter(
            (w) => w.stableId !== win.stableId && w.unit === win.unit,
          )
        : [];

      if (win.unit && win.origin === "launched" && sameUnitSiblings.length === 0) {
        const sp = this.spaces.get(win.space);
        await this.stopUnitAndReleaseIfStopped(win.unit, sp);
      } else if (win.pid > 1) {
        try {
          process.kill(win.pid, "SIGKILL");
        } catch {}
      }

      const forceDeadline = Date.now() + 1500;
      while (Date.now() < forceDeadline) {
        throwIfAborted(opts.signal);
        await this.syncWindows();
        if (!this.winIdByStableId.has(win.stableId)) {
          return { outcome: "delivered", closed: true, winId: win.winId };
        }
        await sleep(60);
      }
    }

    return {
      outcome: "refused",
      closed: false,
      winId: win.winId,
      code: "CLOSE_TIMEOUT",
      detail: `Window '${win.winId}' remained open after close request`,
    };
  }

  /**
   * Clean up a Space's desktop resources:
   * - Claimed user windows are NEVER closed; they revert cleanly back to UNOWNED_SPACE ('human').
   * - Agent-launched windows are closed gracefully, and all systemd scopes owned by the Space are stopped.
   */
  async closeSpaceWindows(space: string): Promise<number> {
    if (space === UNOWNED_SPACE || space === BROWSER_WINDOW_SPACE) return 0;
    const hyprUp = await this.exec.isHyprlandAvailable();
    if (hyprUp) {
      await this.syncWindows();
    }

    const sp = this.spaces.get(space);
    const units = new Set<string>(sp?.units ?? []);
    let closedCount = 0;

    for (const win of [...this.windowsById.values()]) {
      if (win.space !== space) continue;
      if (win.origin === "claimed") {
        win.space = UNOWNED_SPACE;
        win.origin = "unowned";
        continue;
      }
      if (win.origin === "launched") {
        if (win.unit) units.add(win.unit);
        closedCount++;
        if (hyprUp) {
          const target = luaQuote(`address:${win.address}`);
          await this.exec
            .runFile("hyprctl", ["eval", `hl.dispatch(hl.dsp.window.close({ window = ${target} }))`], {
              timeoutMs: 2000,
            })
            .catch(() => {});
        }
      }
    }

    if (hyprUp && closedCount > 0) {
      const deadline = Date.now() + 1200;
      while (Date.now() < deadline) {
        await this.syncWindows();
        const remaining = [...this.windowsById.values()].some(
          (w) => w.space === space && w.origin === "launched",
        );
        if (!remaining) break;
        await sleep(80);
      }
    }

    const unitList = [...units];
    const failedUnits = await stopScopeUnits(this.exec, unitList);

    if (failedUnits.size > 0 && sp) {
      sp.units = failedUnits;
      sp.activeWinId = null;
    } else {
      this.spaces.delete(space);
    }

    if (hyprUp && closedCount > 0) {
      await this.syncWindows().catch(() => {});
    }
    return closedCount;
  }
}
