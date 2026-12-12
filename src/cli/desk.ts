import { spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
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

export function sendUnixRpc(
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

    const parseEnvelope = (raw: string): RpcResponse => {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || typeof (parsed as RpcResponse).ok !== "boolean") {
        throw new Error(`Invalid RPC response envelope for '${method}'`);
      }
      return parsed as RpcResponse;
    };

    client.on("data", (chunk) => {
      buf += chunk;
      const idx = buf.indexOf("\n");
      if (idx >= 0 && !settled) {
        settled = true;
        clearTimeout(timer);
        const line = buf.slice(0, idx);
        client.end();
        try {
          resolve(parseEnvelope(line));
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });

    const settleDisconnect = () => {
      if (settled) return;
      const trimmed = buf.trim();
      if (trimmed) {
        try {
          const parsed = parseEnvelope(trimmed);
          settled = true;
          clearTimeout(timer);
          resolve(parsed);
          return;
        } catch {
          // Incomplete or invalid JSON before EOF; fall through to disconnect error.
        }
      }
      settled = true;
      clearTimeout(timer);
      reject(
        new Error(
          `Connection to deskd closed before '${method}' responded (daemon may have restarted or crashed)`,
        ),
      );
    };

    client.on("end", settleDisconnect);
    client.on("close", settleDisconnect);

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
  browser [url]                       Start Agent Chrome (with CDP) and show special:agent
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
  if (next === undefined || next.trim() === "" || (next.startsWith("-") && !/^-\d/.test(next))) {
    throw new Error(`Missing value for '${flag}'`);
  }
  return next;
}

type CommandFlagKind = "boolean" | "string" | "number";
type CommandFlagSchema = Record<
  string,
  CommandFlagKind | { kind: CommandFlagKind; short: string }
>;

const NEG_POS_PREFIX = "\0NEG:";

function parseCommandFlags(
  cmdLabel: string,
  args: string[],
  schema: CommandFlagSchema,
  opts: { allowPositionals?: boolean; allowFreeTextDash?: boolean } = {},
): {
  values: Record<string, string | boolean | undefined>;
  numbers: Record<string, number | undefined>;
  positionals: string[];
} {
  const allowPositionals = opts.allowPositionals ?? true;
  const allowFreeTextDash = opts.allowFreeTextDash ?? false;
  const utilOpts: Record<string, { type: "boolean" | "string"; short?: string }> = {};
  const knownFlags = new Set<string>();
  const valueFlags = new Set<string>();
  const stringValueFlags = new Set<string>();
  const numberKeys = new Set<string>();

  for (const [name, def] of Object.entries(schema)) {
    const kind = typeof def === "string" ? def : def.kind;
    const short = typeof def === "string" ? undefined : def.short;
    utilOpts[name] = { type: kind === "boolean" ? "boolean" : "string", ...(short ? { short } : {}) };
    knownFlags.add(`--${name}`);
    if (short) knownFlags.add(`-${short}`);
    if (kind !== "boolean") {
      valueFlags.add(`--${name}`);
      if (short) valueFlags.add(`-${short}`);
      if (kind === "string") {
        stringValueFlags.add(`--${name}`);
        if (short) stringValueFlags.add(`-${short}`);
      }
    }
    if (kind === "number") numberKeys.add(name);
  }

  const isKnownFlagToken = (tok: string): boolean => {
    if (knownFlags.has(tok)) return true;
    const eqIdx = tok.indexOf("=");
    if (eqIdx > 0 && knownFlags.has(tok.slice(0, eqIdx))) return true;
    return false;
  };

  // Pre-normalize negative numbers (and dash-prefixed string option operands / free-text positionals)
  // so `--x -20`, `--text "-foo"`, `--code "-x"`, and free-text commands work under `strict: true`.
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
    if (
      valueFlags.has(tok) &&
      next !== undefined &&
      next.startsWith("-") &&
      next !== "--" &&
      !isKnownFlagToken(next) &&
      (/^-(?:\d|\.\d)/.test(next) || stringValueFlags.has(tok))
    ) {
      normalized.push(`${tok}=${next}`);
      i++;
      continue;
    }
    if (/^-(?:\d|\.\d)/.test(tok)) {
      normalized.push(`${NEG_POS_PREFIX}${tok}`);
      continue;
    }
    if (allowFreeTextDash && tok.startsWith("-") && tok !== "-" && !isKnownFlagToken(tok)) {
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
      if (/does not take an argument/i.test(msg)) {
        throw new Error(`Option '${m ? m[1] : cmdLabel}' does not take a value`);
      }
      throw new Error(`Missing value for '${m ? m[1] : cmdLabel}'`);
    }
    if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
      const m = /Unknown option '([^']+)'/.exec(msg);
      throw new Error(`Unknown ${cmdLabel} option '${m ? m[1] : msg}'`);
    }
    throw err;
  }

  const positionals = parsed.positionals.map((p) =>
    p.startsWith(NEG_POS_PREFIX) ? p.slice(NEG_POS_PREFIX.length) : p,
  );
  if (!allowPositionals && positionals.length > 0) {
    throw new Error(`Unexpected positional argument '${positionals[0]}' for 'desk ${cmdLabel}'`);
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

export interface ParseCliOptions {
  readStdin?: () => Promise<string>;
  readFile?: (p: string) => string;
  isTTY?: boolean;
}

export interface ParsedCliCommand {
  help?: boolean;
  json: boolean;
  method: string;
  params: Record<string, unknown>;
}

async function parseClipArgs(
  args: string[],
  base: Record<string, unknown>,
  opts: Pick<ParseCliOptions, "readStdin" | "isTTY"> = {},
): Promise<{ method: string; params: Record<string, unknown> }> {
  const readStdinFn = opts.readStdin ?? readStdin;
  const isTTY = opts.isTTY ?? Boolean(process.stdin.isTTY);
  const { values, positionals } = parseCommandFlags("clip", args, {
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
    if (!useStdin && rest.length === 0 && isTTY) {
      throw new Error("Usage: desk clip set <text> [--sensitive] (or pipe stdin / pass --stdin)");
    }
    const text = useStdin || rest.length === 0 ? await readStdinFn() : rest.join(" ");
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
  opts: Pick<ParseCliOptions, "readStdin" | "isTTY"> = {},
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
    const { values } = parseCommandFlags("win list", rest, { all: "boolean" }, { allowPositionals: false });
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

    const { values, numbers } = parseCommandFlags(
      "win launch",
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
    const { values, positionals } = parseCommandFlags("win use", rest, {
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
    const { values, numbers } = parseCommandFlags(
      "win snap",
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
    const { values, numbers } = parseCommandFlags(
      "win read",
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
    const { values, positionals } = parseCommandFlags("win click", rest, {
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
    const { values, positionals } = parseCommandFlags("win fill", rest, {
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
    const { values, numbers } = parseCommandFlags(
      "win wait",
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
    const { values, numbers, positionals } = parseCommandFlags("win shot", rest, {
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
    const { values, positionals } = parseCommandFlags("win key", rest, WIN_COMMON_OPTS);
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
    const { values, numbers, positionals } = parseCommandFlags("win type", rest, {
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
    const { values, positionals } = parseCommandFlags("win resize", rest, WIN_COMMON_OPTS);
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
    const { values, numbers } = parseCommandFlags(
      "win move",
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
    const { values } = parseCommandFlags(
      "win state",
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
    const { values, positionals } = parseCommandFlags("win focus", rest, WIN_COMMON_OPTS);
    if (positionals.length > 1) {
      throw new Error("Usage: desk win focus [wN] [--allow-foreign]");
    }
    const baseParams = withWin(values);
    if (positionals[0]) baseParams.winId = positionals[0];
    return { method: "desktop.focus", params: baseParams };
  }

  if (sub === "close") {
    const { values, positionals } = parseCommandFlags("win close", rest, {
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
    return await parseClipArgs(rest, desktopBase, opts);
  }

  throw new Error(`Unknown win subcommand: ${sub}. Run 'desk --help'.`);
}

export async function parseCliCommand(
  argv: string[],
  opts: ParseCliOptions = {},
): Promise<ParsedCliCommand> {
  const readStdinFn = opts.readStdin ?? readStdin;
  const readFileFn = opts.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const isTTY = opts.isTTY ?? Boolean(process.stdin.isTTY);

  const parsed = parseGlobalFlags(argv);
  const [cmd, ...args] = parsed.rest;

  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    return { help: true, json: parsed.json, method: "", params: {} };
  }

  const base: Record<string, unknown> = {
    mode: parsed.mode,
    space: parsed.space,
    ...(parsed.tabId ? { tabId: parsed.tabId } : {}),
  };
  const pageCommonOpts = { "allow-foreign": "boolean" as const };
  const withPageCommon = (values: Record<string, string | boolean | undefined>) => ({
    ...base,
    ...(values["allow-foreign"] ? { allowForeign: true } : {}),
  });

  switch (cmd) {
    case "status": {
      parseCommandFlags("status", args, {}, { allowPositionals: false });
      return { json: parsed.json, method: "status", params: { ...base } };
    }

    case "open": {
      const { values, positionals } = parseCommandFlags("open", args, {
        ...pageCommonOpts,
        new: "boolean",
      });
      if (positionals.length !== 1) {
        throw new Error("Usage: desk open <url> [--new] [--allow-foreign]");
      }
      return {
        json: parsed.json,
        method: "page.open",
        params: { ...withPageCommon(values), url: positionals[0], newTab: Boolean(values.new) },
      };
    }

    case "snap":
    case "snapshot": {
      const { values, numbers } = parseCommandFlags(
        "snap",
        args,
        {
          ...pageCommonOpts,
          interactive: { kind: "boolean", short: "i" },
          max: "number",
        },
        { allowPositionals: false },
      );
      return {
        json: parsed.json,
        method: "page.snapshot",
        params: {
          ...withPageCommon(values),
          interactiveOnly: Boolean(values.interactive),
          ...(numbers.max !== undefined ? { maxNodes: numbers.max } : {}),
        },
      };
    }

    case "read": {
      const { values, numbers } = parseCommandFlags(
        "read",
        args,
        { ...pageCommonOpts, max: "number" },
        { allowPositionals: false },
      );
      return {
        json: parsed.json,
        method: "page.read",
        params: {
          ...withPageCommon(values),
          ...(numbers.max !== undefined ? { maxChars: numbers.max } : {}),
        },
      };
    }

    case "click": {
      const { values, positionals } = parseCommandFlags("click", args, {
        ...pageCommonOpts,
        right: "boolean",
        double: "boolean",
        force: "boolean",
      });
      if (positionals.length !== 1) {
        throw new Error("Usage: desk click <@eN> [--right|--double|--force] [--allow-foreign]");
      }
      return {
        json: parsed.json,
        method: "page.click",
        params: {
          ...withPageCommon(values),
          ref: positionals[0],
          button: values.right ? "right" : "left",
          clickCount: values.double ? 2 : 1,
          force: Boolean(values.force),
        },
      };
    }

    case "hover": {
      const { values, positionals } = parseCommandFlags("hover", args, pageCommonOpts);
      if (positionals.length !== 1) {
        throw new Error("Usage: desk hover <@eN> [--allow-foreign]");
      }
      return {
        json: parsed.json,
        method: "page.hover",
        params: { ...withPageCommon(values), ref: positionals[0] },
      };
    }

    case "fill": {
      const { values, positionals } = parseCommandFlags(
        "fill",
        args,
        {
          ...pageCommonOpts,
          "no-clear": "boolean",
          submit: "boolean",
        },
        { allowFreeTextDash: true },
      );
      if (positionals.length < 2) {
        throw new Error("Usage: desk fill <@eN> <text> [--no-clear] [--submit] [--allow-foreign]");
      }
      return {
        json: parsed.json,
        method: "page.fill",
        params: {
          ...withPageCommon(values),
          ref: positionals[0],
          text: positionals.slice(1).join(" "),
          clear: !values["no-clear"],
          submit: Boolean(values.submit),
        },
      };
    }

    case "select": {
      const { values, positionals } = parseCommandFlags("select", args, pageCommonOpts, {
        allowFreeTextDash: true,
      });
      if (positionals.length < 2) {
        throw new Error("Usage: desk select <@eN> <value-or-label> [--allow-foreign]");
      }
      return {
        json: parsed.json,
        method: "page.select",
        params: {
          ...withPageCommon(values),
          ref: positionals[0],
          value: positionals.slice(1).join(" "),
        },
      };
    }

    case "press": {
      const { values, positionals } = parseCommandFlags("press", args, pageCommonOpts, {
        allowFreeTextDash: true,
      });
      if (positionals.length !== 1) {
        throw new Error("Usage: desk press <key> [--allow-foreign]");
      }
      return {
        json: parsed.json,
        method: "page.press",
        params: { ...withPageCommon(values), key: positionals[0] },
      };
    }

    case "type": {
      const { values, positionals } = parseCommandFlags("type", args, pageCommonOpts, {
        allowFreeTextDash: true,
      });
      const text = positionals.join(" ");
      if (!text) {
        throw new Error("Usage: desk type <text> [--allow-foreign]");
      }
      return { json: parsed.json, method: "page.type", params: { ...withPageCommon(values), text } };
    }

    case "scroll": {
      const { values, numbers, positionals } = parseCommandFlags("scroll", args, {
        ...pageCommonOpts,
        y: "number",
        x: "number",
        ref: "string",
      });
      if (positionals.length > 1 || (positionals.length === 1 && typeof values.ref === "string")) {
        throw new Error("Usage: desk scroll [--y N] [--x N] [--ref @eN | @eN] [--allow-foreign]");
      }
      const ref = (values.ref as string | undefined) ?? positionals[0];
      return {
        json: parsed.json,
        method: "page.scroll",
        params: {
          ...withPageCommon(values),
          ...(numbers.y !== undefined ? { deltaY: numbers.y } : {}),
          ...(numbers.x !== undefined ? { deltaX: numbers.x } : {}),
          ...(ref ? { ref } : {}),
        },
      };
    }

    case "eval": {
      const { values, positionals } = parseCommandFlags(
        "eval",
        args,
        {
          ...pageCommonOpts,
          stdin: "boolean",
        },
        { allowFreeTextDash: true },
      );
      if (values.stdin && positionals.length > 0) {
        throw new Error("Usage: desk eval <js-expr | --stdin> [--allow-foreign]");
      }
      const expression =
        values.stdin || positionals.length === 0 ? await readStdinFn() : positionals.join(" ");
      return {
        json: parsed.json,
        method: "page.eval",
        params: { ...withPageCommon(values), expression },
      };
    }

    case "wait": {
      const { values, numbers } = parseCommandFlags(
        "wait",
        args,
        {
          ...pageCommonOpts,
          ms: "number",
          text: "string",
          url: "string",
          selector: "string",
          timeout: "number",
        },
        { allowPositionals: false },
      );
      return {
        json: parsed.json,
        method: "page.wait",
        params: {
          ...withPageCommon(values),
          ...(numbers.ms !== undefined ? { timeMs: numbers.ms } : {}),
          ...(typeof values.text === "string" ? { text: values.text } : {}),
          ...(typeof values.url === "string" ? { urlContains: values.url } : {}),
          ...(typeof values.selector === "string" ? { selector: values.selector } : {}),
          ...(numbers.timeout !== undefined ? { timeoutMs: numbers.timeout } : {}),
        },
      };
    }

    case "shot":
    case "screenshot": {
      const { values, positionals } = parseCommandFlags("shot", args, {
        ...pageCommonOpts,
        full: "boolean",
      });
      if (positionals.length > 1) {
        throw new Error("Usage: desk shot [out.png] [--full] [--allow-foreign]");
      }
      // The daemon requires absolute paths; resolve against the caller's cwd, not deskd's.
      return {
        json: parsed.json,
        method: "page.screenshot",
        params: {
          ...withPageCommon(values),
          fullPage: Boolean(values.full),
          ...(positionals[0] ? { outPath: resolve(positionals[0]) } : {}),
        },
      };
    }

    case "console": {
      const { values, numbers } = parseCommandFlags(
        "console",
        args,
        {
          ...pageCommonOpts,
          errors: "boolean",
          clear: "boolean",
          limit: "number",
        },
        { allowPositionals: false },
      );
      return {
        json: parsed.json,
        method: "page.console",
        params: {
          ...withPageCommon(values),
          onlyErrors: Boolean(values.errors),
          clear: Boolean(values.clear),
          ...(numbers.limit !== undefined ? { limit: numbers.limit } : {}),
        },
      };
    }

    case "viewport": {
      const { values, numbers, positionals } = parseCommandFlags("viewport", args, {
        ...pageCommonOpts,
        mobile: "boolean",
        dpr: "number",
      });
      const width = Number(positionals[0]);
      const height = Number(positionals[1]);
      if (
        positionals.length !== 2 ||
        positionals[0].trim() === "" ||
        positionals[1].trim() === "" ||
        !Number.isFinite(width) ||
        !Number.isFinite(height) ||
        width <= 0 ||
        height <= 0
      ) {
        throw new Error("Usage: desk viewport <w> <h> [--mobile] [--dpr N] [--allow-foreign]");
      }
      return {
        json: parsed.json,
        method: "page.viewport",
        params: {
          ...withPageCommon(values),
          width,
          height,
          mobile: Boolean(values.mobile),
          ...(numbers.dpr !== undefined ? { deviceScaleFactor: numbers.dpr } : {}),
        },
      };
    }

    case "tabs": {
      const { values } = parseCommandFlags("tabs", args, { all: "boolean" }, { allowPositionals: false });
      return { json: parsed.json, method: "tab.list", params: { ...base, all: Boolean(values.all) } };
    }

    case "tab": {
      const sub = args[0];
      const subArgs = args.slice(1);
      if (!sub || sub === "list") {
        const { values } = parseCommandFlags(
          "tab list",
          sub ? subArgs : [],
          { all: "boolean" },
          { allowPositionals: false },
        );
        return { json: parsed.json, method: "tab.list", params: { ...base, all: Boolean(values.all) } };
      }
      if (sub === "new") {
        const { positionals } = parseCommandFlags("tab new", subArgs, {});
        if (positionals.length > 1) {
          throw new Error("Usage: desk tab new [url]");
        }
        return {
          json: parsed.json,
          method: "tab.new",
          params: { ...base, ...(positionals[0] ? { url: positionals[0] } : {}) },
        };
      }
      if (sub === "use") {
        const { values, positionals } = parseCommandFlags("tab use", subArgs, {
          claim: "boolean",
          force: "boolean",
          "allow-foreign": "boolean",
        });
        if (positionals.length !== 1 || positionals[0].trim() === "") {
          throw new Error("Usage: desk tab use <tabId> [--claim] [--allow-foreign|--force]");
        }
        return {
          json: parsed.json,
          method: "tab.use",
          params: {
            ...base,
            tabId: positionals[0],
            claim: Boolean(values.claim),
            allowForeign: Boolean(values["allow-foreign"] || values.force),
          },
        };
      }
      if (sub === "close") {
        const { values, positionals } = parseCommandFlags("tab close", subArgs, {
          force: "boolean",
        });
        if (positionals.length > 1) {
          throw new Error("Usage: desk tab close [tabId] [--force]");
        }
        if (positionals.length === 1 && positionals[0].trim() === "") {
          throw new Error("Empty tabId passed to 'desk tab close'; omit tabId to close the active tab");
        }
        return {
          json: parsed.json,
          method: "tab.close",
          params: {
            ...base,
            ...(positionals.length === 1 ? { tabId: positionals[0] } : {}),
            force: Boolean(values.force),
          },
        };
      }
      throw new Error(`Unknown tab subcommand: ${sub}`);
    }

    case "wins":
    case "windows": {
      const out = await parseDesktopCommand(["list", ...args], base, parsed.winId, {
        readStdin: readStdinFn,
        isTTY,
      });
      return { json: parsed.json, method: out.method, params: out.params };
    }

    case "win":
    case "desktop": {
      const out = await parseDesktopCommand(args, base, parsed.winId, {
        readStdin: readStdinFn,
        isTTY,
      });
      return { json: parsed.json, method: out.method, params: out.params };
    }

    case "clip":
    case "clipboard": {
      const out = await parseClipArgs(args, base, { readStdin: readStdinFn, isTTY });
      return { json: parsed.json, method: out.method, params: out.params };
    }

    case "spaces": {
      parseCommandFlags("spaces", args, {}, { allowPositionals: false });
      return { json: parsed.json, method: "space.list", params: { ...base } };
    }

    case "space": {
      const sub = args[0];
      const subArgs = args.slice(1);
      if (!sub || sub === "list") {
        parseCommandFlags("space list", sub ? subArgs : [], {}, { allowPositionals: false });
        return { json: parsed.json, method: "space.list", params: { ...base } };
      }
      if (sub === "close") {
        const { positionals } = parseCommandFlags("space close", subArgs, {});
        if (positionals.length > 1) {
          throw new Error("Usage: desk space close [name]");
        }
        if (positionals.length === 1 && positionals[0].trim() === "") {
          throw new Error("Empty Space name passed to 'desk space close'; omit name to close the current Space");
        }
        const spaceBase = { ...base };
        if (!parsed.modeExplicit) {
          delete spaceBase.mode;
        }
        return {
          json: parsed.json,
          method: "space.close",
          params: { ...spaceBase, ...(positionals.length === 1 ? { space: positionals[0] } : {}) },
        };
      }
      throw new Error(`Unknown space subcommand: ${sub}`);
    }

    case "run": {
      if (parsed.tabId || parsed.winId) {
        throw new Error(
          "'desk run' does not accept global -t/--tab or -w/--win; pass { tabId } or { winId } directly to page.* / desktop.* calls inside the script",
        );
      }
      const { values, numbers, positionals } = parseCommandFlags("run", args, {
        code: "string",
        stdin: "boolean",
        timeout: "number",
      });
      const hasCode = typeof values.code === "string";
      const useStdin = Boolean(values.stdin);
      if (
        positionals.length > 1 ||
        (hasCode && (useStdin || positionals.length > 0)) ||
        (useStdin && positionals.length > 0)
      ) {
        throw new Error('Usage: desk run [file.js | --code "..." | --stdin] [--timeout N]');
      }
      let code: string;
      if (hasCode) {
        code = values.code as string;
      } else if (useStdin || positionals.length === 0) {
        code = await readStdinFn();
      } else {
        code = readFileFn(positionals[0]);
      }
      return {
        json: parsed.json,
        method: "script.run",
        params: {
          ...base,
          code,
          ...(numbers.timeout !== undefined ? { timeoutMs: numbers.timeout } : {}),
        },
      };
    }

    case "notify": {
      const { values, positionals } = parseCommandFlags(
        "notify",
        args,
        {
          pause: "boolean",
        },
        { allowFreeTextDash: true },
      );
      const msg = positionals.join(" ").trim();
      if (!msg) throw new Error("Usage: desk notify <message> [--pause]");
      return {
        json: parsed.json,
        method: "human.notify",
        params: { ...base, message: msg, pause: Boolean(values.pause) },
      };
    }

    case "browser": {
      const { positionals } = parseCommandFlags("browser", args, {});
      if (positionals.length > 1) throw new Error("Usage: desk browser [url]");
      const url = positionals[0];
      return {
        json: parsed.json,
        method: "browser.open",
        params: { ...base, ...(url ? { url } : {}) },
      };
    }

    case "toggle": {
      parseCommandFlags("toggle", args, {}, { allowPositionals: false });
      return { json: parsed.json, method: "human.toggle", params: { ...base } };
    }

    case "pause": {
      const { positionals } = parseCommandFlags("pause", args, {}, { allowFreeTextDash: true });
      const reason = positionals.join(" ");
      return {
        json: parsed.json,
        method: "human.pause",
        params: { ...base, ...(reason ? { reason } : {}) },
      };
    }

    case "resume": {
      parseCommandFlags("resume", args, {}, { allowPositionals: false });
      return { json: parsed.json, method: "human.resume", params: { ...base } };
    }

    case "stop-browser": {
      parseCommandFlags("stop-browser", args, {}, { allowPositionals: false });
      return { json: parsed.json, method: "browser.stop", params: { ...base } };
    }

    default:
      throw new Error(`Unknown command: ${cmd}. Run 'desk --help'.`);
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const parsed = await parseCliCommand(process.argv.slice(2));
  if (parsed.help) {
    printHelp();
    return;
  }

  const { method, params } = parsed;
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

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

export async function runCliMain(): Promise<void> {
  try {
    await main();
  } catch (err) {
    console.error(`desk: ${errorMessage(err)}`);
    process.exit(1);
  }
}

if (isMainModule()) {
  void runCliMain();
}
