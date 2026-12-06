import type { DeskConfig } from "../shared/config.ts";
import type { BrowserMode, SnapshotResult } from "../shared/protocol.ts";
import { normalizeSpaceName } from "../shared/util.ts";
import { BrowserLifecycle } from "./lifecycle.ts";
import { SpaceManager } from "./spaces.ts";
import { SpaceQueue } from "./queue.ts";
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

export class DeskError extends Error {
  code: string;
  detail?: unknown;

  constructor(code: string, message: string, detail?: unknown) {
    super(message);
    this.name = "DeskError";
    this.code = code;
    this.detail = detail;
  }
}

export class DeskCore {
  readonly config: DeskConfig;
  readonly telemetry: TelemetryStore;
  readonly lifecycle: BrowserLifecycle;
  readonly spaces: SpaceManager;
  readonly queue: SpaceQueue;

  constructor(config: DeskConfig) {
    this.config = config;
    this.telemetry = new TelemetryStore();
    this.lifecycle = new BrowserLifecycle(config, this.telemetry);
    this.spaces = new SpaceManager();
    this.queue = new SpaceQueue();

    this.lifecycle.onClientReady((mode, cdp) => {
      this.spaces.bindCdpEvents(mode, cdp);
    });
  }

  private parseMode(raw: unknown): BrowserMode {
    return raw === "ephemeral" ? "ephemeral" : "workspace";
  }

  private parseSpace(raw: unknown): string {
    return normalizeSpaceName(raw);
  }

  private async ensureTab(
    mode: BrowserMode,
    space: string,
    opts: { tabId?: string; createIfMissing?: boolean; newTab?: boolean; initialUrl?: string } = {},
  ) {
    const cdp = await this.lifecycle.ensureBrowser(mode);
    const liveTargets = await cdp.getPageTargets();
    this.spaces.syncTargets(mode, liveTargets);

    if (opts.newTab) {
      const targetId = await cdp.createTarget(opts.initialUrl || "about:blank");
      const tab = this.spaces.registerTarget(mode, space, {
        targetId,
        url: opts.initialUrl || "about:blank",
        title: "",
      });
      const sessionId = await cdp.attachTarget(targetId);
      return { cdp, tab, sessionId };
    }

    if (opts.tabId) {
      const tab = this.spaces.getTab(opts.tabId);
      if (!tab || tab.mode !== mode) {
        throw new DeskError("TAB_NOT_FOUND", `Tab '${opts.tabId}' not found in mode '${mode}'`);
      }
      if (tab.space !== space && tab.space !== "human") {
        throw new DeskError(
          "TAB_OWNED_BY_OTHER_SPACE",
          `Tab '${opts.tabId}' belongs to space '${tab.space}', not '${space}'`,
        );
      }
      const sessionId = await cdp.attachTarget(tab.targetId);
      return { cdp, tab, sessionId };
    }

    let tab = this.spaces.getActiveTab(mode, space);
    if (!tab) {
      // Reuse an empty initial about:blank tab if there's only one untouched tab and no spaces yet
      const blankHuman =
        mode === "workspace"
          ? this.spaces
              .getSpaceTabs(mode, "human")
              .find((t) => t.url === "about:blank" || t.url === "chrome://newtab/")
          : this.spaces.getSpaceTabs(mode, "default")[0];

      if (blankHuman && (opts.createIfMissing ?? true)) {
        tab = this.spaces.claimTabForSpace(blankHuman.tabId, space);
      } else if (opts.createIfMissing ?? true) {
        const targetId = await cdp.createTarget(opts.initialUrl || "about:blank");
        tab = this.spaces.registerTarget(mode, space, {
          targetId,
          url: opts.initialUrl || "about:blank",
          title: "",
        });
      } else {
        throw new DeskError(
          "NO_ACTIVE_TAB",
          `Space '${space}' has no open tab in mode '${mode}'. Call open or tab.new first.`,
        );
      }
    }

    const sessionId = await cdp.attachTarget(tab.targetId);
    return { cdp, tab, sessionId };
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

  async invoke(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const mode = this.parseMode(params.mode);
    const space = this.parseSpace(params.space);
    const queueKey = `${mode}:${space}`;

    switch (method) {
      case "status": {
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
        const notified = await notifyHuman(
          title,
          `${message} (Press Super+Alt+A to toggle agent workspace)`,
          "normal",
        );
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
        return { spaces: this.spaces.listSpaces() };
      }

      case "space.close": {
        return await this.queue.run(queueKey, async () => {
          const cdp = this.lifecycle.getClientIfConnected(mode);
          const tabs = this.spaces.getSpaceTabs(mode, space);
          let closed = 0;
          if (cdp && tabs.length > 0) {
            const liveTargets = await cdp.getPageTargets();
            const closingIds = new Set(tabs.map((t) => t.targetId));
            const remaining = liveTargets.filter((t) => !closingIds.has(t.targetId));
            // Keep persistent workspace Chrome alive if closing this Space would close the last tab
            if (mode === "workspace" && remaining.length === 0) {
              const placeholderId = await cdp.createTarget("about:blank");
              this.spaces.registerTarget(mode, "human", { targetId: placeholderId, url: "about:blank", title: "" }, false);
            }
            for (const tab of tabs) {
              await cdp.closeTarget(tab.targetId).catch(() => {});
              this.spaces.forgetTarget(tab.targetId);
              closed++;
            }
          }
          this.spaces.deleteSpaceRecord(mode, space);
          return { space, mode, closedTabs: closed };
        });
      }

      case "tab.list": {
        const cdp = await this.lifecycle.ensureBrowser(mode);
        const liveTargets = await cdp.getPageTargets();
        this.spaces.syncTargets(mode, liveTargets);
        const all = params.all === true;
        return {
          mode,
          space,
          tabs: this.spaces.listTabs(mode, space, all),
        };
      }

      case "tab.new": {
        return await this.queue.run(
          queueKey,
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
          { mutating: true },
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
        return await this.queue.run(
          queueKey,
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
            if (mode === "workspace") {
              const liveTargets = await cdp.getPageTargets();
              if (liveTargets.length <= 1) {
                const placeholderId = await cdp.createTarget("about:blank");
                this.spaces.registerTarget(mode, "human", { targetId: placeholderId, url: "about:blank", title: "" }, false);
              }
            }
            await cdp.closeTarget(tab.targetId);
            this.spaces.forgetTarget(tab.targetId);
            return { closed: true, tabId: tab.tabId };
          },
          { mutating: true },
        );
      }

      case "page.open": {
        const url = String(params.url || "");
        if (!url) throw new DeskError("INVALID_PARAMS", "Missing 'url'");
        return await this.queue.run(
          queueKey,
          async () => {
            const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
              tabId: typeof params.tabId === "string" ? params.tabId : undefined,
              newTab: params.newTab === true,
              createIfMissing: true,
            });
            const res = await navigatePage(cdp, sessionId, tab.tabId, url);
            tab.url = res.url;
            tab.title = res.title;
            tab.refs.clear();
            return { ...res, space, mode };
          },
          { mutating: true },
        );
      }

      case "page.snapshot": {
        return await this.queue.run(queueKey, async () => {
          const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
            tabId: typeof params.tabId === "string" ? params.tabId : undefined,
            createIfMissing: false,
          });
          const snap = await captureAxSnapshot(cdp, sessionId, {
            interactiveOnly: params.interactiveOnly === true,
            maxNodes: typeof params.maxNodes === "number" ? params.maxNodes : undefined,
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
            })),
          };
          return out;
        });
      }

      case "page.read": {
        return await this.queue.run(queueKey, async () => {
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
        return await this.queue.run(
          queueKey,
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
          { mutating: true },
        );
      }

      case "page.hover": {
        return await this.queue.run(
          queueKey,
          async () => {
            const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
              tabId: typeof params.tabId === "string" ? params.tabId : undefined,
              createIfMissing: false,
            });
            const backendNodeId = this.resolveRefOrThrow(tab.tabId, params.ref);
            return await hoverNode(cdp, sessionId, tab.tabId, backendNodeId, { targetId: tab.targetId });
          },
          { mutating: true },
        );
      }

      case "page.fill": {
        return await this.queue.run(
          queueKey,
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
          { mutating: true },
        );
      }

      case "page.select": {
        return await this.queue.run(
          queueKey,
          async () => {
            const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
              tabId: typeof params.tabId === "string" ? params.tabId : undefined,
              createIfMissing: false,
            });
            const backendNodeId = this.resolveRefOrThrow(tab.tabId, params.ref);
            return await selectOptionNode(cdp, sessionId, tab.tabId, backendNodeId, String(params.value ?? ""));
          },
          { mutating: true },
        );
      }

      case "page.press": {
        const key = String(params.key || "");
        if (!key) throw new DeskError("INVALID_PARAMS", "Missing 'key'");
        return await this.queue.run(
          queueKey,
          async () => {
            const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
              tabId: typeof params.tabId === "string" ? params.tabId : undefined,
              createIfMissing: false,
            });
            return await pressKey(cdp, sessionId, tab.tabId, key, { targetId: tab.targetId });
          },
          { mutating: true },
        );
      }

      case "page.type": {
        return await this.queue.run(
          queueKey,
          async () => {
            const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
              tabId: typeof params.tabId === "string" ? params.tabId : undefined,
              createIfMissing: false,
            });
            return await typeText(cdp, sessionId, tab.tabId, String(params.text ?? ""), { targetId: tab.targetId });
          },
          { mutating: true },
        );
      }

      case "page.scroll": {
        return await this.queue.run(
          queueKey,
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
          { mutating: true },
        );
      }

      case "page.eval": {
        const expression = String(params.expression || "");
        if (!expression) throw new DeskError("INVALID_PARAMS", "Missing 'expression'");
        return await this.queue.run(
          queueKey,
          async () => {
            const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
              tabId: typeof params.tabId === "string" ? params.tabId : undefined,
              createIfMissing: false,
            });
            return await evalPage(cdp, sessionId, tab.tabId, expression);
          },
          { mutating: false },
        );
      }

      case "page.wait": {
        return await this.queue.run(queueKey, async () => {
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
        return await this.queue.run(queueKey, async () => {
          const { cdp, tab, sessionId } = await this.ensureTab(mode, space, {
            tabId: typeof params.tabId === "string" ? params.tabId : undefined,
            createIfMissing: false,
          });
          return await captureScreenshot(cdp, sessionId, tab.tabId, this.config.shotsDir, {
            targetId: tab.targetId,
            outPath: typeof params.outPath === "string" ? params.outPath : undefined,
            fullPage: params.fullPage === true,
            includeBase64: params.includeBase64 === true,
          });
        });
      }

      case "page.console": {
        return await this.queue.run(queueKey, async () => {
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
        return await this.queue.run(
          queueKey,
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
          { mutating: true },
        );
      }

      case "script.run": {
        const code = String(params.code || "");
        if (!code.trim()) throw new DeskError("INVALID_PARAMS", "Missing 'code'");
        const api: ScriptDeskApi = {
          open: (url, opts) => this.invoke("page.open", { mode, space, url, ...opts }),
          snapshot: (opts) => this.invoke("page.snapshot", { mode, space, ...opts }),
          read: (opts) => this.invoke("page.read", { mode, space, ...opts }),
          click: (ref, opts) => this.invoke("page.click", { mode, space, ref, ...opts }),
          fill: (ref, text, opts) => this.invoke("page.fill", { mode, space, ref, text, ...opts }),
          select: (ref, value, opts) => this.invoke("page.select", { mode, space, ref, value, ...opts }),
          hover: (ref, opts) => this.invoke("page.hover", { mode, space, ref, ...opts }),
          press: (key, opts) => this.invoke("page.press", { mode, space, key, ...opts }),
          type: (text, opts) => this.invoke("page.type", { mode, space, text, ...opts }),
          scroll: (opts) => this.invoke("page.scroll", { mode, space, ...opts }),
          eval: (expression, opts) => this.invoke("page.eval", { mode, space, expression, ...opts }),
          wait: (opts) => this.invoke("page.wait", { mode, space, ...opts }),
          screenshot: (opts) => this.invoke("page.screenshot", { mode, space, ...opts }),
          tabs: (opts) => this.invoke("tab.list", { mode, space, ...opts }),
          newTab: (url) => this.invoke("tab.new", { mode, space, url }),
          useTab: (tabId) => this.invoke("tab.use", { mode, space, tabId }),
          closeTab: (tabId) => this.invoke("tab.close", { mode, space, tabId }),
          console: (opts) => this.invoke("page.console", { mode, space, ...opts }),
          viewport: (width, height, opts) =>
            this.invoke("page.viewport", { mode, space, width, height, ...opts }),
          notifyHuman: (message) => this.invoke("human.notify", { mode, space, message }),
        };
        return await runDeskScript(code, api, {
          space,
          mode,
          timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined,
        });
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
    await this.lifecycle.shutdown();
  }
}
