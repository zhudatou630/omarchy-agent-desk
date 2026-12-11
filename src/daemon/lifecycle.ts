import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeskConfig } from "../shared/config.ts";
import type { BrowserMode } from "../shared/protocol.ts";
import { ensureDir, shellQuote, sleep } from "../shared/util.ts";
import { CdpClient } from "../browser/cdp.ts";
import { TelemetryStore } from "../browser/telemetry.ts";
import { launchInSpecialWorkspace } from "../hyprland/workspace.ts";

interface BrowserRuntime {
  mode: BrowserMode;
  cdp: CdpClient;
  cdpPort: number;
  profileDir: string;
  tempProfile: boolean;
  child: ChildProcess | null;
  spawnError?: Error;
  lastUsedAt: number;
  detachTelemetry?: () => void;
  connecting?: Promise<CdpClient>;
}

export class BrowserLifecycle {
  private config: DeskConfig;
  private telemetry: TelemetryStore;
  private runtimes = new Map<BrowserMode, BrowserRuntime>();
  private stopping = new Map<BrowserMode, Promise<void>>();
  private idleTimer: ReturnType<typeof setInterval>;
  private cdpEventHooks = new Set<(mode: BrowserMode, cdp: CdpClient) => void>();
  private modeStoppedHooks = new Set<(mode: BrowserMode) => void>();

  constructor(config: DeskConfig, telemetry: TelemetryStore) {
    this.config = config;
    this.telemetry = telemetry;
    this.idleTimer = setInterval(() => {
      void this.reapIdleEphemeral();
    }, 60_000);
    this.idleTimer.unref();
  }

  onClientReady(hook: (mode: BrowserMode, cdp: CdpClient) => void): void {
    this.cdpEventHooks.add(hook);
  }

  onModeStopped(hook: (mode: BrowserMode) => void): void {
    this.modeStoppedHooks.add(hook);
  }

  getClientIfConnected(mode: BrowserMode, touch = true): CdpClient | null {
    if (this.stopping.has(mode)) return null;
    const rt = this.runtimes.get(mode);
    if (rt && rt.cdp.isConnected) {
      if (touch) rt.lastUsedAt = Date.now();
      return rt.cdp;
    }
    return null;
  }

  async connectIfRunning(mode: BrowserMode, touch = true): Promise<CdpClient | null> {
    if (this.stopping.has(mode)) return null;
    const existing = this.getClientIfConnected(mode, touch);
    if (existing) return existing;
    const port = mode === "workspace" ? this.config.workspaceCdpPort : this.config.ephemeralCdpPort;
    const wsUrl = await this.probeWsUrl(port, 400);
    if (!wsUrl) return null;
    return await this.ensureBrowser(mode, touch);
  }

  async ensureBrowser(mode: BrowserMode, touch = true): Promise<CdpClient> {
    while (this.stopping.has(mode)) {
      await this.stopping.get(mode);
    }

    let rt = this.runtimes.get(mode);
    if (rt && !rt.connecting && rt.cdp.isConnected) {
      if (touch) rt.lastUsedAt = Date.now();
      return rt.cdp;
    }

    if (!rt) {
      rt = {
        mode,
        cdp: new CdpClient(),
        cdpPort: mode === "workspace" ? this.config.workspaceCdpPort : this.config.ephemeralCdpPort,
        // Ephemeral runtimes get one temp profile for their lifetime (removed in stopMode).
        profileDir:
          mode === "workspace"
            ? this.config.workspaceProfileDir
            : mkdtempSync(join(tmpdir(), "agent-desk-ephemeral-")),
        tempProfile: mode === "ephemeral",
        child: null,
        lastUsedAt: Date.now(),
      };
      this.runtimes.set(mode, rt);
    }

    const runtime = rt;
    if (!runtime.connecting) {
      runtime.connecting = this.connectOrSpawn(runtime, touch).finally(() => {
        runtime.connecting = undefined;
      });
    }
    const cdp = await runtime.connecting;
    if (this.stopping.has(mode) || this.runtimes.get(mode) !== runtime || !cdp.isConnected) {
      return await this.ensureBrowser(mode, touch);
    }
    if (touch) runtime.lastUsedAt = Date.now();
    return cdp;
  }

  private async probeWsUrl(port: number, timeoutMs = 1200): Promise<string | null> {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { webSocketDebuggerUrl?: string };
      return data.webSocketDebuggerUrl || null;
    } catch {
      return null;
    }
  }

  private async connectOrSpawn(rt: BrowserRuntime, touch = true): Promise<CdpClient> {
    let wsUrl = await this.probeWsUrl(rt.cdpPort);

    if (!wsUrl) {
      ensureDir(rt.profileDir, 0o700);
      await this.spawnChrome(rt);

      const deadline = Date.now() + 15_000;
      while (!wsUrl && Date.now() < deadline) {
        if (rt.spawnError) {
          throw new Error(`Failed to launch Chrome (${this.config.chromeBin}): ${rt.spawnError.message}`);
        }
        await sleep(200);
        wsUrl = await this.probeWsUrl(rt.cdpPort);
      }
      if (!wsUrl) {
        throw new Error(
          `Chrome (${rt.mode}) did not expose CDP on 127.0.0.1:${rt.cdpPort} within 15s`,
        );
      }
    }

    await rt.cdp.connect(wsUrl);
    rt.detachTelemetry?.();
    rt.detachTelemetry = this.telemetry.attachClient(rt.cdp);
    if (touch) rt.lastUsedAt = Date.now();

    for (const hook of this.cdpEventHooks) {
      try {
        hook(rt.mode, rt.cdp);
      } catch {}
    }

    return rt.cdp;
  }

  private spawnDetached(rt: BrowserRuntime, args: string[], env?: NodeJS.ProcessEnv): void {
    rt.spawnError = undefined;
    const child = spawn(this.config.chromeBin, args, { env, stdio: "ignore", detached: true });
    // Without an 'error' listener a bad chromeBin (ENOENT/EACCES) would crash the whole daemon.
    child.once("error", (err) => {
      rt.spawnError = err;
    });
    child.unref();
    rt.child = child;
  }

  private async spawnChrome(rt: BrowserRuntime): Promise<void> {
    const commonArgs = [
      `--user-data-dir=${rt.profileDir}`,
      `--remote-debugging-port=${rt.cdpPort}`,
      "--remote-debugging-address=127.0.0.1",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--disable-ipc-flooding-protection",
      `--proxy-bypass-list=${this.config.proxyBypassList}`,
    ];

    if (rt.mode === "ephemeral") {
      const args = [
        ...commonArgs,
        "--headless=new",
        "--window-size=1440,900",
        "about:blank",
      ];
      this.spawnDetached(rt, args);
      return;
    }

    // Workspace mode: real headed Chrome silently pinned into Hyprland special:agent
    const args = [
      ...commonArgs,
      `--class=${this.config.chromeClass}`,
      "about:blank",
    ];

    const cmdString = [
      "env",
      `CHROME_DESKTOP=${shellQuote(this.config.chromeDesktop)}`,
      shellQuote(this.config.chromeBin),
      ...args.map(shellQuote),
    ].join(" ");

    const launchedViaHypr = await launchInSpecialWorkspace(cmdString, this.config.hyprWorkspace);
    if (!launchedViaHypr) {
      this.spawnDetached(rt, args, { ...process.env, CHROME_DESKTOP: this.config.chromeDesktop });
    }
  }

  async stopMode(mode: BrowserMode): Promise<void> {
    const existingStop = this.stopping.get(mode);
    if (existingStop) {
      await existingStop;
      return;
    }

    const rt = this.runtimes.get(mode);
    if (!rt) return;

    const stopTask = (async () => {
      if (rt.connecting) {
        await rt.connecting.catch(() => {});
      }
      try {
        if (rt.cdp.isConnected) {
          await rt.cdp.send("Browser.close", {}, undefined, 2000).catch(() => {});
        }
      } finally {
        rt.detachTelemetry?.();
        rt.detachTelemetry = undefined;
        rt.cdp.close();
        if (rt.child?.pid) {
          try {
            process.kill(-rt.child.pid, "SIGTERM");
          } catch {
            try {
              rt.child.kill("SIGTERM");
            } catch {}
          }
        }
        if (rt.tempProfile && rt.profileDir) {
          try {
            rmSync(rt.profileDir, { recursive: true, force: true });
          } catch {}
        }
        if (this.runtimes.get(mode) === rt) {
          this.runtimes.delete(mode);
        }
        for (const hook of this.modeStoppedHooks) {
          try {
            hook(mode);
          } catch {}
        }
      }
    })();

    this.stopping.set(mode, stopTask);
    try {
      await stopTask;
    } finally {
      if (this.stopping.get(mode) === stopTask) {
        this.stopping.delete(mode);
      }
    }
  }

  async reapIdleEphemeral(): Promise<void> {
    if (this.stopping.has("ephemeral")) return;
    const rt = this.runtimes.get("ephemeral");
    if (!rt || rt.connecting) return;
    if (Date.now() - rt.lastUsedAt >= this.config.ephemeralIdleMs) {
      await this.stopMode("ephemeral");
    }
  }

  async shutdown(): Promise<void> {
    clearInterval(this.idleTimer);
    // Stop ephemeral cleanly; keep workspace Chrome alive if user wants persistent tabs, or close CDP socket cleanly
    await this.stopMode("ephemeral");
    const wsRt = this.runtimes.get("workspace");
    if (wsRt) {
      wsRt.detachTelemetry?.();
      wsRt.cdp.close();
    }
  }

  getStatus(): Record<BrowserMode, { connected: boolean; cdpPort: number; profileDir?: string }> {
    const ws = this.runtimes.get("workspace");
    const eph = this.runtimes.get("ephemeral");
    return {
      workspace: {
        connected: Boolean(ws?.cdp.isConnected),
        cdpPort: this.config.workspaceCdpPort,
        profileDir: this.config.workspaceProfileDir,
      },
      ephemeral: {
        connected: Boolean(eph?.cdp.isConnected),
        cdpPort: this.config.ephemeralCdpPort,
      },
    };
  }
}
