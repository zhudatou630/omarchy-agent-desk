import { defaultDesktopExec, luaQuote, type DesktopExec } from "./exec.ts";

export interface AgentWindowState {
  hyprlandAvailable: boolean;
  windowOpen: boolean;
  pid?: number;
  class?: string;
  title?: string;
  workspace?: string;
  humanFocused: boolean;
  specialVisible: boolean;
  /** True when Hyprland was reachable but reading clients/monitors failed (visibility unknown). */
  queryFailed?: boolean;
}

export interface HyprClientSummary {
  pid?: number;
  class?: string;
  initialClass?: string;
  title?: string;
  workspace?: { id?: number; name?: string };
}

export interface HyprMonitorSummary {
  specialWorkspace?: { id?: number; name?: string };
}

export function computeAgentWindowState(
  chromeClass: string,
  hyprWorkspace: string,
  clients: readonly HyprClientSummary[],
  active: Partial<HyprClientSummary>,
  monitors: readonly HyprMonitorSummary[],
): AgentWindowState {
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
}

export async function launchInSpecialWorkspace(
  shellCommand: string,
  workspace = "special:agent",
  exec: DesktopExec = defaultDesktopExec,
): Promise<boolean> {
  if (!(await exec.isHyprlandAvailable())) return false;
  const lua = `hl.exec_cmd(${luaQuote(shellCommand)}, { workspace = ${luaQuote(`${workspace} silent`)} })`;
  const { stdout } = await exec.runFile("hyprctl", ["eval", lua], { timeoutMs: 3000 });
  return stdout.trim() === "ok";
}

export async function toggleSpecialWorkspace(
  workspace = "special:agent",
  exec: DesktopExec = defaultDesktopExec,
): Promise<boolean> {
  if (!(await exec.isHyprlandAvailable())) return false;
  const shortName = workspace.startsWith("special:") ? workspace.slice("special:".length) : workspace;
  const lua = `hl.dispatch(hl.dsp.workspace.toggle_special(${luaQuote(shortName)}))`;
  const { stdout } = await exec.runFile("hyprctl", ["eval", lua], { timeoutMs: 3000 });
  return stdout.trim() === "ok";
}

export async function showAgentWorkspace(
  chromeClass: string,
  workspace = "special:agent",
  exec: DesktopExec = defaultDesktopExec,
): Promise<{ shown: boolean; windowOpen: boolean }> {
  const state = await getAgentWindowState(chromeClass, workspace, exec);
  if (!state.hyprlandAvailable || state.queryFailed) {
    // Never blindly toggle_special when current visibility is unknown (could hide a visible drawer).
    return { shown: false, windowOpen: state.windowOpen };
  }
  let shown = state.specialVisible;
  if (!shown) {
    shown = await toggleSpecialWorkspace(workspace, exec);
  }
  if (shown) {
    const target = luaQuote(`class:^${chromeClass}$`);
    await exec
      .runFile("hyprctl", ["eval", `hl.dispatch(hl.dsp.focus({ window = ${target} }))`], {
        timeoutMs: 2000,
      })
      .catch(() => {});
  }
  return { shown, windowOpen: state.windowOpen };
}

export async function getAgentWindowState(
  chromeClass: string,
  hyprWorkspace = "special:agent",
  exec: DesktopExec = defaultDesktopExec,
): Promise<AgentWindowState> {
  if (exec === defaultDesktopExec && !process.env.HYPRLAND_INSTANCE_SIGNATURE) {
    return {
      hyprlandAvailable: false,
      windowOpen: false,
      humanFocused: false,
      specialVisible: false,
    };
  }
  if (exec !== defaultDesktopExec && !(await exec.isHyprlandAvailable())) {
    return {
      hyprlandAvailable: false,
      windowOpen: false,
      humanFocused: false,
      specialVisible: false,
    };
  }

  try {
    let clientsRaw: string;
    let activeRaw: string;
    let monitorsRaw: string;
    if (exec.batchHyprJson) {
      [clientsRaw, activeRaw, monitorsRaw] = await exec.batchHyprJson(
        ["j/clients", "j/activewindow", "j/monitors"],
        { timeoutMs: 2000 },
      );
    } else {
      const [clientsRes, activeRes, monitorsRes] = await Promise.all([
        exec.runFile("hyprctl", ["clients", "-j"], { timeoutMs: 2000 }),
        exec.runFile("hyprctl", ["activewindow", "-j"], { timeoutMs: 2000 }),
        exec.runFile("hyprctl", ["monitors", "-j"], { timeoutMs: 2000 }),
      ]);
      clientsRaw = clientsRes.stdout || "[]";
      activeRaw = activeRes.stdout || "{}";
      monitorsRaw = monitorsRes.stdout || "[]";
    }

    const clients = JSON.parse(clientsRaw || "[]") as HyprClientSummary[];
    const active = JSON.parse(activeRaw || "{}") as Partial<HyprClientSummary>;
    const monitors = JSON.parse(monitorsRaw || "[]") as HyprMonitorSummary[];

    return computeAgentWindowState(chromeClass, hyprWorkspace, clients, active, monitors);
  } catch {
    if (exec === defaultDesktopExec && !(await exec.isHyprlandAvailable())) {
      return {
        hyprlandAvailable: false,
        windowOpen: false,
        humanFocused: false,
        specialVisible: false,
      };
    }
    return {
      hyprlandAvailable: true,
      windowOpen: false,
      humanFocused: false,
      specialVisible: false,
      queryFailed: true,
    };
  }
}

export async function notifyHuman(
  title: string,
  body: string,
  urgency: "low" | "normal" | "critical" = "normal",
  exec: DesktopExec = defaultDesktopExec,
): Promise<boolean> {
  try {
    await exec.runFile(
      "omarchy-notification-send",
      ["-u", urgency, `${title}: ${body}`],
      { timeoutMs: 2000 },
    );
    return true;
  } catch {
    try {
      await exec.runFile("notify-send", ["-u", urgency, title, body], { timeoutMs: 2000 });
      return true;
    } catch {
      return false;
    }
  }
}
