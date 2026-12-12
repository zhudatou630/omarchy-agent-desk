import type { DeskConfig } from "../shared/config.ts";
import type { BrowserMode, SnapshotResult, WindowInfo } from "../shared/protocol.ts";
import { isAbsolute } from "node:path";
import { normalizeSpaceName, sleep } from "../shared/util.ts";
import { DeskError } from "../shared/errors.ts";
import { BrowserLifecycle } from "./lifecycle.ts";
import { SpaceManager, UNOWNED_SPACE, type ManagedTab } from "./spaces.ts";
import { SpaceQueue } from "./queue.ts";
import type { CdpClient } from "../browser/cdp.ts";
import { TelemetryStore } from "../browser/telemetry.ts";
import { captureAxSnapshot, readPageText } from "../browser/snapshot.ts";
import {
  captureScreenshot,
  clickNode,
  evalPage,
  fillNode,
  getPageMeta,
  hoverNode,
  navigatePage,
  normalizeUrl,
  pressKey,
  scrollPage,
  selectOptionNode,
  setViewport,
  typeText,
  waitForCondition,
} from "../browser/actions.ts";
import {
  disposeWarmScriptWorker,
  runDeskScript,
  type ScriptDeskApi,
  type ScriptDesktopApi,
} from "../browser/runner.ts";
import {
  notifyHuman,
  showAgentWorkspace,
  toggleSpecialWorkspace,
} from "../hyprland/workspace.ts";
import {
  BROWSER_WINDOW_SPACE,
  DesktopWindowManager,
} from "../hyprland/windows.ts";
import { captureDesktopShot } from "../hyprland/capture.ts";
import {
  isPrintableUsAscii,
  pressWindowKey,
  typeWindowText,
} from "../hyprland/input.ts";
import {
  clearClipboard,
  getClipboard,
  setClipboard,
} from "../hyprland/clipboard.ts";
import {
  captureDesktopSnapshot,
  clickDesktopRef,
  disposeReusableAtspiHelper,
  fillDesktopRef,
  normalizeUiRef,
  readDesktopWindowText,
} from "../hyprland/atspi.ts";

export { DeskError };

const SPACE_REAP_INTERVAL_MS = 10 * 60_000;
const SEAT_QUEUE_KEY = "wayland:seat";

async function waitForTargetsGone(cdp: CdpClient, targetIds: string[], timeoutMs = 3000): Promise<void> {
  const ids = new Set(targetIds);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const live = await cdp.getPageTargets();
    if (!live.some((t) => ids.has(t.targetId))) return;
    await sleep(50);
  }
}

export function optFiniteNumber(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

interface InvokeContext {
  mode: BrowserMode;
  space: string;
  signal?: AbortSignal;
}

function parseNumberPair(raw: unknown, label: string): [number, number] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length !== 2) {
    throw new DeskError("INVALID_PARAMS", `'${label}' must be a [number, number] tuple`);
  }
  const a = Number(raw[0]);
  const b = Number(raw[1]);
  if (!Number.isFinite(a) || !Number.isFinite(b)) {
    throw new DeskError("INVALID_PARAMS", `'${label}' values must be finite numbers`);
  }
  return [a, b];
}

function parseStringArray(raw: unknown, label: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new DeskError("INVALID_PARAMS", `'${label}' must be an array of strings`);
  }
  return raw.map((item) => String(item));
}

function parseEnvRecord(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new DeskError("INVALID_PARAMS", "'env' must be an object mapping variable names to strings");
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v !== undefined && v !== null) out[k] = String(v);
  }
  return out;
}

export class DeskCore {
  readonly config: DeskConfig;
  readonly telemetry: TelemetryStore;
  readonly lifecycle: BrowserLifecycle;
  readonly spaces: SpaceManager;
  readonly desktop: DesktopWindowManager;
  // Lock hierarchy (never acquire out of order): `${mode}:${space}` -> `target:${targetId}` | `desktop:${space}` -> `wayland:seat`.
  readonly queue: SpaceQueue;
  // Serializes "pick/claim/create a tab for a Space" per mode so two Spaces can never end up owning
  // the same target (claim of an unowned blank tab racing with another Space's createTarget).
  private readonly ownership = new SpaceQueue();
  private readonly boundClients = new WeakSet<CdpClient>();
  private readonly reaper: ReturnType<typeof setInterval>;
  private reaping = false;

  constructor(config: DeskConfig) {
    this.config = config;
    this.telemetry = new TelemetryStore();
    this.lifecycle = new BrowserLifecycle(config, this.telemetry);
    this.spaces = new SpaceManager();
    this.desktop = new DesktopWindowManager(config);
    this.queue = new SpaceQueue();

    this.lifecycle.onClientReady((mode, cdp) => {
      // The same CdpClient instance is reused across reconnects; bind its listener only once.
      if (this.boundClients.has(cdp)) return;
      this.boundClients.add(cdp);
      this.spaces.bindCdpEvents(mode, cdp);
    });
    this.lifecycle.onModeStopped((mode) => this.spaces.clearMode(mode));

    this.reaper = setInterval(() => void this.reapIdleSpaces(), SPACE_REAP_INTERVAL_MS);
    this.reaper.unref();
  }

  private parseMode(raw: unknown): BrowserMode {
    if (raw === undefined || raw === null || raw === "" || raw === "workspace") return "workspace";
    if (raw === "ephemeral") return "ephemeral";
    throw new DeskError("INVALID_PARAMS", `Invalid mode '${String(raw)}' (expected 'workspace' or 'ephemeral')`);
  }

  private parseSpace(raw: unknown): string {
    const space = normalizeSpaceName(raw);
    if (space === UNOWNED_SPACE || space === BROWSER_WINDOW_SPACE) {
      throw new DeskError(
        "INVALID_PARAMS",
        `'${space}' is a reserved Space name; pass tabId/winId (or use --claim) instead`,
      );
    }
    return space;
  }

  private assertTabAccess(
    tab: ManagedTab,
    space: string,
    opts: { forMutation?: boolean; allowForeign?: boolean },
  ): void {
    if (tab.space !== space && opts.allowForeign !== true) {
      if (tab.space === UNOWNED_SPACE) {
        if (opts.forMutation === true) {
          throw new DeskError(
            "FOREIGN_TAB_DENIED",
            `Tab '${tab.tabId}' is a human tab. Claim it with tab.use(..., { claim: true }) or pass allowForeign=true.`,
          );
        }
      } else {
        throw new DeskError(
          "TAB_OWNED_BY_OTHER_SPACE",
          `Tab '${tab.tabId}' belongs to space '${tab.space}', not '${space}'. Pass allowForeign=true or specify space='${tab.space}'.`,
        );
      }
    }
  }

  private async ensureTab(
    mode: BrowserMode,
    space: string,
    opts: {
      tabId?: string;
      createIfMissing?: boolean;
      newTab?: boolean;
      initialUrl?: string;
      forMutation?: boolean;
      allowForeign?: boolean;
    } = {},
  ) {
    const cdp = await this.lifecycle.ensureBrowser(mode);
    this.spaces.syncTargets(mode, await cdp.getPageTargets());
    this.spaces.touch(mode, space);
    const initialUrl = opts.initialUrl || "about:blank";

    const createOwnedTab = async () => {
      const targetId = await cdp.createTarget(initialUrl);
      return this.spaces.registerTarget(mode, space, { targetId, url: initialUrl, title: "" });
    };

    let tab: ManagedTab | undefined;
    if (opts.newTab) {
      tab = await this.ownership.run(`own:${mode}`, createOwnedTab);
    } else if (opts.tabId) {
      tab = this.spaces.getTab(opts.tabId);
      if (!tab || tab.mode !== mode) {
        throw new DeskError("TAB_NOT_FOUND", `Tab '${opts.tabId}' not found in mode '${mode}'`);
      }
    } else {
      tab = this.spaces.getActiveTab(mode, space);
      if (!tab) {
        if (!(opts.createIfMissing ?? true)) {
          throw new DeskError(
            "NO_ACTIVE_TAB",
            `Space '${space}' has no open tab in mode '${mode}'. Call open or tab.new first.`,
          );
        }
        tab = await this.ownership.run(`own:${mode}`, async () => {
          const again = this.spaces.getActiveTab(mode, space);
          if (again) return again;
          // Reuse an untouched about:blank tab nobody owns (Chrome's initial tab, our placeholders).
          const blank = this.spaces
            .getSpaceTabs(mode, UNOWNED_SPACE)
            .find((t) => t.url === "about:blank");
          if (blank) return this.spaces.claimTabForSpace(blank.tabId, space);
          return await createOwnedTab();
        });
      }
    }

    // Check authorization before attachTarget and again after attachTarget (owner may change while awaiting attach).
    this.assertTabAccess(tab, space, opts);
    const sessionId = await cdp.attachTarget(tab.targetId);
    const latest = this.spaces.getTab(tab.tabId);
    if (!latest || latest.mode !== mode) {
      throw new DeskError("TAB_NOT_FOUND", `Tab '${tab.tabId}' closed during attach`);
    }
    this.assertTabAccess(latest, space, opts);
    return { cdp, tab: latest, sessionId };
  }

  /**
   * Run a read-only browser operation serialized against target-level ownership changes (like claim),
   * re-verifying ownership inside `target:${tab.targetId}` before executing and delivering results.
   */
  private async runBrowserRead<T>(
    ctx: InvokeContext,
    opts: { tabId?: string; allowForeign?: boolean },
    fn: (target: { cdp: CdpClient; tab: ManagedTab; sessionId: string }) => Promise<T>,
  ): Promise<T> {
    return await this.queue.run(
      `${ctx.mode}:${ctx.space}`,
      async () => {
        const target = await this.ensureTab(ctx.mode, ctx.space, {
          ...opts,
          createIfMissing: false,
          forMutation: false,
        });
        return await this.queue.run(
          `target:${target.tab.targetId}`,
          async () => {
            const latest = this.spaces.getTab(target.tab.tabId);
            if (!latest || latest.mode !== ctx.mode) {
              throw new DeskError("TAB_NOT_FOUND", `Tab '${target.tab.tabId}' not found in mode '${ctx.mode}'`);
            }
            this.assertTabAccess(latest, ctx.space, {
              forMutation: false,
              allowForeign: opts.allowForeign,
            });
            return await fn({ ...target, tab: latest });
          },
          { respectPause: false, signal: ctx.signal },
        );
      },
      { respectPause: false, signal: ctx.signal },
    );
  }

  /**
   * Run a mutating browser operation under `${mode}:${space}` and then serialize on
   * `target:${tab.targetId}` (preserving lock order) so two Spaces (e.g. via allowForeign)
   * can never interleave CDP commands on the same tab.
   */
  private async runBrowserMutation<T>(
    ctx: InvokeContext,
    opts: {
      tabId?: string;
      createIfMissing?: boolean;
      newTab?: boolean;
      initialUrl?: string;
      allowForeign?: boolean;
    },
    fn: (target: { cdp: CdpClient; tab: ManagedTab; sessionId: string }) => Promise<T>,
  ): Promise<T> {
    return await this.queue.run(
      `${ctx.mode}:${ctx.space}`,
      async () => {
        const target = await this.ensureTab(ctx.mode, ctx.space, {
          ...opts,
          forMutation: true,
        });
        return await this.queue.run(
          `target:${target.tab.targetId}`,
          async () => {
            const latest = this.spaces.getTab(target.tab.tabId);
            if (!latest || latest.mode !== ctx.mode) {
              throw new DeskError("TAB_NOT_FOUND", `Tab '${target.tab.tabId}' not found in mode '${ctx.mode}'`);
            }
            this.assertTabAccess(latest, ctx.space, {
              forMutation: true,
              allowForeign: opts.allowForeign,
            });
            return await fn({ ...target, tab: latest });
          },
          { respectPause: true, signal: ctx.signal },
        );
      },
      { respectPause: true, signal: ctx.signal },
    );
  }

  /**
   * Close targets without ever closing the last workspace tab (invariant 4: that would quit the
   * persistent Chrome). Check + placeholder + close run under the per-mode ownership lock so two
   * Spaces closing concurrently cannot both decide "someone else's tab remains".
   */
  private async closeTargetsKeepingWorkspaceAlive(
    mode: BrowserMode,
    cdp: CdpClient,
    targetIds: string[],
    ignoreErrors: boolean,
  ): Promise<void> {
    await this.ownership.run(`own:${mode}`, async () => {
      if (mode === "workspace") {
        const closing = new Set(targetIds);
        const remaining = (await cdp.getPageTargets()).filter((t) => !closing.has(t.targetId));
        if (remaining.length === 0) {
          const placeholderId = await cdp.createTarget("about:blank");
          this.spaces.registerTarget(mode, UNOWNED_SPACE, { targetId: placeholderId, url: "about:blank", title: "" }, false);
        }
      }
      for (const targetId of targetIds) {
        const closed = cdp.closeTarget(targetId);
        if (ignoreErrors) await closed.catch(() => {});
        else await closed;
        this.spaces.forgetTarget(targetId);
      }
      // Target.closeTarget can return while the target is still listed (measured ~20% on Chrome);
      // release the lock only once they are gone, or the next closer would count them as "remaining".
      if (mode === "workspace") await waitForTargetsGone(cdp, targetIds);
    });
  }

  private async closeBrowserSpace(
    mode: BrowserMode,
    space: string,
    signal?: AbortSignal,
  ): Promise<number> {
    return await this.queue.run(
      `${mode}:${space}`,
      async () => {
        const cdp = this.lifecycle.getClientIfConnected(mode);
        const tabs = this.spaces.getSpaceTabs(mode, space);
        let closed = 0;
        if (cdp && tabs.length > 0) {
          for (const t of tabs) {
            await this.queue.run(
              `target:${t.targetId}`,
              async () => {
                await this.closeTargetsKeepingWorkspaceAlive(mode, cdp, [t.targetId], true);
              },
              { respectPause: true, signal },
            );
            closed += 1;
          }
        }
        this.spaces.deleteSpaceRecord(mode, space);
        return closed;
      },
      { respectPause: true, signal },
    );
  }

  private async closeDesktopSpace(space: string, signal?: AbortSignal): Promise<number> {
    return await this.queue.run(
      `desktop:${space}`,
      async () => await this.desktop.closeSpaceWindows(space),
      { respectPause: true, signal },
    );
  }

  /** Close a Space's browser tabs and launched desktop windows (used when an MCP session ends). */
  async releaseSpace(rawSpace: string): Promise<void> {
    const space = normalizeSpaceName(rawSpace);
    if (space === UNOWNED_SPACE || space === BROWSER_WINDOW_SPACE) return;
    for (const mode of ["workspace", "ephemeral"] as const) {
      if (this.spaces.hasSpace(mode, space)) {
        await this.closeBrowserSpace(mode, space).catch(() => {});
      }
    }
    if (this.desktop.hasSpace(space)) {
      await this.closeDesktopSpace(space).catch(() => {});
    }
  }

  private async reapIdleSpaces(): Promise<void> {
    if (this.reaping || this.queue.isPaused) return;
    this.reaping = true;
    try {
      await this.desktop.syncWindows().catch(() => {});
      for (const { mode, name } of this.spaces.getIdleSpaces(this.config.spaceIdleMs)) {
        await this.closeBrowserSpace(mode, name).catch(() => {});
      }
      for (const name of this.desktop.getIdleSpaces(this.config.spaceIdleMs)) {
        await this.closeDesktopSpace(name).catch(() => {});
      }
    } finally {
      this.reaping = false;
    }
  }

  private resolveRefOrThrow(tabId: string, ref: unknown): number {
    if (typeof ref !== "string" || !ref.trim()) {
      throw new DeskError("INVALID_PARAMS", "Missing required 'ref' (e.g. '@e1')");
    }
    const backendNodeId = this.spaces.resolveRef(tabId, ref.trim());
    if (backendNodeId === undefined) {
      throw new DeskError(
        "STALE_REF",
        `Ref '${ref}' is unknown or stale on tab '${tabId}'. Run snapshot first.`,
      );
    }
    return backendNodeId;
  }

  private async resolveReadableDesktopWindow(
    space: string,
    winId: string | undefined,
    allowForeign: boolean,
    signal?: AbortSignal,
  ): Promise<WindowInfo> {
    let win = await this.desktop.resolveTargetWindow(space, {
      winId,
      forMutation: false,
      allowForeign,
    });
    while (win.space !== space && this.queue.isPaused) {
      await this.queue.waitIfPaused(true, undefined, signal);
      // Re-resolve and re-authorize after human takeover ends (window may have closed or changed owner).
      win = await this.desktop.resolveTargetWindow(space, {
        winId,
        forMutation: false,
        allowForeign,
      });
    }
    return win;
  }

  private staleDesktopRefResult(win: WindowInfo, ref: string) {
    return {
      outcome: "refused" as const,
      winId: win.winId,
      title: win.title,
      ref,
      code: "STALE_REF",
      detail: `Ref '${ref}' is unknown or stale on window '${win.winId}'. Run desktop.snapshot first.`,
    };
  }

  /**
   * ctx.signal (internal, used by desk run): once aborted, queued actions that have not started yet
   * are rejected instead of executed, so a timed-out script cannot fire stale clicks later.
   */
  async invoke(
    method: string,
    params: Record<string, unknown> = {},
    ctx: { signal?: AbortSignal } = {},
  ): Promise<unknown> {
    const invokeCtx: InvokeContext = {
      mode: this.parseMode(params.mode),
      space: this.parseSpace(params.space),
      signal: ctx.signal,
    };

    if (method.startsWith("tab.") || method.startsWith("page.")) {
      return await this.invokeBrowser(method, params, invokeCtx);
    }
    if (method.startsWith("desktop.")) {
      return await this.invokeDesktop(method, params, invokeCtx);
    }
    return await this.invokeSystem(method, params, invokeCtx);
  }

  private async syncBrowserTargets(mode: BrowserMode): Promise<void> {
    const cdp = await this.lifecycle.connectIfRunning(mode, false).catch(() => null);
    if (cdp) {
      const targets = await cdp.getPageTargets().catch(() => null);
      if (targets !== null) this.spaces.syncTargets(mode, targets);
    }
  }

  private async invokeSystem(
    method: string,
    params: Record<string, unknown>,
    ctx: InvokeContext,
  ): Promise<unknown> {
    const { mode, space } = ctx;

    switch (method) {
      case "status": {
        const [, , hypr] = await Promise.all([
          this.syncBrowserTargets("workspace"),
          this.syncBrowserTargets("ephemeral"),
          this.desktop
            .syncWindowsAndGetAgentState(this.config.chromeClass, this.config.hyprWorkspace)
            .catch(async () => ({
              hyprlandAvailable: await this.desktop.getExec().isHyprlandAvailable().catch(() => false),
              windowOpen: false,
              humanFocused: false,
              specialVisible: false,
              queryFailed: true,
            })),
        ]);
        return {
          pid: process.pid,
          socketPath: this.config.socketPath,
          httpEndpoint: `http://${this.config.httpHost}:${this.config.httpPort}`,
          mcpEndpoint: `http://${this.config.httpHost}:${this.config.httpPort}/mcp`,
          paused: this.queue.isPaused,
          pauseReason: this.queue.reason || undefined,
          browsers: this.lifecycle.getStatus(),
          hyprland: hypr,
          spaces: this.spaces.listSpaces(),
          desktopSpaces: this.desktop.listSpaces(),
        };
      }

      case "browser.open": {
        if (mode !== "workspace") {
          throw new DeskError(
            "INVALID_PARAMS",
            "'browser.open' is only supported in workspace mode (ephemeral mode is headless)",
          );
        }
        const cdp = await this.lifecycle.ensureBrowser("workspace", true);
        const rawUrl = typeof params.url === "string" ? params.url.trim() : "";
        let openedTabId: string | undefined;
        let openedUrl: string | undefined;
        if (rawUrl) {
          openedUrl = normalizeUrl(rawUrl);
          const targetId = await cdp.createTarget(openedUrl);
          await cdp
            .send("Target.activateTarget", { targetId }, undefined, 3000)
            .catch(() => {});
          const targets = await cdp.getPageTargets().catch(() => null);
          if (targets !== null) this.spaces.syncTargets("workspace", targets);
          openedTabId = this.spaces
            .listTabs("workspace", undefined, true)
            .find((t) => t.targetId === targetId)?.tabId;
        } else {
          const targets = await cdp.getPageTargets().catch(() => null);
          if (targets !== null) this.spaces.syncTargets("workspace", targets);
        }
        const hypr = await showAgentWorkspace(
          this.config.chromeClass,
          this.config.hyprWorkspace,
          this.desktop.getExec(),
        );
        return {
          connected: true,
          mode: "workspace",
          workspace: this.config.hyprWorkspace,
          shown: hypr.shown,
          windowOpen: hypr.windowOpen,
          ...(openedTabId ? { tabId: openedTabId } : {}),
          ...(openedUrl ? { url: openedUrl } : {}),
        };
      }

      case "human.toggle": {
        const ok = await toggleSpecialWorkspace(this.config.hyprWorkspace);
        return { ok, workspace: this.config.hyprWorkspace };
      }

      case "human.notify": {
        const message = String(params.message || "Agent needs your attention");
        const title = String(params.title || `Agent Desk [${space}]`);
        const pause = params.pause === true;
        if (pause) this.queue.pause(message);
        const hint = pause
          ? "Agent is paused. Press Super+Alt+A to take over, then run 'desk resume' when done."
          : "Press Super+Alt+A to toggle the agent workspace.";
        const notified = await notifyHuman(title, `${message} (${hint})`, "normal");
        return { notified, paused: this.queue.isPaused, workspace: this.config.hyprWorkspace };
      }

      case "human.pause": {
        this.queue.pause(String(params.reason || "Paused by user"));
        return { paused: true, reason: this.queue.reason };
      }

      case "human.resume": {
        this.queue.resume();
        return { paused: false };
      }

      case "space.list": {
        await Promise.all([
          this.syncBrowserTargets("workspace"),
          this.syncBrowserTargets("ephemeral"),
          this.desktop.syncWindows().catch(() => {}),
        ]);
        return {
          spaces: this.spaces.listSpaces(),
          desktopSpaces: this.desktop.listSpaces(),
        };
      }

      case "space.close": {
        const closedTabs = await this.closeBrowserSpace(mode, space, ctx.signal);
        // Closing --ephemeral only closes ephemeral browser tabs; default workspace mode also closes
        // launched desktop windows for the Space (claimed user windows revert to 'human').
        let closedWindows = 0;
        if (params.mode !== "ephemeral") {
          closedWindows = await this.closeDesktopSpace(space, ctx.signal);
        }
        return { space, mode, closedTabs, closedWindows };
      }

      case "script.run": {
        if (params.tabId !== undefined || params.winId !== undefined) {
          throw new DeskError(
            "INVALID_PARAMS",
            "'script.run' does not accept top-level 'tabId' or 'winId'; pass { tabId } or { winId } to page.* / desktop.* calls inside the script",
          );
        }
        const code = String(params.code || "");
        if (!code.trim()) throw new DeskError("INVALID_PARAMS", "Missing 'code'");
        // Aborted when the script ends (done, error, or timeout) so its queued calls never run late.
        const scriptLife = new AbortController();
        const call = (m: string, p: Record<string, unknown> = {}) =>
          this.invoke(m, { mode, space, ...p }, { signal: scriptLife.signal });
        const api: ScriptDeskApi = {
          open: (url, opts) => call("page.open", { url, ...opts }),
          snapshot: (opts) => call("page.snapshot", { ...opts }),
          read: (opts) => call("page.read", { ...opts }),
          click: (ref, opts) => call("page.click", { ref, ...opts }),
          fill: (ref, text, opts) => call("page.fill", { ref, text, ...opts }),
          select: (ref, value, opts) => call("page.select", { ref, value, ...opts }),
          hover: (ref, opts) => call("page.hover", { ref, ...opts }),
          press: (key, opts) => call("page.press", { key, ...opts }),
          type: (text, opts) => call("page.type", { text, ...opts }),
          scroll: (opts) => call("page.scroll", { ...opts }),
          eval: (expression, opts) => call("page.eval", { expression, ...opts }),
          wait: (opts) => call("page.wait", { ...opts }),
          screenshot: (opts) => call("page.screenshot", { ...opts }),
          tabs: (opts) => call("tab.list", { ...opts }),
          newTab: (url) => call("tab.new", { url }),
          useTab: (tabId, opts) => call("tab.use", { tabId, ...opts }),
          closeTab: (tabId) => call("tab.close", { tabId }),
          console: (opts) => call("page.console", { ...opts }),
          viewport: (width, height, opts) => call("page.viewport", { width, height, ...opts }),
          notifyHuman: (message) => call("human.notify", { message }),
        };
        const desktopApi: ScriptDesktopApi = {
          windows: (opts) => call("desktop.windows", { ...opts }),
          launch: (cmd, args, opts) => call("desktop.launch", { cmd, args, ...opts }),
          use: (winId, opts) => call("desktop.use", { winId, ...opts }),
          wait: (opts) => call("desktop.wait", { ...opts }),
          snapshot: (opts) => call("desktop.snapshot", { ...opts }),
          read: (opts) => call("desktop.read", { ...opts }),
          click: (ref, opts) => call("desktop.click", { ref, ...opts }),
          fill: (ref, text, opts) => call("desktop.fill", { ref, text, ...opts }),
          shot: (opts) => call("desktop.shot", { ...opts }),
          key: (key, opts) => call("desktop.key", { key, ...opts }),
          type: (text, opts) => call("desktop.type", { text, ...opts }),
          configure: (opts) => call("desktop.configure", { ...opts }),
          focus: (opts) => call("desktop.focus", { ...opts }),
          close: (winId, opts) =>
            call("desktop.close", { ...(winId ? { winId } : {}), ...opts }),
          clipboard: (opts) => call("desktop.clipboard", { ...opts }),
        };
        try {
          return await runDeskScript(
            code,
            api,
            {
              space,
              mode,
              timeoutMs: optFiniteNumber(params.timeoutMs),
            },
            desktopApi,
          );
        } finally {
          scriptLife.abort();
        }
      }

      case "browser.stop": {
        await this.lifecycle.stopMode(mode);
        this.spaces.clearMode(mode);
        return { stopped: true, mode };
      }

      default:
        throw new DeskError("UNKNOWN_METHOD", `Unknown RPC method: ${method}`);
    }
  }

  private async invokeBrowser(
    method: string,
    params: Record<string, unknown>,
    ctx: InvokeContext,
  ): Promise<unknown> {
    const { mode, space } = ctx;
    const queueKey = `${mode}:${space}`;
    const run = <T>(fn: () => Promise<T>, opts: { respectPause?: boolean } = {}) =>
      this.queue.run(queueKey, fn, { ...opts, signal: ctx.signal });
    const tabId = typeof params.tabId === "string" && params.tabId ? params.tabId : undefined;
    const allowForeign = params.allowForeign === true;

    switch (method) {
      case "tab.list": {
        // Attach to an already-running Chrome if present, but never launch Chrome as a side effect.
        const cdp = await this.lifecycle.connectIfRunning(mode, false).catch(() => null);
        if (cdp) {
          const targets = await cdp.getPageTargets().catch(() => null);
          if (targets !== null) this.spaces.syncTargets(mode, targets);
        }
        const all = params.all === true;
        return {
          mode,
          space,
          tabs: this.spaces.listTabs(mode, space, all),
        };
      }

      case "tab.new": {
        const url = typeof params.url === "string" && params.url ? params.url : "about:blank";
        return await this.runBrowserMutation(
          ctx,
          { newTab: true, initialUrl: "about:blank" },
          async ({ cdp, tab, sessionId }) => {
            if (url !== "about:blank") {
              const nav = await navigatePage(cdp, sessionId, tab.tabId, url);
              tab.url = nav.url;
              tab.title = nav.title;
              return { ...nav, space, mode };
            }
            return { outcome: "delivered", tabId: tab.tabId, url: tab.url, title: tab.title, space, mode };
          },
        );
      }

      case "tab.use": {
        const targetTabId = String(params.tabId || "");
        if (!targetTabId) throw new DeskError("INVALID_PARAMS", "Missing 'tabId'");
        const claim = params.claim === true;
        return await run(
          async () => {
            const cdp = await this.lifecycle.ensureBrowser(mode);
            this.spaces.syncTargets(mode, await cdp.getPageTargets());
            if (!claim) {
              const tab = this.spaces.setActiveTab(mode, space, targetTabId, allowForeign);
              return { tabId: tab.tabId, url: tab.url, title: tab.title, space: tab.space, mode };
            }
            const candidate = this.spaces.getTab(targetTabId);
            if (!candidate || candidate.mode !== mode) {
              throw new DeskError("TAB_NOT_FOUND", `Tab '${targetTabId}' not found in mode '${mode}'`);
            }
            // Serialize claim on target:<targetId> before own:<mode> (matching lock order) so
            // in-flight reads on a human tab cannot race across ownership transfer.
            const tab = await this.queue.run(
              `target:${candidate.targetId}`,
              async () =>
                await this.ownership.run(`own:${mode}`, async () => {
                  const chosen = this.spaces.setActiveTab(mode, space, targetTabId, allowForeign);
                  if (chosen.space === UNOWNED_SPACE) {
                    return this.spaces.claimTabForSpace(chosen.tabId, space);
                  }
                  return chosen;
                }),
              { respectPause: true, signal: ctx.signal },
            );
            return { tabId: tab.tabId, url: tab.url, title: tab.title, space: tab.space, mode };
          },
          { respectPause: claim },
        );
      }

      case "tab.close": {
        return await run(
          async () => {
            const cdp = await this.lifecycle.ensureBrowser(mode);
            this.spaces.syncTargets(mode, await cdp.getPageTargets());
            const tab = tabId
              ? this.spaces.getTab(tabId)
              : this.spaces.getActiveTab(mode, space);
            if (!tab || tab.mode !== mode) {
              throw new DeskError("TAB_NOT_FOUND", "No matching tab to close");
            }
            if (tab.space !== space && params.force !== true) {
              throw new DeskError(
                "TAB_OWNED_BY_OTHER_SPACE",
                `Refusing to close tab '${tab.tabId}' owned by '${tab.space}' from space '${space}'`,
              );
            }
            await this.queue.run(
              `target:${tab.targetId}`,
              async () => {
                await this.closeTargetsKeepingWorkspaceAlive(mode, cdp, [tab.targetId], false);
              },
              { respectPause: true, signal: ctx.signal },
            );
            return { closed: true, tabId: tab.tabId };
          },
          { respectPause: true },
        );
      }

      case "page.open": {
        const url = String(params.url || "");
        if (!url) throw new DeskError("INVALID_PARAMS", "Missing 'url'");
        return await this.runBrowserMutation(
          ctx,
          {
            tabId,
            newTab: params.newTab === true,
            createIfMissing: true,
            allowForeign,
          },
          async ({ cdp, tab, sessionId }) => {
            const res = await navigatePage(cdp, sessionId, tab.tabId, url);
            tab.url = res.url;
            tab.title = res.title;
            this.spaces.clearRefs(tab.tabId);
            return { ...res, space, mode };
          },
        );
      }

      case "page.snapshot": {
        return await this.runBrowserRead(
          ctx,
          { tabId, allowForeign },
          async ({ cdp, tab, sessionId }) => {
            const snap = await captureAxSnapshot(cdp, sessionId, {
              interactiveOnly: params.interactiveOnly === true,
              maxNodes: optFiniteNumber(params.maxNodes),
              allocateRef: (backendNodeId) => this.spaces.allocateRef(tab.tabId, backendNodeId),
            });
            const snapshotId = this.spaces.storeSnapshotRefs(tab.tabId, snap.refToBackendNodeId);
            const meta = await getPageMeta(cdp, sessionId);
            tab.url = meta.url;
            tab.title = meta.title;

            const out: SnapshotResult = {
              tabId: tab.tabId,
              space,
              mode,
              url: meta.url,
              title: meta.title,
              snapshotId,
              nodeCount: snap.nodes.length,
              text: snap.text,
              refs: snap.nodes.map((n) => ({
                ref: n.ref,
                role: n.role,
                name: n.name,
                ...(n.value !== undefined ? { value: n.value } : {}),
                ...(n.checked !== undefined ? { checked: n.checked } : {}),
                ...(n.disabled ? { disabled: true } : {}),
                ...(n.expanded !== undefined ? { expanded: n.expanded } : {}),
                ...(n.selected ? { selected: true } : {}),
                ...(n.focused ? { focused: true } : {}),
                ...(n.description ? { description: n.description } : {}),
              })),
            };
            return out;
          },
        );
      }

      case "page.read": {
        return await this.runBrowserRead(
          ctx,
          { tabId, allowForeign },
          async ({ cdp, tab, sessionId }) => {
            const maxChars = optFiniteNumber(params.maxChars) ?? 16_000;
            const res = await readPageText(cdp, sessionId, maxChars);
            tab.url = res.url;
            tab.title = res.title;
            return { tabId: tab.tabId, space, mode, ...res };
          },
        );
      }

      case "page.click": {
        let clickCount = 1;
        if (params.clickCount !== undefined) {
          const n = optFiniteNumber(params.clickCount);
          if (n === undefined || !Number.isInteger(n) || n < 1 || n > 3) {
            throw new DeskError("INVALID_PARAMS", "'clickCount' must be an integer between 1 and 3");
          }
          clickCount = n;
        }
        return await this.runBrowserMutation(
          ctx,
          { tabId, createIfMissing: false, allowForeign },
          async ({ cdp, tab, sessionId }) => {
            const backendNodeId = this.resolveRefOrThrow(tab.tabId, params.ref);
            return await clickNode(cdp, sessionId, tab.tabId, backendNodeId, {
              targetId: tab.targetId,
              button:
                params.button === "right" || params.button === "middle"
                  ? params.button
                  : "left",
              clickCount,
              force: params.force === true,
            });
          },
        );
      }

      case "page.hover": {
        return await this.runBrowserMutation(
          ctx,
          { tabId, createIfMissing: false, allowForeign },
          async ({ cdp, tab, sessionId }) => {
            const backendNodeId = this.resolveRefOrThrow(tab.tabId, params.ref);
            return await hoverNode(cdp, sessionId, tab.tabId, backendNodeId, { targetId: tab.targetId });
          },
        );
      }

      case "page.fill": {
        return await this.runBrowserMutation(
          ctx,
          { tabId, createIfMissing: false, allowForeign },
          async ({ cdp, tab, sessionId }) => {
            const backendNodeId = this.resolveRefOrThrow(tab.tabId, params.ref);
            const text = String(params.text ?? "");
            return await fillNode(cdp, sessionId, tab.tabId, backendNodeId, text, {
              targetId: tab.targetId,
              clear: params.clear !== false,
              submit: params.submit === true,
            });
          },
        );
      }

      case "page.select": {
        return await this.runBrowserMutation(
          ctx,
          { tabId, createIfMissing: false, allowForeign },
          async ({ cdp, tab, sessionId }) => {
            const backendNodeId = this.resolveRefOrThrow(tab.tabId, params.ref);
            return await selectOptionNode(cdp, sessionId, tab.tabId, backendNodeId, String(params.value ?? ""));
          },
        );
      }

      case "page.press": {
        const key = String(params.key || "");
        if (!key) throw new DeskError("INVALID_PARAMS", "Missing 'key'");
        return await this.runBrowserMutation(
          ctx,
          { tabId, createIfMissing: false, allowForeign },
          async ({ cdp, tab, sessionId }) =>
            await pressKey(cdp, sessionId, tab.tabId, key, { targetId: tab.targetId }),
        );
      }

      case "page.type": {
        return await this.runBrowserMutation(
          ctx,
          { tabId, createIfMissing: false, allowForeign },
          async ({ cdp, tab, sessionId }) =>
            await typeText(cdp, sessionId, tab.tabId, String(params.text ?? ""), { targetId: tab.targetId }),
        );
      }

      case "page.scroll": {
        return await this.runBrowserMutation(
          ctx,
          { tabId, createIfMissing: false, allowForeign },
          async ({ cdp, tab, sessionId }) => {
            const backendNodeId =
              typeof params.ref === "string" && params.ref.trim()
                ? this.resolveRefOrThrow(tab.tabId, params.ref)
                : undefined;
            return await scrollPage(cdp, sessionId, tab.tabId, {
              deltaX: optFiniteNumber(params.deltaX),
              deltaY: optFiniteNumber(params.deltaY),
              backendNodeId,
            });
          },
        );
      }

      case "page.eval": {
        const expression = String(params.expression || "");
        if (!expression) throw new DeskError("INVALID_PARAMS", "Missing 'expression'");
        return await this.runBrowserMutation(
          ctx,
          { tabId, createIfMissing: false, allowForeign },
          // eval can submit forms / mutate the page, so it must honor a human pause too.
          async ({ cdp, tab, sessionId }) => await evalPage(cdp, sessionId, tab.tabId, expression),
        );
      }

      case "page.wait": {
        // Hold the Space queue while waiting, but acquire `target:${targetId}` only for each
        // poll check (not across sleep intervals) so the owning Space can mutate the tab and
        // satisfy the waited condition without being blocked for up to 60s.
        return await this.queue.run(
          `${ctx.mode}:${ctx.space}`,
          async () => {
            const target = await this.ensureTab(ctx.mode, ctx.space, {
              tabId,
              createIfMissing: false,
              forMutation: false,
              allowForeign,
            });
            const runCheck = async <T>(fn: () => Promise<T>): Promise<T> =>
              await this.queue.run(
                `target:${target.tab.targetId}`,
                async () => {
                  const latest = this.spaces.getTab(target.tab.tabId);
                  if (!latest || latest.mode !== ctx.mode) {
                    throw new DeskError("TAB_NOT_FOUND", `Tab '${target.tab.tabId}' not found in mode '${ctx.mode}'`);
                  }
                  this.assertTabAccess(latest, ctx.space, {
                    forMutation: false,
                    allowForeign,
                  });
                  return await fn();
                },
                { respectPause: false, signal: ctx.signal },
              );
            return await waitForCondition(target.cdp, target.sessionId, target.tab.tabId, {
              timeMs: optFiniteNumber(params.timeMs),
              text: typeof params.text === "string" ? params.text : undefined,
              urlContains: typeof params.urlContains === "string" ? params.urlContains : undefined,
              selector: typeof params.selector === "string" ? params.selector : undefined,
              timeoutMs: optFiniteNumber(params.timeoutMs),
              signal: ctx.signal,
              runCheck,
            });
          },
          { respectPause: false, signal: ctx.signal },
        );
      }

      case "page.screenshot": {
        const outPath = typeof params.outPath === "string" && params.outPath ? params.outPath : undefined;
        if (outPath && !isAbsolute(outPath)) {
          throw new DeskError("INVALID_PARAMS", `'outPath' must be an absolute path (got '${outPath}')`);
        }
        // Screenshots activate the tab inside Chrome (visible to a human who took over), so
        // treat as mutating (honors pause, requires allowForeign on foreign/human tabs, serializes on target).
        return await this.runBrowserMutation(
          ctx,
          { tabId, createIfMissing: false, allowForeign },
          async ({ cdp, tab, sessionId }) =>
            await captureScreenshot(cdp, sessionId, tab.tabId, this.config.shotsDir, {
              targetId: tab.targetId,
              outPath,
              fullPage: params.fullPage === true,
              includeBase64: params.includeBase64 === true,
              skipActivateWait: mode === "ephemeral",
            }),
        );
      }

      case "page.console": {
        const wantClear = params.clear === true;
        if (wantClear) {
          return await this.runBrowserMutation(
            ctx,
            { tabId, createIfMissing: false, allowForeign },
            async ({ tab }) => {
              const entries = this.telemetry.getEntries(tab.targetId, {
                onlyErrors: params.onlyErrors === true,
                limit: optFiniteNumber(params.limit) ?? 50,
              });
              this.telemetry.clear(tab.targetId);
              return { tabId: tab.tabId, count: entries.length, entries };
            },
          );
        }
        return await this.runBrowserRead(ctx, { tabId, allowForeign }, async ({ tab }) => {
          const entries = this.telemetry.getEntries(tab.targetId, {
            onlyErrors: params.onlyErrors === true,
            limit: optFiniteNumber(params.limit) ?? 50,
          });
          return { tabId: tab.tabId, count: entries.length, entries };
        });
      }

      case "page.viewport": {
        const width = Number(params.width);
        const height = Number(params.height);
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
          throw new DeskError("INVALID_PARAMS", "Valid numeric 'width' and 'height' are required");
        }
        return await this.runBrowserMutation(
          ctx,
          { tabId, createIfMissing: false, allowForeign },
          async ({ cdp, tab, sessionId }) =>
            await setViewport(cdp, sessionId, tab.tabId, {
              width,
              height,
              deviceScaleFactor: optFiniteNumber(params.deviceScaleFactor),
              mobile: params.mobile === true,
            }),
        );
      }

      default:
        throw new DeskError("UNKNOWN_METHOD", `Unknown RPC method: ${method}`);
    }
  }

  private async invokeDesktop(
    method: string,
    params: Record<string, unknown>,
    ctx: InvokeContext,
  ): Promise<unknown> {
    const { space } = ctx;
    const desktopQueueKey = `desktop:${space}`;
    const runDesktop = <T>(fn: () => Promise<T>, opts: { respectPause?: boolean } = {}) =>
      this.queue.run(desktopQueueKey, fn, { ...opts, signal: ctx.signal });
    const runSeat = <T>(fn: () => Promise<T>, opts: { respectPause?: boolean } = {}) =>
      this.queue.run(SEAT_QUEUE_KEY, fn, { ...opts, signal: ctx.signal });

    switch (method) {

      case "desktop.windows": {
        this.desktop.touch(space);
        const windows = await this.desktop.listWindows(space, params.all === true);
        return { space, windows };
      }

      case "desktop.launch": {
        const cmd = String(params.cmd || "").trim();
        if (!cmd) throw new DeskError("INVALID_PARAMS", "Missing 'cmd'");
        const args = parseStringArray(params.args, "args");
        const env = parseEnvRecord(params.env);
        const size = parseNumberPair(params.size, "size");
        return await runDesktop(
          async () =>
            await this.desktop.launchApp(space, {
              cmd,
              args,
              cwd: typeof params.cwd === "string" && params.cwd ? params.cwd : undefined,
              env,
              enableIme: params.enableIme === true,
              float: params.float === true,
              size,
              waitWindow: params.waitWindow !== false,
              timeoutMs: optFiniteNumber(params.timeoutMs),
              signal: ctx.signal,
            }),
          { respectPause: true },
        );
      }

      case "desktop.use": {
        const winId = String(params.winId || "");
        if (!winId) throw new DeskError("INVALID_PARAMS", "Missing 'winId'");
        const claim = params.claim === true;
        return await runDesktop(
          async () => {
            const window = await this.desktop.useWindow(space, winId, {
              claim,
              allowForeign: params.allowForeign === true,
            });
            return { outcome: "delivered", window };
          },
          { respectPause: claim },
        );
      }

      case "desktop.wait": {
        // Observational wait runs outside desktop:${space} queue so it never blocks a concurrent
        // desktop.launch or desktop.close in the same Space (syncWindows is internally serialized).
        this.desktop.touch(space);
        return await this.desktop.waitForWindow(space, {
          winId: typeof params.winId === "string" && params.winId ? params.winId : undefined,
          appClass:
            typeof params.appClass === "string"
              ? params.appClass
              : typeof params.class === "string"
                ? params.class
                : undefined,
          titleContains:
            typeof params.titleContains === "string"
              ? params.titleContains
              : typeof params.title === "string"
                ? params.title
                : undefined,
          text: typeof params.text === "string" && params.text ? params.text : undefined,
          role: typeof params.role === "string" && params.role ? params.role : undefined,
          gone: params.gone === true,
          all: params.all === true,
          allowForeign: params.allowForeign === true,
          timeMs: optFiniteNumber(params.timeMs),
          timeoutMs: optFiniteNumber(params.timeoutMs),
          signal: ctx.signal,
          waitIfPaused: async () => {
            if (!this.queue.isPaused) return false;
            await this.queue.waitIfPaused(true, undefined, ctx.signal);
            return true;
          },
        });
      }

      case "desktop.snapshot": {
        const winId = typeof params.winId === "string" && params.winId ? params.winId : undefined;
        return await runDesktop(async () => {
          const win = await this.resolveReadableDesktopWindow(
            space,
            winId,
            params.allowForeign === true,
            ctx.signal,
          );
          const matchCtx = this.desktop.getAtspiMatchContext(win);
          return await captureDesktopSnapshot(
            win,
            {
              ...matchCtx,
              interactiveOnly: params.interactiveOnly === true,
              maxNodes: optFiniteNumber(params.maxNodes),
              allocateRef: (nodeKey) => this.desktop.allocateUiRef(win.winId, nodeKey),
              storeSnapshot: (refTargets) =>
                this.desktop.storeWindowSnapshotRefs(win.winId, refTargets),
              signal: ctx.signal,
            },
            this.desktop.getAtspiRunner(),
          );
        });
      }

      case "desktop.read": {
        const winId = typeof params.winId === "string" && params.winId ? params.winId : undefined;
        return await runDesktop(async () => {
          const win = await this.resolveReadableDesktopWindow(
            space,
            winId,
            params.allowForeign === true,
            ctx.signal,
          );
          const matchCtx = this.desktop.getAtspiMatchContext(win);
          return await readDesktopWindowText(
            win,
            {
              ...matchCtx,
              maxChars: optFiniteNumber(params.maxChars) ?? 16_000,
              signal: ctx.signal,
            },
            this.desktop.getAtspiRunner(),
          );
        });
      }

      case "desktop.click": {
        normalizeUiRef(params.ref);
        return await runDesktop(
          async () => {
            const { win, ref, entry } = await this.desktop.resolveAtspiActionTarget(space, {
              winId: typeof params.winId === "string" && params.winId ? params.winId : undefined,
              ref: params.ref,
              allowForeign: params.allowForeign === true,
            });
            if (!entry) {
              return this.staleDesktopRefResult(win, ref);
            }
            const matchCtx = this.desktop.getAtspiMatchContext(win);
            const res = await clickDesktopRef(
              win,
              entry,
              {
                ...matchCtx,
                action:
                  typeof params.action === "string" && params.action.trim()
                    ? params.action.trim()
                    : undefined,
                signal: ctx.signal,
              },
              this.desktop.getAtspiRunner(),
            );
            if (res.outcome === "delivered") {
              await sleep(40);
              await this.desktop.syncWindows().catch(() => {});
            }
            return res;
          },
          { respectPause: true },
        );
      }

      case "desktop.fill": {
        normalizeUiRef(params.ref);
        if (typeof params.text !== "string") {
          throw new DeskError("INVALID_PARAMS", "Missing or non-string 'text'");
        }
        const text = params.text;
        const submit = params.submit === true;
        return await runDesktop(
          async () => {
            const { win, ref, entry } = await this.desktop.resolveAtspiActionTarget(space, {
              winId: typeof params.winId === "string" && params.winId ? params.winId : undefined,
              ref: params.ref,
              allowForeign: params.allowForeign === true,
            });
            if (!entry) {
              return this.staleDesktopRefResult(win, ref);
            }
            const matchCtx = this.desktop.getAtspiMatchContext(win);
            const res = await fillDesktopRef(
              win,
              entry,
              text,
              {
                ...matchCtx,
                clear: params.clear !== false,
                submit,
                signal: ctx.signal,
              },
              this.desktop.getAtspiRunner(),
              this.desktop.getExec(),
            );
            if (res.outcome === "delivered" && submit) {
              await sleep(40);
              await this.desktop.syncWindows().catch(() => {});
            }
            return res;
          },
          { respectPause: true },
        );
      }

      case "desktop.shot": {
        const outPath = typeof params.outPath === "string" && params.outPath ? params.outPath : undefined;
        if (outPath && !isAbsolute(outPath)) {
          throw new DeskError("INVALID_PARAMS", `'outPath' must be an absolute path (got '${outPath}')`);
        }
        const output = typeof params.output === "string" && params.output ? params.output : undefined;
        const region = typeof params.region === "string" && params.region ? params.region : undefined;
        const winId = typeof params.winId === "string" && params.winId ? params.winId : undefined;
        const scale = optFiniteNumber(params.scale);

        if ((winId ? 1 : 0) + (output ? 1 : 0) + (region ? 1 : 0) > 1) {
          throw new DeskError(
            "INVALID_PARAMS",
            "Specify at most one capture target: 'winId', 'output', or 'region'",
          );
        }

        return await runDesktop(
          async () => {
            if (output || region) {
              // Full-output and screen-region captures show the user's foreground desktop, so honor pause.
              await this.queue.waitIfPaused(true, undefined, ctx.signal);
              return await captureDesktopShot(
                this.config.shotsDir,
                {
                  output,
                  region,
                  scale,
                  outPath,
                  includeBase64: params.includeBase64 === true,
                },
                this.desktop.getExec(),
              );
            }

            const win = await this.resolveReadableDesktopWindow(
              space,
              winId,
              params.allowForeign === true,
              ctx.signal,
            );
            return await captureDesktopShot(
              this.config.shotsDir,
              {
                win,
                scale,
                outPath,
                includeBase64: params.includeBase64 === true,
              },
              this.desktop.getExec(),
            );
          },
          { respectPause: Boolean(output || region) },
        );
      }

      case "desktop.key": {
        const rawKey = typeof params.key === "string" ? params.key : "";
        if (!rawKey || (rawKey !== " " && !rawKey.trim())) {
          throw new DeskError("INVALID_PARAMS", "Missing 'key'");
        }
        return await runDesktop(
          async () => {
            const win = await this.desktop.resolveTargetWindow(space, {
              winId: typeof params.winId === "string" && params.winId ? params.winId : undefined,
              forMutation: true,
              allowForeign: params.allowForeign === true,
            });
            return await pressWindowKey(win, rawKey, this.desktop.getExec());
          },
          { respectPause: true },
        );
      }

      case "desktop.type": {
        if (params.text === undefined || params.text === null) {
          throw new DeskError("INVALID_PARAMS", "Missing 'text'");
        }
        const text = String(params.text);
        const focus = params.focus === true;
        return await runDesktop(
          async () => {
            const win = await this.desktop.resolveTargetWindow(space, {
              winId: typeof params.winId === "string" && params.winId ? params.winId : undefined,
              forMutation: true,
              allowForeign: params.allowForeign === true,
            });
            const opts = {
              delayMs: optFiniteNumber(params.delayMs),
              submit: params.submit === true,
              focus,
              hyprWorkspace: this.config.hyprWorkspace,
              signal: ctx.signal,
            };
            const touchesSeat = focus || !isPrintableUsAscii(text);
            if (touchesSeat) {
              return await runSeat(
                async () => await typeWindowText(win, text, opts, this.desktop.getExec()),
                { respectPause: true },
              );
            }
            return await typeWindowText(win, text, opts, this.desktop.getExec());
          },
          { respectPause: true },
        );
      }

      case "desktop.focus":
      case "desktop.configure": {
        const isFocusAlias = method === "desktop.focus";
        const resize = parseNumberPair(params.resize, "resize");
        const move = parseNumberPair(params.move, "move");
        const workspace =
          typeof params.workspace === "string" && params.workspace ? params.workspace : undefined;
        const focus = isFocusAlias ? true : params.focus === true;
        const silent = params.silent !== false;
        const touchesSeat = focus || Boolean(workspace && !silent);

        return await runDesktop(
          async () => {
            const execConfigure = async () =>
              await this.desktop.configureWindow(space, {
                winId: typeof params.winId === "string" && params.winId ? params.winId : undefined,
                resize,
                move,
                workspace,
                silent,
                float: typeof params.float === "boolean" ? params.float : undefined,
                fullscreen: typeof params.fullscreen === "boolean" ? params.fullscreen : undefined,
                center: params.center === true,
                focus,
                allowForeign: params.allowForeign === true,
              });
            if (touchesSeat) {
              return await runSeat(execConfigure, { respectPause: true });
            }
            return await execConfigure();
          },
          { respectPause: true },
        );
      }

      case "desktop.close": {
        return await runDesktop(
          async () =>
            await this.desktop.closeWindow(space, {
              winId: typeof params.winId === "string" && params.winId ? params.winId : undefined,
              force: params.force === true,
              allowForeign: params.allowForeign === true,
              signal: ctx.signal,
            }),
          { respectPause: true },
        );
      }

      case "desktop.clipboard": {
        const rawAction = params.action;
        const action =
          rawAction === undefined || rawAction === null || rawAction === ""
            ? params.text !== undefined
              ? "set"
              : "get"
            : String(rawAction);
        const primary = params.primary === true;
        const exec = this.desktop.getExec();

        if (action === "get") {
          return await runSeat(async () => await getClipboard({ primary }, exec), {
            respectPause: true,
          });
        }
        if (action === "set") {
          if (params.text === undefined || params.text === null) {
            throw new DeskError("INVALID_PARAMS", "Missing 'text' for clipboard set");
          }
          const text = String(params.text);
          return await runSeat(
            async () =>
              await setClipboard(text, { sensitive: params.sensitive === true, primary }, exec),
            { respectPause: true },
          );
        }
        if (action === "clear") {
          return await runSeat(async () => await clearClipboard({ primary }, exec), {
            respectPause: true,
          });
        }
        throw new DeskError(
          "INVALID_PARAMS",
          `Invalid clipboard action '${action}' (expected 'get', 'set', or 'clear')`,
        );
      }

      default:
        throw new DeskError("UNKNOWN_METHOD", `Unknown RPC method: ${method}`);
    }
  }

  async shutdown(): Promise<void> {
    clearInterval(this.reaper);
    this.desktop.dispose();
    disposeWarmScriptWorker();
    disposeReusableAtspiHelper();
    await this.lifecycle.shutdown();
  }
}
