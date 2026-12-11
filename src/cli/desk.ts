import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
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
  win snap [-i] [--max N] [--win wN] [--allow-foreign]
  win read [--max N] [--win wN] [--allow-foreign]
  win click <@uN> [--action NAME] [--win wN] [--allow-foreign]
  win fill <@uN> <text> [--no-clear] [--submit] [--win wN] [--allow-foreign]
  win wait [--win wN] [--class APP_ID] [--title SUBSTR] [--text S] [--role R] [--gone] [--all] [--timeout N]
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

export function parseGlobalFlags(argv: string[]): ParsedGlobal {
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
      rest.push(...argv.slice(i + 1));
      break;
    }
    if (a === "--json") {
      json = true;
    } else if (a === "--ephemeral") {
      mode = "ephemeral";
      modeExplicit = true;
    } else if (a === "--mode" || a === "-m") {
      const raw = requireFlagOperand(argv, i, a);
      i++;
      if (raw !== "workspace" && raw !== "ephemeral") {
        throw new Error(`Invalid --mode '${raw}' (expected workspace or ephemeral)`);
      }
      mode = raw;
      modeExplicit = true;
    } else if (a === "--space" || a === "-s") {
      space = requireFlagOperand(argv, i, a);
      i++;
    } else if (a === "--tab" || a === "-t") {
      tabId = requireFlagOperand(argv, i, a);
      i++;
    } else if (a === "--win" || a === "-w") {
      winId = requireFlagOperand(argv, i, a);
      i++;
    } else if (a === "-h" || a === "--help") {
      rest.push(a);
      break;
    } else if (a.startsWith("-")) {
      throw new Error(`Unknown global option '${a}'. Run 'desk --help'.`);
    } else {
      // Stop extracting global flags once the primary command token is reached so subcommand
      // flags and literal text (e.g. `desk -s a win fill @u1 --json`) are never hijacked.
      rest.push(...argv.slice(i));
      break;
    }
  }
  return { mode, modeExplicit, space, tabId, winId, json, rest };
}

function parseSizeWxH(raw: string): [number, number] {
  const m = /^(\d+)x(\d+)$/i.exec(raw.trim());
  if (!m) throw new Error(`Invalid --size '${raw}' (expected WxH, e.g. 1280x800)`);
  return [Number(m[1]), Number(m[2])];
}

function requireFlagOperand(args: string[], idx: number, flag: string): string {
  const next = args[idx + 1];
  if (next === undefined || (next.startsWith("-") && !/^-\d/.test(next))) {
    throw new Error(`Missing value for '${flag}'`);
  }
  return next;
}

type WinFlagKind = "boolean" | "string" | "number";
type WinFlagSchema = Record<string, WinFlagKind | { kind: WinFlagKind; short: string }>;

const NEG_POS_PREFIX = "\0NEG:";

function parseWinFlags(
  sub: string,
  args: string[],
  schema: WinFlagSchema,
  opts: { allowPositionals?: boolean } = {},
): {
  values: Record<string, string | boolean | undefined>;
  numbers: Record<string, number | undefined>;
  positionals: string[];
} {
  const allowPositionals = opts.allowPositionals ?? true;
  const utilOpts: Record<string, { type: "boolean" | "string"; short?: string }> = {};
  const valueFlags = new Set<string>();
  const numberKeys = new Set<string>();

  for (const [name, def] of Object.entries(schema)) {
    const kind = typeof def === "string" ? def : def.kind;
    const short = typeof def === "string" ? undefined : def.short;
    utilOpts[name] = { type: kind === "boolean" ? "boolean" : "string", ...(short ? { short } : {}) };
    if (kind !== "boolean") {
      valueFlags.add(`--${name}`);
      if (short) valueFlags.add(`-${short}`);
    }
    if (kind === "number") numberKeys.add(name);
  }

  // Pre-normalize negative numbers so `--x -20` binds to `--x` and standalone `-25` positionals survive `strict: true`.
  const normalized: string[] = [];
  let afterSep = false;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (afterSep) {
      normalized.push(tok);
      continue;
    }
    if (tok === "--") {
      afterSep = true;
      normalized.push(tok);
      continue;
    }
    const next = args[i + 1];
    if (valueFlags.has(tok) && next !== undefined && /^-\d/.test(next)) {
      normalized.push(`${tok}=${next}`);
      i++;
      continue;
    }
    if (/^-\d/.test(tok)) {
      normalized.push(`${NEG_POS_PREFIX}${tok}`);
      continue;
    }
    normalized.push(tok);
  }

  let parsed: { values: Record<string, unknown>; positionals: string[] };
  try {
    parsed = parseArgs({
      args: normalized,
      options: utilOpts,
      strict: true,
      allowPositionals: true,
    }) as { values: Record<string, unknown>; positionals: string[] };
  } catch (err) {
    const code = (err as { code?: string })?.code;
    const msg = errorMessage(err);
    if (code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") {
      const m = /Option '(-{1,2}[A-Za-z0-9][\w-]*)/.exec(msg);
      throw new Error(`Missing value for '${m ? m[1] : `win ${sub}`}'`);
    }
    if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
      const m = /Unknown option '([^']+)'/.exec(msg);
      throw new Error(`Unknown win ${sub} option '${m ? m[1] : msg}'`);
    }
    throw err;
  }

  const positionals = parsed.positionals.map((p) =>
    p.startsWith(NEG_POS_PREFIX) ? p.slice(NEG_POS_PREFIX.length) : p,
  );
  if (!allowPositionals && positionals.length > 0) {
    throw new Error(`Unexpected positional argument '${positionals[0]}' for 'desk win ${sub}'`);
  }

  const values = parsed.values as Record<string, string | boolean | undefined>;
  const numbers: Record<string, number | undefined> = {};
  for (const key of numberKeys) {
    const raw = values[key];
    if (typeof raw === "string") {
      const num = Number(raw);
      if (!Number.isFinite(num) || raw.trim() === "") {
        throw new Error(`Invalid numeric value '${raw}' for '--${key}'`);
      }
      numbers[key] = num;
    }
  }

  return { values, numbers, positionals };
}

async function parseClipArgs(
  args: string[],
  base: Record<string, unknown>,
): Promise<{ method: string; params: Record<string, unknown> }> {
  const { values, positionals } = parseWinFlags("clip", args, {
    primary: "boolean",
    sensitive: "boolean",
    stdin: "boolean",
  });
  const primary = Boolean(values.primary);
  const sensitive = Boolean(values.sensitive);
  const useStdin = Boolean(values.stdin);
  const sub = positionals[0] || "get";

  if (sub === "get") {
    return { method: "desktop.clipboard", params: { ...base, action: "get", primary } };
  }
  if (sub === "clear") {
    return { method: "desktop.clipboard", params: { ...base, action: "clear", primary } };
  }
  if (sub === "set") {
    const rest = positionals.slice(1);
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

const WIN_COMMON_OPTS = {
  win: { kind: "string" as const, short: "w" },
  "allow-foreign": "boolean" as const,
};

export async function parseDesktopCommand(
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
  const withWin = (values: Record<string, string | boolean | undefined>) => {
    const winId = (values.win as string | undefined) ?? globalWinId;
    return {
      ...desktopBase,
      ...(winId ? { winId } : {}),
      allowForeign: Boolean(values["allow-foreign"]),
    };
  };

  if (!sub || sub === "list" || sub === "windows") {
    const { values } = parseWinFlags("list", rest, { all: "boolean" }, { allowPositionals: false });
    return {
      method: "desktop.windows",
      params: { ...desktopBase, all: Boolean(values.all) },
    };
  }

  if (sub === "launch") {
    const sepIdx = rest.indexOf("--");
    let optSlice: string[];
    let cmdSlice: string[];
    if (sepIdx >= 0) {
      optSlice = rest.slice(0, sepIdx);
      cmdSlice = rest.slice(sepIdx + 1);
    } else {
      // Allow omitting `--` (`desk win launch --float foot -e sh`): split at first non-option token.
      const valueOpts = new Set(["--size", "--cwd", "--timeout"]);
      let splitAt = rest.length;
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (valueOpts.has(a)) {
          i++;
          continue;
        }
        if (!a.startsWith("-")) {
          splitAt = i;
          break;
        }
      }
      optSlice = rest.slice(0, splitAt);
      cmdSlice = rest.slice(splitAt);
    }

    const { values, numbers } = parseWinFlags(
      "launch",
      optSlice,
      {
        float: "boolean",
        ime: "boolean",
        "no-wait": "boolean",
        size: "string",
        cwd: "string",
        timeout: "number",
      },
      { allowPositionals: false },
    );

    const cmd = cmdSlice[0] || "";
    if (!cmd) {
      throw new Error(
        "Usage: desk win launch [--float] [--size WxH] [--cwd DIR] [--ime] [--no-wait] -- <cmd> [args...]",
      );
    }
    const size = typeof values.size === "string" ? parseSizeWxH(values.size) : undefined;
    const cwd = typeof values.cwd === "string" ? resolve(values.cwd) : undefined;

    return {
      method: "desktop.launch",
      params: {
        ...desktopBase,
        cmd,
        args: cmdSlice.slice(1),
        float: Boolean(values.float),
        enableIme: Boolean(values.ime),
        waitWindow: !values["no-wait"],
        ...(size ? { size } : {}),
        ...(cwd ? { cwd } : {}),
        ...(numbers.timeout !== undefined ? { timeoutMs: numbers.timeout } : {}),
      },
    };
  }

  if (sub === "use") {
    const { values, positionals } = parseWinFlags("use", rest, {
      claim: "boolean",
      "allow-foreign": "boolean",
    });
    if (!positionals[0] || positionals.length > 1) {
      throw new Error("Usage: desk win use <wN> [--claim] [--allow-foreign]");
    }
    return {
      method: "desktop.use",
      params: {
        ...desktopBase,
        winId: positionals[0],
        claim: Boolean(values.claim),
        allowForeign: Boolean(values["allow-foreign"]),
      },
    };
  }

  if (sub === "snap" || sub === "snapshot") {
    const { values, numbers } = parseWinFlags(
      "snap",
      rest,
      {
        ...WIN_COMMON_OPTS,
        interactive: { kind: "boolean", short: "i" },
        max: "number",
      },
      { allowPositionals: false },
    );
    return {
      method: "desktop.snapshot",
      params: {
        ...withWin(values),
        interactiveOnly: Boolean(values.interactive),
        ...(numbers.max !== undefined ? { maxNodes: numbers.max } : {}),
      },
    };
  }

  if (sub === "read") {
    const { values, numbers } = parseWinFlags(
      "read",
      rest,
      { ...WIN_COMMON_OPTS, max: "number" },
      { allowPositionals: false },
    );
    return {
      method: "desktop.read",
      params: {
        ...withWin(values),
        ...(numbers.max !== undefined ? { maxChars: numbers.max } : {}),
      },
    };
  }

  if (sub === "click") {
    const { values, positionals } = parseWinFlags("click", rest, {
      ...WIN_COMMON_OPTS,
      action: "string",
    });
    if (!positionals[0] || positionals.length > 1) {
      throw new Error("Usage: desk win click <@uN> [--action NAME] [--win wN] [--allow-foreign]");
    }
    return {
      method: "desktop.click",
      params: {
        ...withWin(values),
        ref: positionals[0],
        ...(typeof values.action === "string" ? { action: values.action } : {}),
      },
    };
  }

  if (sub === "fill") {
    const { values, positionals } = parseWinFlags("fill", rest, {
      ...WIN_COMMON_OPTS,
      "no-clear": "boolean",
      submit: "boolean",
    });
    if (positionals.length < 2) {
      throw new Error(
        "Usage: desk win fill <@uN> <text> [--no-clear] [--submit] [--win wN] [--allow-foreign]",
      );
    }
    return {
      method: "desktop.fill",
      params: {
        ...withWin(values),
        ref: positionals[0],
        text: positionals.slice(1).join(" "),
        clear: !values["no-clear"],
        submit: Boolean(values.submit),
      },
    };
  }

  if (sub === "wait") {
    const { values, numbers } = parseWinFlags(
      "wait",
      rest,
      {
        ...WIN_COMMON_OPTS,
        gone: "boolean",
        all: "boolean",
        class: "string",
        title: "string",
        text: "string",
        role: "string",
        ms: "number",
        timeout: "number",
      },
      { allowPositionals: false },
    );
    return {
      method: "desktop.wait",
      params: {
        ...withWin(values),
        gone: Boolean(values.gone),
        all: Boolean(values.all),
        ...(typeof values.class === "string" ? { appClass: values.class } : {}),
        ...(typeof values.title === "string" ? { titleContains: values.title } : {}),
        ...(typeof values.text === "string" ? { text: values.text } : {}),
        ...(typeof values.role === "string" ? { role: values.role } : {}),
        ...(numbers.ms !== undefined ? { timeMs: numbers.ms } : {}),
        ...(numbers.timeout !== undefined ? { timeoutMs: numbers.timeout } : {}),
      },
    };
  }

  if (sub === "shot" || sub === "screenshot") {
    const { values, numbers, positionals } = parseWinFlags("shot", rest, {
      ...WIN_COMMON_OPTS,
      output: "string",
      region: "string",
      scale: "number",
    });
    if (positionals.length > 1) {
      throw new Error(
        "Usage: desk win shot [out.png] [--win wN] [--output NAME] [--region \"X,Y WxH\"] [--scale N]",
      );
    }
    return {
      method: "desktop.shot",
      params: {
        ...withWin(values),
        ...(typeof values.output === "string" ? { output: values.output } : {}),
        ...(typeof values.region === "string" ? { region: values.region } : {}),
        ...(numbers.scale !== undefined ? { scale: numbers.scale } : {}),
        ...(positionals[0] ? { outPath: resolve(positionals[0]) } : {}),
      },
    };
  }

  if (sub === "key" || sub === "press") {
    const { values, positionals } = parseWinFlags("key", rest, WIN_COMMON_OPTS);
    if (!positionals[0] || positionals.length > 1) {
      throw new Error("Usage: desk win key <chord> [--win wN] [--allow-foreign]");
    }
    return {
      method: "desktop.key",
      params: {
        ...withWin(values),
        key: positionals[0],
      },
    };
  }

  if (sub === "type") {
    const { values, numbers, positionals } = parseWinFlags("type", rest, {
      ...WIN_COMMON_OPTS,
      delay: "number",
      submit: "boolean",
      focus: "boolean",
    });
    const text = positionals.join(" ");
    if (!text) {
      throw new Error("Usage: desk win type <text> [--win wN] [--submit] [--focus] [--allow-foreign]");
    }
    return {
      method: "desktop.type",
      params: {
        ...withWin(values),
        text,
        ...(numbers.delay !== undefined ? { delayMs: numbers.delay } : {}),
        submit: Boolean(values.submit),
        focus: Boolean(values.focus),
      },
    };
  }

  if (sub === "resize") {
    const { values, positionals } = parseWinFlags("resize", rest, WIN_COMMON_OPTS);
    const w = Number(positionals[0]);
    const h = Number(positionals[1]);
    if (positionals.length !== 2 || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
      throw new Error("Usage: desk win resize <width> <height> [--win wN] [--allow-foreign]");
    }
    return {
      method: "desktop.configure",
      params: {
        ...withWin(values),
        resize: [w, h],
      },
    };
  }

  if (sub === "move") {
    const { values, numbers } = parseWinFlags(
      "move",
      rest,
      {
        ...WIN_COMMON_OPTS,
        x: "number",
        y: "number",
        workspace: "string",
        follow: "boolean",
      },
      { allowPositionals: false },
    );
    const hasX = numbers.x !== undefined;
    const hasY = numbers.y !== undefined;
    if (hasX !== hasY || (!hasX && typeof values.workspace !== "string")) {
      throw new Error(
        "Usage: desk win move <--x X --y Y | --workspace WS [--follow]> [--win wN] [--allow-foreign]",
      );
    }
    return {
      method: "desktop.configure",
      params: {
        ...withWin(values),
        ...(hasX && hasY ? { move: [numbers.x!, numbers.y!] } : {}),
        ...(typeof values.workspace === "string"
          ? { workspace: values.workspace, silent: !values.follow }
          : {}),
      },
    };
  }

  if (sub === "state" || sub === "configure") {
    // Normalize optional boolean operands `--float [true|false|1|0]` and `--fullscreen [true|false|1|0]`.
    const normRest: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--float" || a === "--fullscreen") {
        const next = rest[i + 1];
        if (next === "true" || next === "1" || next === "false" || next === "0") {
          normRest.push(`${a}=${next === "true" || next === "1" ? "true" : "false"}`);
          i++;
        } else {
          normRest.push(`${a}=true`);
        }
      } else {
        normRest.push(a);
      }
    }
    const { values } = parseWinFlags(
      "state",
      normRest,
      {
        ...WIN_COMMON_OPTS,
        float: "string",
        fullscreen: "string",
        center: "boolean",
        focus: "boolean",
      },
      { allowPositionals: false },
    );
    const parseBoolStr = (flag: string, raw: string | boolean | undefined): boolean | undefined => {
      if (raw === undefined) return undefined;
      if (raw === "true" || raw === "1" || raw === true) return true;
      if (raw === "false" || raw === "0" || raw === false) return false;
      throw new Error(`Invalid boolean value '${String(raw)}' for '--${flag}' (expected true or false)`);
    };
    const floatVal = parseBoolStr("float", values.float);
    const fsVal = parseBoolStr("fullscreen", values.fullscreen);
    return {
      method: "desktop.configure",
      params: {
        ...withWin(values),
        ...(floatVal !== undefined ? { float: floatVal } : {}),
        ...(fsVal !== undefined ? { fullscreen: fsVal } : {}),
        ...(values.center ? { center: true } : {}),
        ...(values.focus ? { focus: true } : {}),
      },
    };
  }

  if (sub === "focus") {
    const { values, positionals } = parseWinFlags("focus", rest, WIN_COMMON_OPTS);
    if (positionals.length > 1) {
      throw new Error("Usage: desk win focus [wN] [--allow-foreign]");
    }
    const baseParams = withWin(values);
    if (positionals[0]) baseParams.winId = positionals[0];
    return { method: "desktop.focus", params: baseParams };
  }

  if (sub === "close") {
    const { values, positionals } = parseWinFlags("close", rest, {
      ...WIN_COMMON_OPTS,
      force: "boolean",
    });
    if (positionals.length > 1) {
      throw new Error("Usage: desk win close [wN] [--allow-foreign] [--force]");
    }
    const baseParams = withWin(values);
    if (positionals[0]) baseParams.winId = positionals[0];
    return {
      method: "desktop.close",
      params: {
        ...baseParams,
        force: Boolean(values.force),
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
      const out = await parseDesktopCommand(["list", ...args], base, parsed.winId);
      method = out.method;
      params = out.params;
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
  } else if (method === "desktop.snapshot" && r && typeof r.text === "string") {
    const truncTag = r.truncated ? ", truncated" : "";
    console.log(
      `# [${r.winId}] ${r.title || "(untitled)"} — ${r.class || "desktop"} (space=${r.space}, refs=${r.nodeCount}${truncTag})`,
    );
    console.log(r.text || "(empty snapshot)");
  } else if (method === "desktop.read" && r && typeof r.text === "string") {
    console.log(`# [${r.winId}] ${r.title || "(untitled)"} — ${r.class || "desktop"}`);
    console.log(r.text);
  } else if ((method === "page.screenshot" || method === "desktop.shot") && r && typeof r.path === "string" && r.path) {
    console.log(r.path);
  } else if (method === "script.run" && r && Array.isArray(r.logs) && r.logs.length === 0) {
    console.log(JSON.stringify(r.result, null, 2));
  } else {
    console.log(JSON.stringify(resp.result, null, 2));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`desk: ${errorMessage(err)}`);
    process.exit(1);
  });
}
