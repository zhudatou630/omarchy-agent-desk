import { homedir } from "node:os";
import { join } from "node:path";

export interface DeskConfig {
  runtimeDir: string;
  socketPath: string;
  pidFile: string;
  dataDir: string;
  workspaceProfileDir: string;
  shotsDir: string;
  httpHost: string;
  httpPort: number;
  workspaceCdpPort: number;
  ephemeralCdpPort: number;
  chromeBin: string;
  chromeClass: string;
  chromeDesktop: string;
  hyprWorkspace: string;
  ephemeralIdleMs: number;
  spaceIdleMs: number;
  proxyBypassList: string;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(): DeskConfig {
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
  const xdgRuntime = process.env.XDG_RUNTIME_DIR || `/tmp/agent-desk-${uid}`;
  const xdgData = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  const xdgCache = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  const runtimeDir = process.env.AGENT_DESK_RUNTIME_DIR || join(xdgRuntime, "agent-desk");
  const dataDir = process.env.AGENT_DESK_DATA_DIR || join(xdgData, "omarchy-agent-desk");

  return {
    runtimeDir,
    socketPath: process.env.AGENT_DESK_SOCKET || join(runtimeDir, "deskd.sock"),
    pidFile: join(runtimeDir, "deskd.pid"),
    dataDir,
    workspaceProfileDir: process.env.AGENT_DESK_PROFILE || join(dataDir, "chrome-profile"),
    // Per-user (not shared /tmp); auto-named shots older than a day are pruned on capture.
    shotsDir: process.env.AGENT_DESK_SHOTS_DIR || join(xdgCache, "omarchy-agent-desk", "shots"),
    httpHost: process.env.AGENT_DESK_HTTP_HOST || "127.0.0.1",
    httpPort: envInt("AGENT_DESK_HTTP_PORT", 19888),
    workspaceCdpPort: envInt("AGENT_DESK_CDP_PORT", 19222),
    ephemeralCdpPort: envInt("AGENT_DESK_EPHEMERAL_CDP_PORT", 19223),
    chromeBin: process.env.AGENT_DESK_CHROME || "/usr/bin/google-chrome-stable",
    chromeClass: process.env.AGENT_DESK_CHROME_CLASS || "omarchy-agent-chrome",
    chromeDesktop: process.env.AGENT_DESK_CHROME_DESKTOP || "omarchy-agent-chrome.desktop",
    hyprWorkspace: process.env.AGENT_DESK_WORKSPACE || "special:agent",
    ephemeralIdleMs: envInt("AGENT_DESK_EPHEMERAL_IDLE_MIN", 15) * 60_000,
    // Agent Spaces (and their tabs) unused this long are closed; also expires idle MCP sessions.
    spaceIdleMs: envInt("AGENT_DESK_SPACE_IDLE_HOURS", 12) * 3_600_000,
    proxyBypassList:
      process.env.AGENT_DESK_PROXY_BYPASS ||
      "localhost;127.0.0.1;::1;*.ts.net;192.168.0.0/16;10.0.0.0/8;172.16.0.0/12;100.64.0.0/10",
  };
}
