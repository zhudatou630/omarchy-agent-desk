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
  console.log(`desk — Omarchy Agent Desk CLI (Workspace Chrome in Hyprland special:agent + Ephemeral Headless)

Global options:
  -s, --space <name>     Space name for tab isolation (default: $AGENT_DESK_SPACE or $PI_SESSION_ID or 'default')
  -m, --mode <mode>      workspace (default, headed in special:agent) | ephemeral (headless localhost/dev)
  -t, --tab <tabId>      Target specific tabId (e.g. t1)
  --ephemeral            Shorthand for --mode ephemeral
  --json                 Print raw JSON output

Commands:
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
  shot [out.png] [--full]             Capture screenshot and print saved PNG path
  console [--errors] [--limit N] [--clear]
  viewport <w> <h> [--mobile] [--dpr N]
  tabs [--all]                        List tabs in Space (or all tabs)
  tab new [url] | tab use <id> [--claim] | tab close [id]
  spaces | space close [name]
  run [file.js | --code "..." | --stdin]   Run multi-step async JS script in 1 round-trip
  notify <message> [--pause]          Notify user on desktop (Super+Alt+A to inspect/take over)
  toggle                              Toggle Hyprland special:agent drawer
  pause [reason] | resume             Pause/resume page actions (input, navigation, eval, screenshots)
  stop-browser                        Stop browser for selected mode`);
}

interface ParsedGlobal {
  mode: BrowserMode;
  space: string;
  tabId?: string;
  json: boolean;
  rest: string[];
}

function parseGlobalFlags(argv: string[]): ParsedGlobal {
  let mode: BrowserMode = "workspace";
  let space = defaultSpace();
  let tabId: string | undefined;
  let json = false;
  const rest: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") {
      json = true;
    } else if (a === "--ephemeral") {
      mode = "ephemeral";
    } else if ((a === "--mode" || a === "-m") && argv[i + 1]) {
      const raw = argv[++i];
      if (raw !== "workspace" && raw !== "ephemeral") {
        throw new Error(`Invalid --mode '${raw}' (expected workspace or ephemeral)`);
      }
      mode = raw;
    } else if ((a === "--space" || a === "-s") && argv[i + 1]) {
      space = argv[++i];
    } else if ((a === "--tab" || a === "-t") && argv[i + 1]) {
      tabId = argv[++i];
    } else {
      rest.push(a);
    }
  }
  return { mode, space, tabId, json, rest };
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

    case "spaces": {
      method = "space.list";
      break;
    }

    case "space": {
      if (args[0] === "close") {
        method = "space.close";
        params = { ...base, ...(args[1] ? { space: args[1] } : {}) };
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
  } else if (method === "page.screenshot" && r && typeof r.path === "string" && r.path) {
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
