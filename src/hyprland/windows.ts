import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DeskConfig } from "../shared/config.ts";
import type { ActionOutcome, WindowInfo, WindowOrigin } from "../shared/protocol.ts";
import { DeskError } from "../shared/errors.ts";
import { ensureDir, errorMessage, normalizeSpaceName, sleep, throwIfAborted } from "../shared/util.ts";
import { UNOWNED_SPACE } from "../daemon/spaces.ts";
import { defaultDesktopExec, luaQuote, type DesktopExec } from "./exec.ts";
import {
  defaultAtspiRunner,
  normalizeUiRef,
  toAtspiWindowSpec,
  type AtspiRefEntry,
  type AtspiRefTarget,
  type AtspiRunner,
  type AtspiWaitQueryResponse,
} from "./atspi.ts";

export const BROWSER_WINDOW_SPACE = "browser";

const __dirname = dirname(fileURLToPath(import.meta.url));
const LAUNCH_HELPER_PATH = join(__dirname, "launch-helper.ts");
const CGROUP_UNIT_RE = /\b(agent-desk-app-([0-9a-f]{2,120})-([a-z0-9]+)\.scope)\b/;
const STALE_LAUNCH_FILE_MS = 5 * 60_000;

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

interface LaunchStatusPayload {
  exitedAt?: number;
  exitCode?: number;
  signal?: string;
  error?: string;
  tail?: string;
}

interface WindowUiRefBucket {
  snapshotId: number;
  keyToRef: Map<string, string>;
  pathToRef: Map<string, string>;
  refs: Set<string>;
}

const MAX_WINDOW_UI_KEY_CACHE = 4096;

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function safeUnlink(path: string | undefined): void {
  if (!path) return;
  try {
    unlinkSync(path);
  } catch {}
}

function pruneStaleLaunchFiles(launchDir: string): void {
  const cutoff = Date.now() - STALE_LAUNCH_FILE_MS;
  try {
    for (const name of readdirSync(launchDir)) {
      const file = join(launchDir, name);
      try {
        if (statSync(file).mtimeMs < cutoff) unlinkSync(file);
      } catch {}
    }
  } catch {}
}

export function encodeSpaceHex(space: string): string {
  return Buffer.from(space, "utf8").toString("hex");
}

export function parseUnitFromCgroup(cgroupText: string | null): { unit: string; space: string } | null {
  if (!cgroupText) return null;
  const m = CGROUP_UNIT_RE.exec(cgroupText);
  if (!m) return null;
  const unit = m[1];
  const hex = m[2];
  if (hex.length % 2 !== 0) return null;
  try {
    const decoded = Buffer.from(hex, "hex").toString("utf8");
    const norm = normalizeSpaceName(decoded);
    if (!decoded || norm !== decoded || norm === UNOWNED_SPACE || norm === BROWSER_WINDOW_SPACE) {
      return null;
    }
    return { unit, space: norm };
  } catch {
    return null;
  }
}

function hasAgentDeskTag(tags: string[]): boolean {
  return tags.some((t) => t === "agent-desk" || t === "agent-desk*");
}

export class DesktopWindowManager {
  private readonly config: DeskConfig;
  private exec: DesktopExec;
  private atspi: AtspiRunner;
  private nextWinNum = 1;
  private nextUiRefNum = 1;
  private readonly windowsById = new Map<string, ManagedWindow>();
  private readonly winIdByStableId = new Map<string, string>();
  private readonly spaces = new Map<string, DesktopSpaceRecord>();
  private readonly uiRefs = new Map<string, AtspiRefEntry>();
  private readonly uiBucketsByWinId = new Map<string, WindowUiRefBucket>();
  private syncChain: Promise<void> = Promise.resolve();
  private initialSyncDone = false;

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
    try {
      const res = await this.exec.runFile(
        "systemctl",
        [
          "--user",
          "list-units",
          "--type=scope",
          "--state=active",
          "--no-legend",
          "--plain",
          "agent-desk-app-*.scope",
        ],
        { timeoutMs: 2500 },
      );
      for (const line of res.stdout.split(/\r?\n/)) {
        const parsed = parseUnitFromCgroup(line);
        if (parsed) {
          const sp = this.ensureSpace(parsed.space);
          sp.units.add(parsed.unit);
        }
      }
    } catch {}
  }

  private async isScopeActive(unit: string): Promise<boolean> {
    try {
      const res = await this.exec.runFile(
        "systemctl",
        ["--user", "show", "-p", "ActiveState", "--value", unit],
        { timeoutMs: 2000 },
      );
      const state = res.stdout.trim();
      return state === "active" || state === "activating";
    } catch {
      return false;
    }
  }

  private async stopUnitAndReleaseIfStopped(unit: string, sp?: DesktopSpaceRecord): Promise<void> {
    try {
      await this.exec.runFile("systemctl", ["--user", "stop", unit], { timeoutMs: 3000 });
      sp?.units.delete(unit);
    } catch {
      // Keep unit in sp.units so a later space.close / reaper can retry stopping it.
    }
  }

  /** Serialized so concurrent sync callers can never apply an older snapshot over a newer one. */
  async syncWindows(opts: { requireHyprland?: boolean } = {}): Promise<void> {
    const requireHyprland = Boolean(opts.requireHyprland);
    const next = this.syncChain.catch(() => {}).then(() => this.doSyncWindows(requireHyprland));
    this.syncChain = next;
    await next;
  }

  private async doSyncWindows(requireHyprland: boolean): Promise<void> {
    if (this.exec === defaultDesktopExec) {
      if (!process.env.HYPRLAND_INSTANCE_SIGNATURE) {
        if (requireHyprland) {
          throw new DeskError("HYPRLAND_UNAVAILABLE", "Hyprland is not running in this session");
        }
        return;
      }
    } else if (!(await this.exec.isHyprlandAvailable())) {
      if (requireHyprland) {
        throw new DeskError("HYPRLAND_UNAVAILABLE", "Hyprland is not running in this session");
      }
      return;
    }

    const isInitialSync = !this.initialSyncDone;
    if (isInitialSync) {
      await this.recoverActiveScopes();
    }

    let clientsRes;
    let activeRes;
    try {
      [clientsRes, activeRes] = await Promise.all([
        this.exec.runFile("hyprctl", ["clients", "-j"], { timeoutMs: 2500 }),
        this.exec.runFile("hyprctl", ["activewindow", "-j"], { timeoutMs: 2500 }),
      ]);
    } catch (err) {
      if (this.exec === defaultDesktopExec && !(await this.exec.isHyprlandAvailable())) {
        if (requireHyprland) {
          throw new DeskError("HYPRLAND_UNAVAILABLE", "Hyprland is not running in this session");
        }
        return;
      }
      throw err;
    }

    const clients = (JSON.parse(clientsRes.stdout || "[]") as HyprClientRaw[]).filter(
      (c) => c.mapped !== false && Boolean(c.address),
    );
    const active = JSON.parse(activeRes.stdout || "{}") as { stableId?: string; address?: string };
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
      if (!stillReferenced && !(await this.isScopeActive(unit))) {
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

  private ensureUiBucket(winId: string): WindowUiRefBucket {
    let bucket = this.uiBucketsByWinId.get(winId);
    if (!bucket) {
      bucket = {
        snapshotId: 0,
        keyToRef: new Map(),
        pathToRef: new Map(),
        refs: new Set(),
      };
      this.uiBucketsByWinId.set(winId, bucket);
    }
    return bucket;
  }

  allocateUiRef(winId: string, nodeKey: string): string {
    const bucket = this.ensureUiBucket(winId);
    const existing = bucket.keyToRef.get(nodeKey);
    if (existing) return existing;
    const ref = `@u${this.nextUiRefNum++}`;
    bucket.keyToRef.set(nodeKey, ref);
    bucket.refs.add(ref);
    return ref;
  }

  storeWindowSnapshotRefs(winId: string, refTargets: Map<string, AtspiRefTarget>): number {
    const win = this.windowsById.get(winId);
    if (!win) {
      throw new DeskError("WINDOW_NOT_FOUND", `Window '${winId}' not found`);
    }
    const bucket = this.ensureUiBucket(winId);
    bucket.snapshotId += 1;

    // Bound per-window ref cache growth on long-lived apps with churning dynamic widgets.
    if (bucket.keyToRef.size > MAX_WINDOW_UI_KEY_CACHE) {
      const liveRefs = new Set(refTargets.keys());
      for (const [key, ref] of [...bucket.keyToRef.entries()]) {
        if (!liveRefs.has(ref)) {
          bucket.keyToRef.delete(key);
          bucket.refs.delete(ref);
          this.uiRefs.delete(ref);
        }
      }
      for (const [pKey, ref] of [...bucket.pathToRef.entries()]) {
        if (!liveRefs.has(ref)) {
          bucket.pathToRef.delete(pKey);
        }
      }
    }

    for (const [ref, target] of refTargets.entries()) {
      const pathKey = `${target.busName}|${target.path}`;
      const prevAtPath = bucket.pathToRef.get(pathKey);
      if (prevAtPath && prevAtPath !== ref) {
        // A virtualized row/cell recycled the same D-Bus path for a different item:
        // evict the older @uN ref immediately so callers holding it receive STALE_REF.
        const prevEntry = this.uiRefs.get(prevAtPath);
        if (prevEntry) {
          bucket.keyToRef.delete(prevEntry.nodeKey);
        }
        bucket.refs.delete(prevAtPath);
        this.uiRefs.delete(prevAtPath);
      }

      bucket.pathToRef.set(pathKey, ref);
      bucket.keyToRef.set(target.nodeKey, ref);
      bucket.refs.add(ref);
      this.uiRefs.set(ref, {
        ...target,
        ref,
        winId,
        stableId: win.stableId,
      });
    }
    return bucket.snapshotId;
  }

  getUiRef(ref: string): AtspiRefEntry | undefined {
    return this.uiRefs.get(ref);
  }

  clearWindowUiRefs(winId: string): void {
    const bucket = this.uiBucketsByWinId.get(winId);
    if (!bucket) return;
    for (const ref of bucket.refs) {
      this.uiRefs.delete(ref);
    }
    this.uiBucketsByWinId.delete(winId);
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
      const entry = this.uiRefs.get(ref);
      if (!entry || entry.winId !== win.winId || entry.stableId !== win.stableId) {
        return { win, ref, entry: undefined };
      }
      return { win, ref, entry };
    }

    const entry = this.uiRefs.get(ref);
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
    opts: {
      cmd: string;
      args?: string[];
      cwd?: string;
      env?: Record<string, string>;
      enableIme?: boolean;
      float?: boolean;
      size?: [number, number];
      waitWindow?: boolean;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<{ outcome: ActionOutcome; space: string; unit: string; window?: WindowInfo }> {
    const cmd = opts.cmd.trim();
    if (!cmd) throw new DeskError("INVALID_PARAMS", "Missing 'cmd'");
    if (opts.size) {
      const [w, h] = opts.size;
      if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
        throw new DeskError("INVALID_PARAMS", "'size' must be positive [width, height]");
      }
    }
    throwIfAborted(opts.signal);

    // Ensure initial sync runs before launching so newly mapped windows can be distinguished cleanly.
    await this.syncWindows({ requireHyprland: true });

    const launchDir = join(this.config.runtimeDir, "launch");
    ensureDir(launchDir, 0o700);
    pruneStaleLaunchFiles(launchDir);

    const launchId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const unitBase = `agent-desk-app-${encodeSpaceHex(space)}-${launchId}`;
    const unit = `${unitBase}.scope`;
    const waitWindow = opts.waitWindow !== false;
    const specPath = join(launchDir, `${launchId}.spec.json`);
    const statusPath = waitWindow ? join(launchDir, `${launchId}.status.json`) : undefined;
    const waitingPath = waitWindow ? join(launchDir, `${launchId}.waiting`) : undefined;

    const defaultEnv: Record<string, string> = {
      GTK_A11Y: "atspi",
      QT_LINUX_ACCESSIBILITY_ALWAYS_ON: "1",
      ...(opts.enableIme
        ? {}
        : {
            GTK_IM_MODULE: "simple",
            QT_IM_MODULE: "none",
            XMODIFIERS: "@im=none",
          }),
    };

    const env: Record<string, string> = { ...defaultEnv };
    if (opts.env) {
      for (const [k, v] of Object.entries(opts.env)) {
        if (typeof v === "string") env[k] = v;
      }
    }

    writeFileSync(
      specPath,
      JSON.stringify({
        cmd,
        args: opts.args ?? [],
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        env,
      }),
      { mode: 0o600 },
    );
    if (waitingPath) {
      writeFileSync(waitingPath, "", { mode: 0o600 });
    }

    const helperArgs = [
      shellSingleQuote(process.execPath),
      shellSingleQuote(LAUNCH_HELPER_PATH),
      shellSingleQuote(specPath),
      ...(statusPath && waitingPath
        ? [shellSingleQuote(statusPath), shellSingleQuote(waitingPath)]
        : []),
    ];

    const shellCmd = [
      "systemd-run",
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      `--unit=${unitBase}`,
      "--",
      ...helperArgs,
    ].join(" ");

    const ruleParts = [
      `workspace = ${luaQuote(`${this.config.hyprWorkspace} silent`)}`,
      "no_initial_focus = true",
      `tag = "+agent-desk"`,
    ];
    if (opts.float) ruleParts.push("float = true");
    if (opts.size) {
      ruleParts.push(`size = { ${Math.round(opts.size[0])}, ${Math.round(opts.size[1])} }`);
    }

    const lua = `hl.exec_cmd(${luaQuote(shellCmd)}, { ${ruleParts.join(", ")} })`;
    const sp = this.ensureSpace(space);
    sp.units.add(unit);

    try {
      const res = await this.exec.runFile("hyprctl", ["eval", lua], { timeoutMs: 3000 });
      if (res.stdout.trim() !== "ok") {
        throw new DeskError("HYPRCTL_ERROR", `hyprctl eval hl.exec_cmd failed: ${res.stdout.trim()}`);
      }
    } catch (err) {
      sp.units.delete(unit);
      safeUnlink(waitingPath);
      safeUnlink(statusPath);
      safeUnlink(specPath);
      if (err instanceof DeskError) throw err;
      throw new DeskError("LAUNCH_FAILED", `Failed to dispatch launch: ${errorMessage(err)}`);
    }

    if (!waitWindow) {
      return { outcome: "delivered", space, unit };
    }

    const timeoutMs = Math.max(200, Math.min(opts.timeoutMs ?? 15_000, 60_000));
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    let shouldStopUnitOnExit = true;
    let cachedExitZeroStatus: LaunchStatusPayload | undefined;

    try {
      while (Date.now() < deadline) {
        throwIfAborted(opts.signal);
        await this.syncWindows();
        const matched = [...this.windowsById.values()].find((w) => w.unit === unit);
        if (matched) {
          shouldStopUnitOnExit = false;
          sp.activeWinId = matched.winId;
          // Remove sentinel first so launch-helper never writes a status file when the app exits later.
          safeUnlink(waitingPath);
          safeUnlink(statusPath);
          // Brief settle so the client commits its initial Wayland buffer before follow-up grim -T.
          await sleep(80);
          await this.syncWindows();
          const refreshed = this.windowsById.get(matched.winId) ?? matched;
          return {
            outcome: "delivered",
            space,
            unit,
            window: this.toWindowInfo(refreshed),
          };
        }

        if (statusPath && existsSync(statusPath)) {
          let status: LaunchStatusPayload = {};
          try {
            status = JSON.parse(readFileSync(statusPath, "utf8")) as LaunchStatusPayload;
          } catch {}
          safeUnlink(statusPath);

          const code = status.exitCode ?? 1;
          if (code !== 0) {
            shouldStopUnitOnExit = true;
            const tailSuffix = status.tail ? ` Output: ${status.tail.slice(0, 600)}` : "";
            throw new DeskError(
              "LAUNCH_FAILED",
              `'${cmd}' exited with code ${code}${status.error ? ` (${status.error})` : ""} before opening a window.${tailSuffix}`,
              status,
            );
          }
          // Parent exited 0: a double-forking launcher may still have a live child in the scope
          // about to map its window. Keep waiting while the scope stays active.
          cachedExitZeroStatus = status;
        }

        if (cachedExitZeroStatus) {
          const active = await this.isScopeActive(unit);
          if (!active) {
            // Re-sync one final time in case the window mapped just before checking scope state.
            await this.syncWindows();
            const lateMatch = [...this.windowsById.values()].find((w) => w.unit === unit);
            if (lateMatch) {
              shouldStopUnitOnExit = false;
              sp.activeWinId = lateMatch.winId;
              return {
                outcome: "delivered",
                space,
                unit,
                window: this.toWindowInfo(lateMatch),
              };
            }
            shouldStopUnitOnExit = false;
            sp.units.delete(unit);
            const tailSuffix = cachedExitZeroStatus.tail
              ? ` Output: ${cachedExitZeroStatus.tail.slice(0, 600)}`
              : "";
            throw new DeskError(
              "LAUNCH_HANDED_OFF",
              `'${cmd}' exited 0 without opening a window in its scope (likely handed off to an existing running instance).${tailSuffix}`,
              cachedExitZeroStatus,
            );
          }
        }

        await sleep(120);
      }

      throw new DeskError("LAUNCH_NO_WINDOW", `'${cmd}' did not open a window within ${timeoutMs}ms`);
    } finally {
      safeUnlink(waitingPath);
      safeUnlink(statusPath);
      safeUnlink(specPath);
      if (shouldStopUnitOnExit) {
        await this.stopUnitAndReleaseIfStopped(unit, sp);
      }
    }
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

    if (opts.timeMs !== undefined && opts.timeMs > 0) {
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

    const timeoutMs = Math.max(100, Math.min(opts.timeoutMs ?? 15_000, 60_000));
    const deadline = Date.now() + timeoutMs;
    const includeForeign = Boolean(opts.all || opts.allowForeign || opts.winId);
    const classNeedle = opts.appClass?.toLowerCase();
    const titleNeedle = opts.titleContains?.toLowerCase();
    const pollSleepMs = wantSemantic ? 250 : 120;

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
        await sleep(Math.min(pollSleepMs, rem));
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

    const graceMs = opts.graceMs ?? (opts.force ? 800 : 2500);
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline) {
      throwIfAborted(opts.signal);
      await this.syncWindows();
      if (!this.winIdByStableId.has(win.stableId)) {
        return { outcome: "delivered", closed: true, winId: win.winId };
      }
      await sleep(80);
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

    const failedUnits = new Set<string>();
    const unitList = [...units];
    if (unitList.length > 0) {
      try {
        await this.exec.runFile("systemctl", ["--user", "stop", ...unitList], {
          timeoutMs: 4000,
        });
      } catch {
        for (const unit of unitList) {
          try {
            await this.exec.runFile("systemctl", ["--user", "stop", unit], { timeoutMs: 3000 });
          } catch {
            failedUnits.add(unit);
          }
        }
      }
    }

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
