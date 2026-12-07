import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeskConfig } from "../shared/config.ts";
import type { BrowserMode } from "../shared/protocol.ts";
import { ensureDir, sleep } from "../shared/util.ts";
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

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export class BrowserLifecycle {
  private config: DeskConfig;
  private telemetry: TelemetryStore;
  private runtimes = new Map<BrowserMode, BrowserRuntime>();
  private idleTimer: ReturnType<typeof setInterval>;
  private cdpEventHooks = new Set<(mode: BrowserMode, cdp: CdpClient) => void>();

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

  getClientIfConnected(mode: BrowserMode): CdpClient | null {
    const rt = this.runtimes.get(mode);
    if (rt && rt.cdp.isConnected) {
      rt.lastUsedAt = Date.now();
      return rt.cdp;
    }
    return null;
  }

  async connectIfRunning(mode: BrowserMode): Promise<CdpClient | null> {
    const existing = this.getClientIfConnected(mode);
    if (existing) return existing;
    const port = mode === "workspace" ? this.config.workspaceCdpPort : this.config.ephemeralCdpPort;
    const wsUrl = await this.probeWsUrl(port, 400);
    if (!wsUrl) return null;
    return await this.ensureBrowser(mode);
  }

  async ensureBrowser(mode: BrowserMode): Promise<CdpClient> {
    let rt = this.runtimes.get(mode);
    if (rt?.cdp.isConnected) {
      rt.lastUsedAt = Date.now();
      return rt.cdp;
    }
    if (rt?.connecting) {
      return await rt.connecting;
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
    runtime.connecting = this.connectOrSpawn(runtime).finally(() => {
      runtime.connecting = undefined;
    });
    return await runtime.connecting;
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

  private async connectOrSpawn(rt: BrowserRuntime): Promise<CdpClient> {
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
    rt.lastUsedAt = Date.now();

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
    const rt = this.runtimes.get(mode);
    if (!rt) return;

    try {
      if (rt.cdp.isConnected) {
        await rt.cdp.send("Browser.close", {}, undefined, 2000).catch(() => {});
      }
    } finally {
      rt.detachTelemetry?.();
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
      this.runtimes.delete(mode);
    }
  }

  private async reapIdleEphemeral(): Promise<void> {
    const rt = this.runtimes.get("ephemeral");
    if (!rt) return;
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
