import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../shared/config.ts";
import type { BrowserMode, RpcResponse } from "../shared/protocol.ts";
import { errorMessage, sleep } from "../shared/util.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = join(__dirname, "..", "daemon", "server.ts");

function defaultSpace(): string {
  if (process.env.AGENT_DESK_SPACE) return process.env.AGENT_DESK_SPACE;
  if (process.env.PI_SESSION_ID) return `pi-${process.env.PI_SESSION_ID.slice(0, 8)}`;
  return "default";
}

// Must exceed the daemon's worst case (pause wait 120s + script timeout 120s + queueing), otherwise
// the CLI reports failure while the action still runs and agents retry into duplicate submissions.
const RPC_TIMEOUT_MS = 300_000;

function sendUnixRpc(
  socketPath: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = RPC_TIMEOUT_MS,
): Promise<RpcResponse> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath);
    let buf = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        client.destroy();
        reject(
          new Error(
            `RPC '${method}' timed out after ${timeoutMs}ms; outcome unknown (deskd may still be running it). Check state before retrying.`,
          ),
        );
      }
    }, timeoutMs);

    client.setEncoding("utf8");
    client.on("connect", () => {
      const payload = JSON.stringify({ id: "1", method, params });
      client.write(`${payload}\n`);
    });

    client.on("data", (chunk) => {
      buf += chunk;
      const idx = buf.indexOf("\n");
      if (idx >= 0 && !settled) {
        settled = true;
        clearTimeout(timer);
        const line = buf.slice(0, idx);
        client.end();
        try {
          resolve(JSON.parse(line) as RpcResponse);
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });

    client.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

async function ensureDaemonAndCall(
  socketPath: string,
  method: string,
  params: Record<string, unknown>,
): Promise<RpcResponse> {
  try {
    return await sendUnixRpc(socketPath, method, params);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "ECONNREFUSED") {
      throw err;
    }
  }

  // Auto-spawn daemon detached
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    stdio: "ignore",
    detached: true,
    env: process.env,
  });
  child.unref();

  for (let i = 0; i < 30; i++) {
    await sleep(150);
    try {
      return await sendUnixRpc(socketPath, method, params);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ECONNREFUSED") throw err;
    }
  }
  throw new Error(`Failed to auto-start deskd on ${socketPath}`);
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

function printHelp(): void {
  console.log(`desk — Omarchy Agent Desk CLI (Workspace Chrome + Wayland/Hyprland Desktop in special:agent)

Global options:
  -s, --space <name>     Space name for tab/window isolation (default: $AGENT_DESK_SPACE or $PI_SESSION_ID or 'default')
  -m, --mode <mode>      workspace (default, headed in special:agent) | ephemeral (headless localhost/dev)
  -t, --tab <tabId>      Target specific browser tabId (e.g. t1)
  -w, --win <winId>      Target specific desktop winId (e.g. w1)
  --ephemeral            Shorthand for --mode ephemeral
  --json                 Print raw JSON output

Browser commands:
  status                              Show daemon, browser, Hyprland, and Spaces status
  open <url> [--new]                  Navigate active tab (or new tab) to URL
  snap [-i] [--max N]                 Capture compact AXTree snapshot with @eN refs
  read [--max N]                      Extract clean visible page text
  click <@eN> [--right|--double|--force]
  fill <@eN> <text> [--no-clear] [--submit]
  select <@eN> <value-or-label>
  hover <@eN>
  press <key>                         e.g. Enter, Escape, Tab, Control+a
  type <text>                         Insert Unicode/Chinese text at focused element
  scroll [--y N] [--x N] [--ref @eN]
  eval <js-expr | --stdin>            Evaluate JS in page and print result
  wait [--ms N] [--text S] [--url S] [--selector S] [--timeout N]
  shot [out.png] [--full]             Capture browser tab screenshot and print saved PNG path
  console [--errors] [--limit N] [--clear]
  viewport <w> <h> [--mobile] [--dpr N]
  tabs [--all]                        List tabs in Space (or all tabs)
  tab new [url] | tab use <id> [--claim] | tab close [id]

Desktop commands (Wayland / Hyprland):
  wins [--all]                        List desktop windows in Space (or all desktop windows)
  win launch [--float] [--size WxH] [--cwd DIR] [--ime] [--no-wait] -- <cmd> [args...]
  win use <wN> [--claim] [--allow-foreign]
  win wait [--win wN] [--class APP_ID] [--title SUBSTR] [--gone] [--all] [--timeout N]
  win shot [out.png] [--win wN] [--output NAME] [--region "X,Y WxH"] [--scale N]
  win key <chord> [--win wN] [--allow-foreign]
  win type <text> [--win wN] [--submit] [--focus] [--allow-foreign]
  win resize <w> <h> [--win wN] [--allow-foreign]
  win move [--x X --y Y] [--workspace WS [--follow]] [--win wN] [--allow-foreign]
  win state [--float [true|false]] [--fullscreen [true|false]] [--center] [--win wN] [--allow-foreign]
  win focus [wN] [--allow-foreign]
  win close [wN] [--allow-foreign] [--force]
  clip [get | set <text | --stdin> [--sensitive] | clear] [--primary]

Shared & lifecycle commands:
  spaces | space close [name]
  run [file.js | --code "..." | --stdin]   Run multi-step async JS script (page.* + desktop.*)
  notify <message> [--pause]          Notify user on desktop (Super+Alt+A to inspect/take over)
  toggle                              Toggle Hyprland special:agent drawer
  pause [reason] | resume             Pause/resume mutating actions
  stop-browser                        Stop browser for selected mode`);
}

interface ParsedGlobal {
  mode: BrowserMode;
  modeExplicit: boolean;
  space: string;
  tabId?: string;
  winId?: string;
  json: boolean;
  rest: string[];
}

function parseGlobalFlags(argv: string[]): ParsedGlobal {
  let mode: BrowserMode = "workspace";
  let modeExplicit = false;
  let space = defaultSpace();
  let tabId: string | undefined;
  let winId: string | undefined;
  let json = false;
  const rest: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      // Preserve `--` and everything after it verbatim for `desk win launch -- <cmd> [args...]`.
      rest.push(...argv.slice(i));
      break;
    }
    if (a === "--json") {
      json = true;
    } else if (a === "--ephemeral") {
      mode = "ephemeral";
      modeExplicit = true;
    } else if ((a === "--mode" || a === "-m") && argv[i + 1]) {
      const raw = argv[++i];
      if (raw !== "workspace" && raw !== "ephemeral") {
        throw new Error(`Invalid --mode '${raw}' (expected workspace or ephemeral)`);
      }
      mode = raw;
      modeExplicit = true;
    } else if ((a === "--space" || a === "-s") && argv[i + 1]) {
      space = argv[++i];
    } else if ((a === "--tab" || a === "-t") && argv[i + 1]) {
      tabId = argv[++i];
    } else if ((a === "--win" || a === "-w") && argv[i + 1]) {
      winId = argv[++i];
    } else {
      rest.push(a);
    }
  }
  return { mode, modeExplicit, space, tabId, winId, json, rest };
}

function parseSizeWxH(raw: string): [number, number] {
  const m = /^(\d+)x(\d+)$/i.exec(raw.trim());
  if (!m) throw new Error(`Invalid --size '${raw}' (expected WxH, e.g. 1280x800)`);
  return [Number(m[1]), Number(m[2])];
}

function parseOptionalBoolFlag(args: string[], idx: number): { value: boolean; consumedNext: boolean } {
  const next = args[idx + 1];
  if (next === "true" || next === "1") return { value: true, consumedNext: true };
  if (next === "false" || next === "0") return { value: false, consumedNext: true };
  return { value: true, consumedNext: false };
}

async function parseClipArgs(
  args: string[],
  base: Record<string, unknown>,
): Promise<{ method: string; params: Record<string, unknown> }> {
  const primary = args.includes("--primary");
  const sensitive = args.includes("--sensitive");
  const useStdin = args.includes("--stdin");
  const filtered = args.filter(
    (a) => a !== "--primary" && a !== "--sensitive" && a !== "--stdin",
  );
  const sub = filtered[0] || "get";

  if (sub === "get") {
    return { method: "desktop.clipboard", params: { ...base, action: "get", primary } };
  }
  if (sub === "clear") {
    return { method: "desktop.clipboard", params: { ...base, action: "clear", primary } };
  }
  if (sub === "set") {
    const rest = filtered.slice(1);
    if (!useStdin && rest.length === 0 && process.stdin.isTTY) {
      throw new Error("Usage: desk clip set <text> [--sensitive] (or pipe stdin / pass --stdin)");
    }
    const text = useStdin || rest.length === 0 ? await readStdin() : rest.join(" ");
    return {
      method: "desktop.clipboard",
      params: { ...base, action: "set", text, sensitive, primary },
    };
  }
  throw new Error(`Unknown clip subcommand '${sub}' (expected get, set, or clear)`);
}

async function parseDesktopCommand(
  args: string[],
  base: Record<string, unknown>,
  globalWinId?: string,
): Promise<{ method: string; params: Record<string, unknown> }> {
  const sub = args[0];
  const rest = args.slice(1);
  const desktopBase: Record<string, unknown> = {
    ...base,
    ...(globalWinId ? { winId: globalWinId } : {}),
  };

  if (!sub || sub === "list" || sub === "windows") {
    return {
      method: "desktop.windows",
      params: { ...desktopBase, all: rest.includes("--all") },
    };
  }

  if (sub === "launch") {
    let float = false;
    let enableIme = false;
    let waitWindow = true;
    let size: [number, number] | undefined;
    let cwd: string | undefined;
    let timeoutMs: number | undefined;
    let cmd = "";
    let cmdArgs: string[] = [];

    const sepIdx = rest.indexOf("--");
    const optTokens = sepIdx >= 0 ? rest.slice(0, sepIdx) : rest;
    for (let i = 0; i < optTokens.length; i++) {
      const a = optTokens[i];
      if (!cmd && a === "--float") float = true;
      else if (!cmd && a === "--ime") enableIme = true;
      else if (!cmd && a === "--no-wait") waitWindow = false;
      else if (!cmd && a === "--size" && optTokens[i + 1]) size = parseSizeWxH(optTokens[++i]);
      else if (!cmd && a === "--cwd" && optTokens[i + 1]) cwd = resolve(optTokens[++i]);
      else if (!cmd && a === "--timeout" && optTokens[i + 1]) timeoutMs = Number(optTokens[++i]);
      else if (!cmd && a.startsWith("-")) {
        throw new Error(`Unknown win launch option '${a}' (use '--' before command args)`);
      } else if (!cmd) {
        cmd = a;
        cmdArgs = optTokens.slice(i + 1);
        break;
      }
    }

    if (sepIdx >= 0) {
      const afterSep = rest.slice(sepIdx + 1);
      if (afterSep.length > 0) {
        cmd = afterSep[0];
        cmdArgs = afterSep.slice(1);
      }
    }

    if (!cmd) {
      throw new Error(
        "Usage: desk win launch [--float] [--size WxH] [--cwd DIR] [--ime] [--no-wait] -- <cmd> [args...]",
      );
    }

    return {
      method: "desktop.launch",
      params: {
        ...desktopBase,
        cmd,
        args: cmdArgs,
        float,
        enableIme,
        waitWindow,
        ...(size ? { size } : {}),
        ...(cwd ? { cwd } : {}),
        ...(timeoutMs ? { timeoutMs } : {}),
      },
    };
  }

  if (sub === "use") {
    const winId = rest.find((a) => !a.startsWith("-"));
    if (!winId) throw new Error("Usage: desk win use <wN> [--claim] [--allow-foreign]");
    return {
      method: "desktop.use",
      params: {
        ...desktopBase,
        winId,
        claim: rest.includes("--claim"),
        allowForeign: rest.includes("--allow-foreign"),
      },
    };
  }

  if (sub === "wait") {
    const p: Record<string, unknown> = {
      ...desktopBase,
      gone: rest.includes("--gone"),
      all: rest.includes("--all"),
      allowForeign: rest.includes("--allow-foreign"),
    };
    for (let i = 0; i < rest.length; i++) {
      if ((rest[i] === "--win" || rest[i] === "-w") && rest[i + 1]) p.winId = rest[++i];
      else if (rest[i] === "--class" && rest[i + 1]) p.appClass = rest[++i];
      else if (rest[i] === "--title" && rest[i + 1]) p.titleContains = rest[++i];
      else if (rest[i] === "--ms" && rest[i + 1]) p.timeMs = Number(rest[++i]);
      else if (rest[i] === "--timeout" && rest[i + 1]) p.timeoutMs = Number(rest[++i]);
    }
    return { method: "desktop.wait", params: p };
  }

  if (sub === "shot" || sub === "screenshot") {
    const p: Record<string, unknown> = {
      ...desktopBase,
      allowForeign: rest.includes("--allow-foreign"),
    };
    const positional: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if ((a === "--win" || a === "-w") && rest[i + 1]) p.winId = rest[++i];
      else if (a === "--output" && rest[i + 1]) p.output = rest[++i];
      else if (a === "--region" && rest[i + 1]) p.region = rest[++i];
      else if (a === "--scale" && rest[i + 1]) p.scale = Number(rest[++i]);
      else if (a === "--allow-foreign") continue;
      else if (!a.startsWith("-")) positional.push(a);
    }
    if (positional[0]) {
      p.outPath = resolve(positional[0]);
    }
    return { method: "desktop.shot", params: p };
  }

  if (sub === "key" || sub === "press") {
    let winId = globalWinId;
    const allowForeign = rest.includes("--allow-foreign");
    const positional: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if ((a === "--win" || a === "-w") && rest[i + 1]) winId = rest[++i];
      else if (a === "--allow-foreign") continue;
      else positional.push(a);
    }
    if (!positional[0]) throw new Error("Usage: desk win key <chord> [--win wN] [--allow-foreign]");
    return {
      method: "desktop.key",
      params: {
        ...desktopBase,
        ...(winId ? { winId } : {}),
        key: positional[0],
        allowForeign,
      },
    };
  }

  if (sub === "type") {
    let winId = globalWinId;
    let delayMs: number | undefined;
    let submit = false;
    let focus = false;
    let allowForeign = false;
    const positional: string[] = [];
    let literalMode = false;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (literalMode) {
        positional.push(a);
        continue;
      }
      if (a === "--") literalMode = true;
      else if ((a === "--win" || a === "-w") && rest[i + 1]) winId = rest[++i];
      else if (a === "--delay" && rest[i + 1]) delayMs = Number(rest[++i]);
      else if (a === "--submit") submit = true;
      else if (a === "--focus") focus = true;
      else if (a === "--allow-foreign") allowForeign = true;
      else positional.push(a);
    }
    const text = positional.join(" ");
    if (!text) {
      throw new Error("Usage: desk win type <text> [--win wN] [--submit] [--focus] [--allow-foreign]");
    }
    return {
      method: "desktop.type",
      params: {
        ...desktopBase,
        ...(winId ? { winId } : {}),
        text,
        ...(delayMs !== undefined ? { delayMs } : {}),
        submit,
        focus,
        allowForeign,
      },
    };
  }

  if (sub === "resize") {
    let winId = globalWinId;
    const allowForeign = rest.includes("--allow-foreign");
    const nums: number[] = [];
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if ((a === "--win" || a === "-w") && rest[i + 1]) winId = rest[++i];
      else if (a === "--allow-foreign") continue;
      else if (!a.startsWith("-")) nums.push(Number(a));
    }
    if (nums.length < 2 || !Number.isFinite(nums[0]) || !Number.isFinite(nums[1])) {
      throw new Error("Usage: desk win resize <width> <height> [--win wN] [--allow-foreign]");
    }
    return {
      method: "desktop.configure",
      params: {
        ...desktopBase,
        ...(winId ? { winId } : {}),
        resize: [nums[0], nums[1]],
        allowForeign,
      },
    };
  }

  if (sub === "move") {
    let winId = globalWinId;
    let x: number | undefined;
    let y: number | undefined;
    let workspace: string | undefined;
    let follow = false;
    let allowForeign = false;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if ((a === "--win" || a === "-w") && rest[i + 1]) winId = rest[++i];
      else if (a === "--x" && rest[i + 1]) x = Number(rest[++i]);
      else if (a === "--y" && rest[i + 1]) y = Number(rest[++i]);
      else if (a === "--workspace" && rest[i + 1]) workspace = rest[++i];
      else if (a === "--follow") follow = true;
      else if (a === "--allow-foreign") allowForeign = true;
    }
    if ((x === undefined || y === undefined) && !workspace) {
      throw new Error("Usage: desk win move <--x X --y Y | --workspace WS [--follow]> [--win wN] [--allow-foreign]");
    }
    return {
      method: "desktop.configure",
      params: {
        ...desktopBase,
        ...(winId ? { winId } : {}),
        ...(x !== undefined && y !== undefined ? { move: [x, y] } : {}),
        ...(workspace ? { workspace, silent: !follow } : {}),
        allowForeign,
      },
    };
  }

  if (sub === "state" || sub === "configure") {
    const p: Record<string, unknown> = {
      ...desktopBase,
      allowForeign: rest.includes("--allow-foreign"),
    };
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if ((a === "--win" || a === "-w") && rest[i + 1]) p.winId = rest[++i];
      else if (a === "--float") {
        const b = parseOptionalBoolFlag(rest, i);
        p.float = b.value;
        if (b.consumedNext) i++;
      } else if (a === "--fullscreen") {
        const b = parseOptionalBoolFlag(rest, i);
        p.fullscreen = b.value;
        if (b.consumedNext) i++;
      } else if (a === "--center") p.center = true;
      else if (a === "--focus") p.focus = true;
    }
    return { method: "desktop.configure", params: p };
  }

  if (sub === "focus") {
    let winId = globalWinId;
    const allowForeign = rest.includes("--allow-foreign");
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if ((a === "--win" || a === "-w") && rest[i + 1]) winId = rest[++i];
      else if (!a.startsWith("-")) winId = a;
    }
    return {
      method: "desktop.focus",
      params: {
        ...desktopBase,
        ...(winId ? { winId } : {}),
        allowForeign,
      },
    };
  }

  if (sub === "close") {
    let winId = globalWinId;
    const force = rest.includes("--force");
    const allowForeign = rest.includes("--allow-foreign");
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if ((a === "--win" || a === "-w") && rest[i + 1]) winId = rest[++i];
      else if (!a.startsWith("-")) winId = a;
    }
    return {
      method: "desktop.close",
      params: {
        ...desktopBase,
        ...(winId ? { winId } : {}),
        force,
        allowForeign,
      },
    };
  }

  if (sub === "clip" || sub === "clipboard") {
    return await parseClipArgs(rest, desktopBase);
  }

  throw new Error(`Unknown win subcommand: ${sub}. Run 'desk --help'.`);
}

async function main(): Promise<void> {
  const config = loadConfig();
  const parsed = parseGlobalFlags(process.argv.slice(2));
  const [cmd, ...args] = parsed.rest;

  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }

  const base: Record<string, unknown> = {
    mode: parsed.mode,
    space: parsed.space,
    ...(parsed.tabId ? { tabId: parsed.tabId } : {}),
  };

  let method = "";
  let params: Record<string, unknown> = { ...base };

  switch (cmd) {
    case "status":
      method = "status";
      break;

    case "open": {
      const newTab = args.includes("--new");
      const url = args.find((a) => !a.startsWith("-"));
      if (!url) throw new Error("Usage: desk open <url> [--new]");
      method = "page.open";
      params = { ...base, url, newTab };
      break;
    }

    case "snap":
    case "snapshot": {
      let interactiveOnly = false;
      let maxNodes: number | undefined;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "-i" || args[i] === "--interactive") interactiveOnly = true;
        else if (args[i] === "--max" && args[i + 1]) maxNodes = Number(args[++i]);
      }
      method = "page.snapshot";
      params = { ...base, interactiveOnly, ...(maxNodes ? { maxNodes } : {}) };
      break;
    }

    case "read": {
      let maxChars: number | undefined;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--max" && args[i + 1]) maxChars = Number(args[++i]);
      }
      method = "page.read";
      params = { ...base, ...(maxChars ? { maxChars } : {}) };
      break;
    }

    case "click": {
      const ref = args.find((a) => !a.startsWith("-"));
      if (!ref) throw new Error("Usage: desk click <@eN> [--right|--double|--force]");
      method = "page.click";
      params = {
        ...base,
        ref,
        button: args.includes("--right") ? "right" : "left",
        clickCount: args.includes("--double") ? 2 : 1,
        force: args.includes("--force"),
      };
      break;
    }

    case "hover": {
      const ref = args[0];
      if (!ref) throw new Error("Usage: desk hover <@eN>");
      method = "page.hover";
      params = { ...base, ref };
      break;
    }

    case "fill": {
      const positional: string[] = [];
      let clear = true;
      let submit = false;
      for (const a of args) {
        if (a === "--no-clear") clear = false;
        else if (a === "--submit") submit = true;
        else positional.push(a);
      }
      if (positional.length < 2) throw new Error("Usage: desk fill <@eN> <text> [--no-clear] [--submit]");
      method = "page.fill";
      params = { ...base, ref: positional[0], text: positional.slice(1).join(" "), clear, submit };
      break;
    }

    case "select": {
      if (args.length < 2) throw new Error("Usage: desk select <@eN> <value-or-label>");
      method = "page.select";
      params = { ...base, ref: args[0], value: args.slice(1).join(" ") };
      break;
    }

    case "press": {
      if (!args[0]) throw new Error("Usage: desk press <key>");
      method = "page.press";
      params = { ...base, key: args[0] };
      break;
    }

    case "type": {
      const text = args.join(" ");
      if (!text) throw new Error("Usage: desk type <text>");
      method = "page.type";
      params = { ...base, text };
      break;
    }

    case "scroll": {
      let deltaY: number | undefined;
      let deltaX: number | undefined;
      let ref: string | undefined;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--y" && args[i + 1]) deltaY = Number(args[++i]);
        else if (args[i] === "--x" && args[i + 1]) deltaX = Number(args[++i]);
        else if (args[i] === "--ref" && args[i + 1]) ref = args[++i];
        else if (args[i].startsWith("@")) ref = args[i];
      }
      method = "page.scroll";
      params = { ...base, ...(deltaY !== undefined ? { deltaY } : {}), ...(deltaX !== undefined ? { deltaX } : {}), ...(ref ? { ref } : {}) };
      break;
    }

    case "eval": {
      let expression = "";
      if (args.includes("--stdin") || args.length === 0) {
        expression = await readStdin();
      } else {
        expression = args.join(" ");
      }
      method = "page.eval";
      params = { ...base, expression };
      break;
    }

    case "wait": {
      const p: Record<string, unknown> = { ...base };
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--ms" && args[i + 1]) p.timeMs = Number(args[++i]);
        else if (args[i] === "--text" && args[i + 1]) p.text = args[++i];
        else if (args[i] === "--url" && args[i + 1]) p.urlContains = args[++i];
        else if (args[i] === "--selector" && args[i + 1]) p.selector = args[++i];
        else if (args[i] === "--timeout" && args[i + 1]) p.timeoutMs = Number(args[++i]);
      }
      method = "page.wait";
      params = p;
      break;
    }

    case "shot":
    case "screenshot": {
      const fullPage = args.includes("--full");
      const outArg = args.find((a) => !a.startsWith("-"));
      method = "page.screenshot";
      // The daemon requires absolute paths; resolve against the caller's cwd, not deskd's.
      params = { ...base, fullPage, ...(outArg ? { outPath: resolve(outArg) } : {}) };
      break;
    }

    case "console": {
      let onlyErrors = false;
      let clear = false;
      let limit: number | undefined;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--errors") onlyErrors = true;
        else if (args[i] === "--clear") clear = true;
        else if (args[i] === "--limit" && args[i + 1]) limit = Number(args[++i]);
      }
      method = "page.console";
      params = { ...base, onlyErrors, clear, ...(limit ? { limit } : {}) };
      break;
    }

    case "viewport": {
      const nums = args.filter((a) => !a.startsWith("-"));
      if (nums.length < 2) throw new Error("Usage: desk viewport <w> <h> [--mobile] [--dpr N]");
      let dpr: number | undefined;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--dpr" && args[i + 1]) dpr = Number(args[++i]);
      }
      method = "page.viewport";
      params = {
        ...base,
        width: Number(nums[0]),
        height: Number(nums[1]),
        mobile: args.includes("--mobile"),
        ...(dpr ? { deviceScaleFactor: dpr } : {}),
      };
      break;
    }

    case "tabs": {
      method = "tab.list";
      params = { ...base, all: args.includes("--all") };
      break;
    }

    case "tab": {
      const sub = args[0];
      if (!sub || sub === "list") {
        method = "tab.list";
        params = { ...base, all: args.includes("--all") };
      } else if (sub === "new") {
        method = "tab.new";
        params = { ...base, ...(args[1] ? { url: args[1] } : {}) };
      } else if (sub === "use") {
        if (!args[1]) throw new Error("Usage: desk tab use <tabId> [--claim]");
        method = "tab.use";
        params = { ...base, tabId: args[1], claim: args.includes("--claim"), allowForeign: args.includes("--force") };
      } else if (sub === "close") {
        method = "tab.close";
        params = { ...base, ...(args[1] && !args[1].startsWith("-") ? { tabId: args[1] } : {}), force: args.includes("--force") };
      } else {
        throw new Error(`Unknown tab subcommand: ${sub}`);
      }
      break;
    }

    case "wins":
    case "windows": {
      method = "desktop.windows";
      params = { ...base, all: args.includes("--all") };
      break;
    }

    case "win":
    case "desktop": {
      const out = await parseDesktopCommand(args, base, parsed.winId);
      method = out.method;
      params = out.params;
      break;
    }

    case "clip":
    case "clipboard": {
      const out = await parseClipArgs(args, base);
      method = out.method;
      params = out.params;
      break;
    }

    case "spaces": {
      method = "space.list";
      break;
    }

    case "space": {
      if (args[0] === "close") {
        method = "space.close";
        const spaceBase = { ...base };
        if (!parsed.modeExplicit) {
          delete spaceBase.mode;
        }
        params = { ...spaceBase, ...(args[1] ? { space: args[1] } : {}) };
      } else {
        method = "space.list";
      }
      break;
    }

    case "run": {
      let code = "";
      let timeoutMs: number | undefined;
      const codeIdx = args.indexOf("--code");
      const timeoutIdx = args.indexOf("--timeout");
      if (timeoutIdx >= 0 && args[timeoutIdx + 1]) {
        timeoutMs = Number(args[timeoutIdx + 1]);
      }
      if (codeIdx >= 0 && args[codeIdx + 1]) {
        code = args[codeIdx + 1];
      } else if (args.includes("--stdin") || args.length === 0 || (args.length === 2 && timeoutIdx === 0)) {
        code = await readStdin();
      } else {
        const fileArg = args.find((a, idx) => !a.startsWith("-") && idx !== timeoutIdx + 1);
        if (fileArg) code = readFileSync(fileArg, "utf8");
        else code = await readStdin();
      }
      method = "script.run";
      params = { ...base, code, ...(timeoutMs ? { timeoutMs } : {}) };
      break;
    }

    case "notify": {
      const pause = args.includes("--pause");
      const msg = args.filter((a) => a !== "--pause").join(" ").trim();
      if (!msg) throw new Error("Usage: desk notify <message> [--pause]");
      method = "human.notify";
      params = { ...base, message: msg, pause };
      break;
    }

    case "toggle":
      method = "human.toggle";
      break;

    case "pause":
      method = "human.pause";
      params = { ...base, ...(args.length > 0 ? { reason: args.join(" ") } : {}) };
      break;

    case "resume":
      method = "human.resume";
      break;

    case "stop-browser":
      method = "browser.stop";
      break;

    default:
      throw new Error(`Unknown command: ${cmd}. Run 'desk --help'.`);
  }

  const resp = await ensureDaemonAndCall(config.socketPath, method, params);
  if (!resp.ok) {
    if (parsed.json) {
      console.error(JSON.stringify(resp.error, null, 2));
    } else {
      console.error(`Error [${resp.error?.code || "ERROR"}]: ${resp.error?.message || "Unknown error"}`);
    }
    process.exit(1);
  }

  if (parsed.json) {
    console.log(JSON.stringify(resp.result, null, 2));
    return;
  }

  const r = resp.result as Record<string, unknown>;
  if (method === "page.snapshot" && r && typeof r.text === "string") {
    console.log(`# [${r.tabId}] ${r.title || "(untitled)"} — ${r.url} (space=${r.space}, refs=${r.nodeCount})`);
    console.log(r.text || "(empty snapshot)");
  } else if (method === "page.read" && r && typeof r.text === "string") {
    console.log(`# [${r.tabId}] ${r.title || "(untitled)"} — ${r.url}`);
    console.log(r.text);
  } else if ((method === "page.screenshot" || method === "desktop.shot") && r && typeof r.path === "string" && r.path) {
    console.log(r.path);
  } else if (method === "script.run" && r && Array.isArray(r.logs) && r.logs.length === 0) {
    console.log(JSON.stringify(r.result, null, 2));
  } else {
    console.log(JSON.stringify(resp.result, null, 2));
  }
}

main().catch((err) => {
  console.error(`desk: ${errorMessage(err)}`);
  process.exit(1);
});
