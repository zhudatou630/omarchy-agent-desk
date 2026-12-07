import type { DeskConfig } from "../shared/config.ts";
import type { BrowserMode, SnapshotResult } from "../shared/protocol.ts";
import { isAbsolute } from "node:path";
import { normalizeSpaceName, sleep } from "../shared/util.ts";
import { DeskError } from "../shared/errors.ts";
import { BrowserLifecycle } from "./lifecycle.ts";
import { SpaceManager, UNOWNED_SPACE } from "./spaces.ts";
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
  pressKey,
  scrollPage,
  selectOptionNode,
  setViewport,
  typeText,
  waitForCondition,
} from "../browser/actions.ts";
import { runDeskScript, type ScriptDeskApi } from "../browser/runner.ts";
import {
  getAgentWindowState,
  notifyHuman,
  toggleSpecialWorkspace,
} from "../hyprland/workspace.ts";

export { DeskError };

const SPACE_REAP_INTERVAL_MS = 10 * 60_000;

async function waitForTargetsGone(cdp: CdpClient, targetIds: string[], timeoutMs = 3000): Promise<void> {
  const ids = new Set(targetIds);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const live = await cdp.getPageTargets();
    if (!live.some((t) => ids.has(t.targetId))) return;
    await sleep(50);
  }
}

export class DeskCore {
  readonly config: DeskConfig;
  readonly telemetry: TelemetryStore;
  readonly lifecycle: BrowserLifecycle;
  readonly spaces: SpaceManager;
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
    this.queue = new SpaceQueue();

    this.lifecycle.onClientReady((mode, cdp) => {
      // The same CdpClient instance is reused across reconnects; bind its listener only once.
      if (this.boundClients.has(cdp)) return;
      this.boundClients.add(cdp);
      this.spaces.bindCdpEvents(mode, cdp);
    });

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
    if (space === UNOWNED_SPACE) {
      throw new DeskError(
        "INVALID_PARAMS",
        `'${UNOWNED_SPACE}' is reserved for tabs the agent does not own; pass tabId (or tab.use --claim) instead`,
      );
    }
    return space;
  }

  private async ensureTab(
    mode: BrowserMode,
    space: string,
    opts: { tabId?: string; createIfMissing?: boolean; newTab?: boolean; initialUrl?: string } = {},
  ) {
    const cdp = await this.lifecycle.ensureBrowser(mode);
    this.spaces.syncTargets(mode, await cdp.getPageTargets());
    this.spaces.touch(mode, space);
    const initialUrl = opts.initialUrl || "about:blank";

    const createOwnedTab = async () => {
      const targetId = await cdp.createTarget(initialUrl);
      return this.spaces.registerTarget(mode, space, { targetId, url: initialUrl, title: "" });
    };

    let tab;
    if (opts.newTab) {
      tab = await this.ownership.run(`own:${mode}`, createOwnedTab);
    } else if (opts.tabId) {
      tab = this.spaces.getTab(opts.tabId);
      if (!tab || tab.mode !== mode) {
        throw new DeskError("TAB_NOT_FOUND", `Tab '${opts.tabId}' not found in mode '${mode}'`);
      }
      if (tab.space !== space && tab.space !== UNOWNED_SPACE) {
        throw new DeskError(
          "TAB_OWNED_BY_OTHER_SPACE",
          `Tab '${opts.tabId}' belongs to space '${tab.space}', not '${space}'`,
        );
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

    const sessionId = await cdp.attachTarget(tab.targetId);
    return { cdp, tab, sessionId };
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

  /** Close a Space's tabs in every mode where it exists (used when an MCP session ends). */
  async releaseSpace(rawSpace: string): Promise<void> {
    const space = normalizeSpaceName(rawSpace);
    if (space === UNOWNED_SPACE) return;
    for (const mode of ["workspace", "ephemeral"] as const) {
      if (this.spaces.hasSpace(mode, space)) {
        await this.invoke("space.close", { mode, space }).catch(() => {});
      }
    }
  }

  private async reapIdleSpaces(): Promise<void> {
    if (this.reaping || this.queue.isPaused) return;
    this.reaping = true;
    try {
      for (const { mode, name } of this.spaces.getIdleSpaces(this.config.spaceIdleMs)) {
        await this.invoke("space.close", { mode, space: name }).catch(() => {});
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

  /**
   * ctx.signal (internal, used by desk run): once aborted, queued actions that have not started yet
   * are rejected instead of executed, so a timed-out script cannot fire stale clicks later.
   */
  async invoke(
    method: string,
    params: Record<string, unknown> = {},
    ctx: { signal?: AbortSignal } = {},
  ): Promise<unknown> {
    const mode = this.parseMode(params.mode);
    const space = this.parseSpace(params.space);
    const queueKey = `${mode}:${space}`;
    const run = <T>(fn: () => Promise<T>, opts: { respectPause?: boolean } = {}) =>
      this.queue.run(queueKey, fn, { ...opts, signal: ctx.signal });

    switch (method) {
      case "status": {
        for (const m of ["workspace", "ephemeral"] as const) {
          const cdp = await this.lifecycle.connectIfRunning(m).catch(() => null);
          if (cdp) this.spaces.syncTargets(m, await cdp.getPageTargets().catch(() => []));
        }
        const hypr = await getAgentWindowState(
          this.config.chromeClass,
          this.config.hyprWorkspace,
        );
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
        for (const m of ["workspace", "ephemeral"] as const) {
          const cdp = await this.lifecycle.connectIfRunning(m).catch(() => null);
          if (cdp) this.spaces.syncTargets(m, await cdp.getPageTargets().catch(() => []));
        }
        return { spaces: this.spaces.listSpaces() };
      }

      case "space.close": {
        return await run(async () => {
          const cdp = this.lifecycle.getClientIfConnected(mode);
          const tabs = this.spaces.getSpaceTabs(mode, space);
          let closed = 0;
          if (cdp && tabs.length > 0) {
            await this.closeTargetsKeepingWorkspaceAlive(mode, cdp, tabs.map((t) => t.targetId), true);
            closed = tabs.length;
          }
          this.spaces.deleteSpaceRecord(mode, space);
          return { space, mode, closedTabs: closed };
        }, { respectPause: true });
      }

      case "tab.list": {
        // Attach to an already-running Chrome if present, but never launch Chrome as a side effect.
        const cdp = await this.lifecycle.connectIfRunning(mode).catch(() => null);
        if (cdp) this.spaces.syncTargets(mode, await cdp.getPageTargets());
        const all = params.all === true;
        return {
          mode,
          space,
          tabs: this.spaces.listTabs(mode, space, all),
        };
      }

      case "tab.new": {
        return await run(
          async () => {
            const url = typeof params.url === "string" && params.url ? params.url : "about:blank";
            const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
              newTab: true,
              initialUrl: "about:blank",
            });
            if (url !== "about:blank") {
              const nav = await navigatePage(cdp, sessionId, tab.tabId, url);
              tab.url = nav.url;
              tab.title = nav.title;
              return { ...nav, space, mode };
            }
            return { outcome: "delivered", tabId: tab.tabId, url: tab.url, title: tab.title, space, mode };
          },
          { respectPause: true },
        );
      }

      case "tab.use": {
        const tabId = String(params.tabId || "");
        if (!tabId) throw new DeskError("INVALID_PARAMS", "Missing 'tabId'");
        const cdp = await this.lifecycle.ensureBrowser(mode);
        this.spaces.syncTargets(mode, await cdp.getPageTargets());
        const tab = this.spaces.setActiveTab(mode, space, tabId, params.allowForeign === true);
        if (params.claim === true && tab.space === "human") {
          this.spaces.claimTabForSpace(tab.tabId, space);
        }
        return { tabId: tab.tabId, url: tab.url, title: tab.title, space: tab.space, mode };
      }

      case "tab.close": {
        return await run(
          async () => {
            const cdp = await this.lifecycle.ensureBrowser(mode);
            this.spaces.syncTargets(mode, await cdp.getPageTargets());
            const tab =
              typeof params.tabId === "string" && params.tabId
                ? this.spaces.getTab(params.tabId)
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
            await this.closeTargetsKeepingWorkspaceAlive(mode, cdp, [tab.targetId], false);
            return { closed: true, tabId: tab.tabId };
          },
          { respectPause: true },
        );
      }

      case "page.open": {
        const url = String(params.url || "");
        if (!url) throw new DeskError("INVALID_PARAMS", "Missing 'url'");
        return await run(
          async () => {
            const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
              tabId: typeof params.tabId === "string" ? params.tabId : undefined,
              newTab: params.newTab === true,
              createIfMissing: true,
            });
            const res = await navigatePage(cdp, sessionId, tab.tabId, url);
            tab.url = res.url;
            tab.title = res.title;
            this.spaces.clearRefs(tab.tabId);
            return { ...res, space, mode };
          },
          { respectPause: true },
        );
      }

      case "page.snapshot": {
        return await run(async () => {
          const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
            tabId: typeof params.tabId === "string" ? params.tabId : undefined,
            createIfMissing: false,
          });
          const snap = await captureAxSnapshot(cdp, sessionId, {
            interactiveOnly: params.interactiveOnly === true,
            maxNodes: typeof params.maxNodes === "number" ? params.maxNodes : undefined,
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
        });
      }

      case "page.read": {
        return await run(async () => {
          const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
            tabId: typeof params.tabId === "string" ? params.tabId : undefined,
            createIfMissing: false,
          });
          const maxChars = typeof params.maxChars === "number" ? params.maxChars : 16_000;
          const res = await readPageText(cdp, sessionId, maxChars);
          tab.url = res.url;
          tab.title = res.title;
          return { tabId: tab.tabId, space, mode, ...res };
        });
      }

      case "page.click": {
        return await run(
          async () => {
            const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
              tabId: typeof params.tabId === "string" ? params.tabId : undefined,
              createIfMissing: false,
            });
            const backendNodeId = this.resolveRefOrThrow(tab.tabId, params.ref);
            return await clickNode(cdp, sessionId, tab.tabId, backendNodeId, {
              targetId: tab.targetId,
              button:
                params.button === "right" || params.button === "middle"
                  ? params.button
                  : "left",
              clickCount: typeof params.clickCount === "number" ? params.clickCount : 1,
              force: params.force === true,
            });
          },
          { respectPause: true },
        );
      }

      case "page.hover": {
        return await run(
          async () => {
            const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
              tabId: typeof params.tabId === "string" ? params.tabId : undefined,
              createIfMissing: false,
            });
            const backendNodeId = this.resolveRefOrThrow(tab.tabId, params.ref);
            return await hoverNode(cdp, sessionId, tab.tabId, backendNodeId, { targetId: tab.targetId });
          },
          { respectPause: true },
        );
      }

      case "page.fill": {
        return await run(
          async () => {
            const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
              tabId: typeof params.tabId === "string" ? params.tabId : undefined,
              createIfMissing: false,
            });
            const backendNodeId = this.resolveRefOrThrow(tab.tabId, params.ref);
            const text = String(params.text ?? "");
            return await fillNode(cdp, sessionId, tab.tabId, backendNodeId, text, {
              targetId: tab.targetId,
              clear: params.clear !== false,
              submit: params.submit === true,
            });
          },
          { respectPause: true },
        );
      }

      case "page.select": {
        return await run(
          async () => {
            const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
              tabId: typeof params.tabId === "string" ? params.tabId : undefined,
              createIfMissing: false,
            });
            const backendNodeId = this.resolveRefOrThrow(tab.tabId, params.ref);
            return await selectOptionNode(cdp, sessionId, tab.tabId, backendNodeId, String(params.value ?? ""));
          },
          { respectPause: true },
        );
      }

      case "page.press": {
        const key = String(params.key || "");
        if (!key) throw new DeskError("INVALID_PARAMS", "Missing 'key'");
        return await run(
          async () => {
            const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
              tabId: typeof params.tabId === "string" ? params.tabId : undefined,
              createIfMissing: false,
            });
            return await pressKey(cdp, sessionId, tab.tabId, key, { targetId: tab.targetId });
          },
          { respectPause: true },
        );
      }

      case "page.type": {
        return await run(
          async () => {
            const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
              tabId: typeof params.tabId === "string" ? params.tabId : undefined,
              createIfMissing: false,
            });
            return await typeText(cdp, sessionId, tab.tabId, String(params.text ?? ""), { targetId: tab.targetId });
          },
          { respectPause: true },
        );
      }

      case "page.scroll": {
        return await run(
          async () => {
            const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
              tabId: typeof params.tabId === "string" ? params.tabId : undefined,
              createIfMissing: false,
            });
            const backendNodeId =
              typeof params.ref === "string" && params.ref.trim()
                ? this.resolveRefOrThrow(tab.tabId, params.ref)
                : undefined;
            return await scrollPage(cdp, sessionId, tab.tabId, {
              deltaX: typeof params.deltaX === "number" ? params.deltaX : undefined,
              deltaY: typeof params.deltaY === "number" ? params.deltaY : undefined,
              backendNodeId,
            });
          },
          { respectPause: true },
        );
      }

      case "page.eval": {
        const expression = String(params.expression || "");
        if (!expression) throw new DeskError("INVALID_PARAMS", "Missing 'expression'");
        return await run(
          async () => {
            const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
              tabId: typeof params.tabId === "string" ? params.tabId : undefined,
              createIfMissing: false,
            });
            return await evalPage(cdp, sessionId, tab.tabId, expression);
          },
          // eval can submit forms / mutate the page, so it must honor a human pause too.
          { respectPause: true },
        );
      }

      case "page.wait": {
        return await run(async () => {
          const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
            tabId: typeof params.tabId === "string" ? params.tabId : undefined,
            createIfMissing: false,
          });
          return await waitForCondition(cdp, sessionId, tab.tabId, {
            timeMs: typeof params.timeMs === "number" ? params.timeMs : undefined,
            text: typeof params.text === "string" ? params.text : undefined,
            urlContains: typeof params.urlContains === "string" ? params.urlContains : undefined,
            selector: typeof params.selector === "string" ? params.selector : undefined,
            timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined,
          });
        });
      }

      case "page.screenshot": {
        const outPath = typeof params.outPath === "string" && params.outPath ? params.outPath : undefined;
        if (outPath && !isAbsolute(outPath)) {
          throw new DeskError("INVALID_PARAMS", `'outPath' must be an absolute path (got '${outPath}')`);
        }
        return await run(async () => {
          const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
            tabId: typeof params.tabId === "string" ? params.tabId : undefined,
            createIfMissing: false,
          });
          return await captureScreenshot(cdp, sessionId, tab.tabId, this.config.shotsDir, {
            targetId: tab.targetId,
            outPath,
            fullPage: params.fullPage === true,
            includeBase64: params.includeBase64 === true,
          });
          // Screenshots activate the tab inside Chrome (visible to a human who took over), so honor pause.
        }, { respectPause: true });
      }

      case "page.console": {
        return await run(async () => {
          const { tab } = await this.ensureTab(mode, space, {
            tabId: typeof params.tabId === "string" ? params.tabId : undefined,
            createIfMissing: false,
          });
          const entries = this.telemetry.getEntries(tab.targetId, {
            onlyErrors: params.onlyErrors === true,
            limit: typeof params.limit === "number" ? params.limit : 50,
          });
          if (params.clear === true) {
            this.telemetry.clear(tab.targetId);
          }
          return { tabId: tab.tabId, count: entries.length, entries };
        });
      }

      case "page.viewport": {
        const width = Number(params.width);
        const height = Number(params.height);
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
          throw new DeskError("INVALID_PARAMS", "Valid numeric 'width' and 'height' are required");
        }
        return await run(
          async () => {
            const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
              tabId: typeof params.tabId === "string" ? params.tabId : undefined,
              createIfMissing: false,
            });
            return await setViewport(cdp, sessionId, tab.tabId, {
              width,
              height,
              deviceScaleFactor:
                typeof params.deviceScaleFactor === "number" ? params.deviceScaleFactor : undefined,
              mobile: params.mobile === true,
            });
          },
          { respectPause: true },
        );
      }

      case "script.run": {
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
          useTab: (tabId) => call("tab.use", { tabId }),
          closeTab: (tabId) => call("tab.close", { tabId }),
          console: (opts) => call("page.console", { ...opts }),
          viewport: (width, height, opts) => call("page.viewport", { width, height, ...opts }),
          notifyHuman: (message) => call("human.notify", { message }),
        };
        try {
          return await runDeskScript(code, api, {
            space,
            mode,
            timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined,
          });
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

  async shutdown(): Promise<void> {
    clearInterval(this.reaper);
    await this.lifecycle.shutdown();
  }
}
