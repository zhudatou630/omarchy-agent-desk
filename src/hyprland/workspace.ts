import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface AgentWindowState {
  hyprlandAvailable: boolean;
  windowOpen: boolean;
  pid?: number;
  class?: string;
  title?: string;
  workspace?: string;
  humanFocused: boolean;
  specialVisible: boolean;
}

interface HyprClient {
  pid: number;
  class: string;
  initialClass: string;
  title: string;
  workspace?: { id: number; name: string };
}

interface HyprMonitor {
  specialWorkspace?: { id: number; name: string };
}

function luaQuote(value: string): string {
  return JSON.stringify(value);
}

export async function isHyprlandAvailable(): Promise<boolean> {
  if (!process.env.HYPRLAND_INSTANCE_SIGNATURE) return false;
  try {
    await execFileAsync("hyprctl", ["activeworkspace", "-j"], { timeout: 1500 });
    return true;
  } catch {
    return false;
  }
}

export async function launchInSpecialWorkspace(
  shellCommand: string,
  workspace = "special:agent",
): Promise<boolean> {
  if (!(await isHyprlandAvailable())) return false;
  const lua = `hl.exec_cmd(${luaQuote(shellCommand)}, { workspace = ${luaQuote(`${workspace} silent`)} })`;
  const { stdout } = await execFileAsync("hyprctl", ["eval", lua], { timeout: 3000 });
  return stdout.trim() === "ok";
}

export async function toggleSpecialWorkspace(workspace = "special:agent"): Promise<boolean> {
  if (!(await isHyprlandAvailable())) return false;
  const shortName = workspace.startsWith("special:") ? workspace.slice("special:".length) : workspace;
  const lua = `hl.dispatch(hl.dsp.workspace.toggle_special(${luaQuote(shortName)}))`;
  const { stdout } = await execFileAsync("hyprctl", ["eval", lua], { timeout: 3000 });
  return stdout.trim() === "ok";
}

export async function getAgentWindowState(
  chromeClass: string,
  hyprWorkspace = "special:agent",
): Promise<AgentWindowState> {
  if (!(await isHyprlandAvailable())) {
    return {
      hyprlandAvailable: false,
      windowOpen: false,
      humanFocused: false,
      specialVisible: false,
    };
  }

  try {
    const [clientsRes, activeRes, monitorsRes] = await Promise.all([
      execFileAsync("hyprctl", ["clients", "-j"], { timeout: 2000 }),
      execFileAsync("hyprctl", ["activewindow", "-j"], { timeout: 2000 }),
      execFileAsync("hyprctl", ["monitors", "-j"], { timeout: 2000 }),
    ]);

    const clients = JSON.parse(clientsRes.stdout || "[]") as HyprClient[];
    const active = JSON.parse(activeRes.stdout || "{}") as Partial<HyprClient>;
    const monitors = JSON.parse(monitorsRes.stdout || "[]") as HyprMonitor[];

    const matched = clients.find(
      (c) => c.class === chromeClass || c.initialClass === chromeClass,
    );
    const specialVisible = monitors.some(
      (m) => m.specialWorkspace?.name === hyprWorkspace,
    );
    const humanFocused = Boolean(
      active.class === chromeClass || active.initialClass === chromeClass,
    );

    return {
      hyprlandAvailable: true,
      windowOpen: Boolean(matched),
      pid: matched?.pid,
      class: matched?.class,
      title: matched?.title,
      workspace: matched?.workspace?.name,
      humanFocused,
      specialVisible,
    };
  } catch {
    return {
      hyprlandAvailable: true,
      windowOpen: false,
      humanFocused: false,
      specialVisible: false,
    };
  }
}

export async function notifyHuman(
  title: string,
  body: string,
  urgency: "low" | "normal" | "critical" = "normal",
): Promise<boolean> {
  try {
    await execFileAsync(
      "omarchy-notification-send",
      ["-u", urgency, `${title}: ${body}`],
      { timeout: 2000 },
    );
    return true;
  } catch {
    try {
      await execFileAsync("notify-send", ["-u", urgency, title, body], { timeout: 2000 });
      return true;
    } catch {
      return false;
    }
  }
}
