import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DeskCore } from "../daemon/core.ts";
import { DeskError } from "../shared/errors.ts";
import { errorMessage } from "../shared/util.ts";

interface McpSession {
  id: string;
  defaultSpace: string;
  createdAt: number;
  lastSeenAt: number;
}

interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const SERVER_INFO = {
  name: "omarchy-agent-desk",
  version: "0.1.0",
};

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const SERVER_INSTRUCTIONS = [
  "Omarchy Agent Desk: OS-isolated Chrome and native Wayland/Hyprland desktop apps in special:agent (human-visible on Super+Alt+A, zero focus theft) plus on-demand headless Chrome (mode='ephemeral').",
  "Every MCP session automatically gets its own isolated Space; pass 'space' to share or switch spaces.",
  "Browser workflow: open -> read (for text) or snapshot (for @eN refs) -> click/fill/select/press -> wait. Prefer script_run (exposes both `page.*` and `desktop.*`) to batch multi-step interactions in one call.",
  "Desktop workflow: desktop_launch (spawns silently in special:agent) -> desktop_read (semantic text) or desktop_snapshot (AT-SPI @uN control refs) -> desktop_click / desktop_fill (zero-focus background Unicode/Chinese input) / desktop_shot (grim -T capture) / desktop_key / desktop_type -> desktop_close. User windows ('human') can be inspected read-only and controlled only when allowForeign=true.",
  "When login/2FA/CAPTCHA is required, call human_notify (pause=true blocks mutating actions until human_resume or 'desk resume').",
].join("\n");

const COMMON_DESKTOP_PROPS = {
  space: {
    type: "string",
    description: "Logical Space name isolating windows. Defaults to this MCP session's dedicated Space.",
  },
  winId: {
    type: "string",
    description: "Optional desktop window ID (e.g. 'w1'). Defaults to the Space's active desktop window.",
  },
  allowForeign: {
    type: "boolean",
    description: "Allow targeting a user ('human') window or a window owned by another Space.",
  },
};

const COMMON_TARGET_PROPS = {
  mode: {
    type: "string",
    enum: ["workspace", "ephemeral"],
    description: "Browser context: 'workspace' (default, persistent headed Chrome in special:agent) or 'ephemeral' (clean headless Chrome).",
  },
  space: {
    type: "string",
    description: "Logical Space name isolating tabs. Defaults to this MCP session's dedicated Space.",
  },
  tabId: {
    type: "string",
    description: "Optional tabId (e.g. 't1'). Defaults to the Space's active tab.",
  },
  allowForeign: {
    type: "boolean",
    description: "Allow per-call access to a user ('human') tab or a tab owned by another Space without claiming ownership.",
  },
};

export const MCP_TOOLS: McpToolDef[] = [
  {
    name: "status",
    description: "Inspect daemon status, active browsers, Hyprland special:agent state, pause flag, and open Spaces.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "tabs",
    description: "List open browser tabs in this Space (or all tabs across Spaces with all=true).",
    inputSchema: {
      type: "object",
      properties: {
        mode: COMMON_TARGET_PROPS.mode,
        space: COMMON_TARGET_PROPS.space,
        all: { type: "boolean", description: "Include tabs owned by other spaces and human tabs." },
      },
    },
  },
  {
    name: "tab_new",
    description: "Open a new tab owned by this Space.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Initial URL (default about:blank)." },
        mode: COMMON_TARGET_PROPS.mode,
        space: COMMON_TARGET_PROPS.space,
      },
    },
  },
  {
    name: "tab_use",
    description: "Switch the Space's active tab to tabId.",
    inputSchema: {
      type: "object",
      required: ["tabId"],
      properties: {
        tabId: { type: "string" },
        claim: { type: "boolean", description: "Claim a human-opened tab into this Space." },
        allowForeign: COMMON_TARGET_PROPS.allowForeign,
        mode: COMMON_TARGET_PROPS.mode,
        space: COMMON_TARGET_PROPS.space,
      },
    },
  },
  {
    name: "tab_close",
    description: "Close a tab owned by this Space (or the Space's active tab).",
    inputSchema: {
      type: "object",
      properties: {
        tabId: COMMON_TARGET_PROPS.tabId,
        mode: COMMON_TARGET_PROPS.mode,
        space: COMMON_TARGET_PROPS.space,
      },
    },
  },
  {
    name: "space_close",
    description:
      "Close all browser tabs and agent-launched desktop windows belonging to this Space (claimed user windows revert to 'human').",
    inputSchema: {
      type: "object",
      properties: {
        mode: COMMON_TARGET_PROPS.mode,
        space: COMMON_TARGET_PROPS.space,
      },
    },
  },
  {
    name: "open",
    description: "Navigate the Space's active tab (creating one if needed) to a URL.",
    inputSchema: {
      type: "object",
      required: ["url"],
      properties: {
        url: { type: "string" },
        newTab: { type: "boolean", description: "Open in a fresh tab instead of reusing active tab." },
        ...COMMON_TARGET_PROPS,
      },
    },
  },
  {
    name: "snapshot",
    description: "Capture a compact Accessibility Tree snapshot with @eN element refs for interaction.",
    inputSchema: {
      type: "object",
      properties: {
        interactiveOnly: { type: "boolean", description: "Only emit interactive controls with @eN refs." },
        maxNodes: { type: "number", description: "Maximum number of interactive nodes (default 260)." },
        ...COMMON_TARGET_PROPS,
      },
    },
  },
  {
    name: "read",
    description: "Extract clean visible text from the current page (cheaper than snapshot when just reading).",
    inputSchema: {
      type: "object",
      properties: {
        maxChars: { type: "number", description: "Character limit (default 16000)." },
        ...COMMON_TARGET_PROPS,
      },
    },
  },
  {
    name: "click",
    description: "Click an element by @eN ref from the latest snapshot. Checks occlusion and returns structured outcome.",
    inputSchema: {
      type: "object",
      required: ["ref"],
      properties: {
        ref: { type: "string", description: "Element reference like '@e5'." },
        button: { type: "string", enum: ["left", "right", "middle"] },
        clickCount: { type: "number" },
        force: { type: "boolean", description: "Click even if hit-test detects an overlay." },
        ...COMMON_TARGET_PROPS,
      },
    },
  },
  {
    name: "fill",
    description: "Focus and fill text (supports Chinese/Unicode) into an input/textarea/contenteditable by @eN ref.",
    inputSchema: {
      type: "object",
      required: ["ref", "text"],
      properties: {
        ref: { type: "string" },
        text: { type: "string" },
        clear: { type: "boolean", description: "Clear existing value first (default true)." },
        submit: { type: "boolean", description: "Press Enter after filling." },
        ...COMMON_TARGET_PROPS,
      },
    },
  },
  {
    name: "select",
    description: "Select an option by value or visible label on a <select> element by @eN ref.",
    inputSchema: {
      type: "object",
      required: ["ref", "value"],
      properties: {
        ref: { type: "string" },
        value: { type: "string" },
        ...COMMON_TARGET_PROPS,
      },
    },
  },
  {
    name: "hover",
    description: "Move pointer over an element by @eN ref.",
    inputSchema: {
      type: "object",
      required: ["ref"],
      properties: {
        ref: { type: "string" },
        ...COMMON_TARGET_PROPS,
      },
    },
  },
  {
    name: "press",
    description: "Send a keyboard key or chord (e.g. 'Enter', 'Escape', 'Tab', 'Control+a').",
    inputSchema: {
      type: "object",
      required: ["key"],
      properties: {
        key: { type: "string" },
        ...COMMON_TARGET_PROPS,
      },
    },
  },
  {
    name: "type",
    description: "Insert Unicode/Chinese text directly at the currently focused element.",
    inputSchema: {
      type: "object",
      required: ["text"],
      properties: {
        text: { type: "string" },
        ...COMMON_TARGET_PROPS,
      },
    },
  },
  {
    name: "scroll",
    description: "Scroll the page by deltaY/deltaX or scroll a @eN ref into view.",
    inputSchema: {
      type: "object",
      properties: {
        ref: { type: "string" },
        deltaY: { type: "number" },
        deltaX: { type: "number" },
        ...COMMON_TARGET_PROPS,
      },
    },
  },
  {
    name: "eval",
    description: "Evaluate a JavaScript expression in the page and return JSON-serializable value.",
    inputSchema: {
      type: "object",
      required: ["expression"],
      properties: {
        expression: { type: "string" },
        ...COMMON_TARGET_PROPS,
      },
    },
  },
  {
    name: "wait",
    description: "Wait for timeMs, visible text, urlContains, or CSS selector.",
    inputSchema: {
      type: "object",
      properties: {
        timeMs: { type: "number" },
        text: { type: "string" },
        urlContains: { type: "string" },
        selector: { type: "string" },
        timeoutMs: { type: "number" },
        ...COMMON_TARGET_PROPS,
      },
    },
  },
  {
    name: "screenshot",
    description: "Capture a PNG screenshot of the tab, save to shots cache dir, and return path (+ optional inline image).",
    inputSchema: {
      type: "object",
      properties: {
        fullPage: { type: "boolean" },
        outPath: { type: "string" },
        inlineImage: { type: "boolean", description: "Include base64 PNG image content block (default true)." },
        ...COMMON_TARGET_PROPS,
      },
    },
  },
  {
    name: "console",
    description: "Read buffered console messages, uncaught exceptions, and failed HTTP requests for the tab.",
    inputSchema: {
      type: "object",
      properties: {
        onlyErrors: { type: "boolean" },
        limit: { type: "number" },
        clear: { type: "boolean" },
        ...COMMON_TARGET_PROPS,
      },
    },
  },
  {
    name: "viewport",
    description: "Override viewport width/height/DPR/mobile emulation for the tab.",
    inputSchema: {
      type: "object",
      required: ["width", "height"],
      properties: {
        width: { type: "number" },
        height: { type: "number" },
        deviceScaleFactor: { type: "number" },
        mobile: { type: "boolean" },
        ...COMMON_TARGET_PROPS,
      },
    },
  },
  {
    name: "script_run",
    description:
      "Execute a multi-step async JS block inside the daemon using `desk`/`page` and `desktop` helpers in a single round-trip.",
    inputSchema: {
      type: "object",
      required: ["code"],
      properties: {
        code: {
          type: "string",
          description:
            "Async JS body with access to `desk`/`page.*` (browser) and `desktop.*` (Wayland/AT-SPI) methods and `return` value.",
        },
        timeoutMs: { type: "number" },
        mode: COMMON_TARGET_PROPS.mode,
        space: COMMON_TARGET_PROPS.space,
      },
    },
  },
  {
    name: "human_notify",
    description: "Send an Omarchy desktop notification asking the user to press Super+Alt+A to log in, solve 2FA/CAPTCHA, or approve an action.",
    inputSchema: {
      type: "object",
      required: ["message"],
      properties: {
        message: { type: "string" },
        title: { type: "string" },
        pause: { type: "boolean", description: "Pause page actions (input, navigation, eval, screenshots) until human_resume." },
        space: COMMON_TARGET_PROPS.space,
      },
    },
  },
  {
    name: "human_pause",
    description: "Pause page actions for all Spaces (e.g. while the user takes over the agent Chrome). Read-only snapshot/read/wait still work.",
    inputSchema: {
      type: "object",
      properties: { reason: { type: "string" } },
    },
  },
  {
    name: "human_resume",
    description: "Resume page and desktop actions after a human_pause or human_notify(pause=true).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "desktop_windows",
    description: "List Wayland/Hyprland desktop windows owned by this Space (or all desktop windows with all=true).",
    inputSchema: {
      type: "object",
      properties: {
        all: { type: "boolean", description: "Include user ('human') windows and other Spaces' windows." },
        space: COMMON_DESKTOP_PROPS.space,
      },
    },
  },
  {
    name: "desktop_launch",
    description: "Launch a native desktop app silently inside Hyprland special:agent (zero focus theft, tracked in its own systemd scope owned by this Space).",
    inputSchema: {
      type: "object",
      required: ["cmd"],
      properties: {
        cmd: { type: "string", description: "Executable name or path." },
        args: { type: "array", items: { type: "string" }, description: "Command arguments." },
        cwd: { type: "string", description: "Working directory." },
        env: { type: "object", additionalProperties: { type: "string" }, description: "Extra environment variables." },
        enableIme: { type: "boolean", description: "Keep desktop IME (fcitx5) enabled instead of simple ASCII input." },
        float: { type: "boolean", description: "Start as floating window." },
        size: {
          type: "array",
          items: { type: "number" },
          minItems: 2,
          maxItems: 2,
          description: "Initial [width, height] in pixels.",
        },
        waitWindow: { type: "boolean", description: "Wait for a window to map (default true)." },
        timeoutMs: { type: "number", description: "Window wait timeout in ms (default 15000)." },
        space: COMMON_DESKTOP_PROPS.space,
      },
    },
  },
  {
    name: "desktop_use",
    description: "Set the Space's active desktop window (optionally claiming a 'human' window).",
    inputSchema: {
      type: "object",
      required: ["winId"],
      properties: {
        winId: { type: "string", description: "Window ID like 'w1'." },
        claim: { type: "boolean", description: "Claim a user window into this Space (reverts to 'human' on Space close without killing it)." },
        allowForeign: COMMON_DESKTOP_PROPS.allowForeign,
        space: COMMON_DESKTOP_PROPS.space,
      },
    },
  },
  {
    name: "desktop_wait",
    description: "Wait for a desktop window matching winId / appClass / titleContains (and/or AT-SPI semantic text / role inside the window) to appear or disappear (gone=true).",
    inputSchema: {
      type: "object",
      properties: {
        winId: COMMON_DESKTOP_PROPS.winId,
        appClass: { type: "string", description: "Exact window class / app-id (case-insensitive)." },
        titleContains: { type: "string", description: "Case-insensitive window title substring." },
        text: { type: "string", description: "Case-insensitive AT-SPI semantic text substring to wait for inside the window." },
        role: { type: "string", description: "Case-insensitive AT-SPI control role (e.g. 'dialog', 'button', 'label') to wait for." },
        gone: { type: "boolean", description: "Wait until matching window(s) or AT-SPI node(s) disappear." },
        all: { type: "boolean", description: "Search across user ('human') windows too." },
        allowForeign: COMMON_DESKTOP_PROPS.allowForeign,
        timeMs: { type: "number" },
        timeoutMs: { type: "number" },
        space: COMMON_DESKTOP_PROPS.space,
      },
    },
  },
  {
    name: "desktop_snapshot",
    description: "Capture a compact AT-SPI 2.0 semantic accessibility tree of a desktop window with daemon-wide @uN control refs, states, and bounds (zero focus theft).",
    inputSchema: {
      type: "object",
      properties: {
        interactiveOnly: { type: "boolean", description: "Only emit interactive controls with @uN refs." },
        maxNodes: { type: "number", description: "Maximum number of interactive nodes (default 260)." },
        ...COMMON_DESKTOP_PROPS,
      },
    },
  },
  {
    name: "desktop_read",
    description: "Extract clean visible semantic text (including active dialogs/alerts) from a desktop window via AT-SPI 2.0 without taking a screenshot.",
    inputSchema: {
      type: "object",
      properties: {
        maxChars: { type: "number", description: "Character limit (default 16000)." },
        ...COMMON_DESKTOP_PROPS,
      },
    },
  },
  {
    name: "desktop_click",
    description: "Trigger a desktop control by @uN ref via AT-SPI Action / Selection in the background (zero focus theft, zero pointer movement).",
    inputSchema: {
      type: "object",
      required: ["ref"],
      properties: {
        ref: { type: "string", description: "Desktop control ref like '@u3' from desktop_snapshot." },
        action: { type: "string", description: "Optional explicit AT-SPI action name (e.g. 'click', 'toggle', 'activate')." },
        ...COMMON_DESKTOP_PROPS,
      },
    },
  },
  {
    name: "desktop_fill",
    description: "Fill arbitrary Unicode / Chinese text (or numeric Value) into a desktop control by @uN ref via AT-SPI EditableText / Value in the background with zero focus theft, verifying the committed value.",
    inputSchema: {
      type: "object",
      required: ["ref", "text"],
      properties: {
        ref: { type: "string", description: "Desktop control ref like '@u1' from desktop_snapshot." },
        text: { type: "string", description: "Unicode text (or number string for Value controls) to fill." },
        clear: { type: "boolean", description: "Clear existing value first (default true)." },
        submit: { type: "boolean", description: "Focus the control inside its window and send Return after filling (zero OS focus theft)." },
        ...COMMON_DESKTOP_PROPS,
      },
    },
  },
  {
    name: "desktop_shot",
    description: "Capture a PNG screenshot of a desktop window in the background via grim -T (zero focus theft), or an output / region.",
    inputSchema: {
      type: "object",
      properties: {
        winId: COMMON_DESKTOP_PROPS.winId,
        output: { type: "string", description: "Monitor name (e.g. 'eDP-1') or 'focused' instead of a single window." },
        region: { type: "string", description: "Screen region 'X,Y WxH' instead of a single window." },
        scale: { type: "number", description: "Optional grim output scale factor (e.g. 0.5 for HiDPI)." },
        outPath: { type: "string", description: "Optional absolute output PNG path." },
        inlineImage: { type: "boolean", description: "Include base64 PNG image content block (default true)." },
        allowForeign: COMMON_DESKTOP_PROPS.allowForeign,
        space: COMMON_DESKTOP_PROPS.space,
      },
    },
  },
  {
    name: "desktop_key",
    description: "Send a keyboard key or chord (e.g. 'Return', 'Escape', 'Control+s', 'Alt+F4') directly to a desktop window without stealing focus.",
    inputSchema: {
      type: "object",
      required: ["key"],
      properties: {
        key: { type: "string" },
        ...COMMON_DESKTOP_PROPS,
      },
    },
  },
  {
    name: "desktop_type",
    description: "Type keyboard text into a desktop window. Printable US-ASCII is sent in the background without stealing focus; for zero-focus Unicode/Chinese input prefer desktop_fill('@uN', text), or pass focus=true to type via wtype.",
    inputSchema: {
      type: "object",
      required: ["text"],
      properties: {
        text: { type: "string" },
        delayMs: { type: "number", description: "Per-key delay in ms for background ASCII typing (default 16)." },
        submit: { type: "boolean", description: "Press Return after typing." },
        focus: { type: "boolean", description: "Temporarily focus the window and type via wtype (required for non-ASCII / Chinese)." },
        ...COMMON_DESKTOP_PROPS,
      },
    },
  },
  {
    name: "desktop_configure",
    description: "Resize, move, float, fullscreen, center, change workspace, or focus a desktop window.",
    inputSchema: {
      type: "object",
      properties: {
        resize: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 },
        move: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 },
        workspace: { type: "string", description: "Target workspace (e.g. 'special:agent' or '2')." },
        silent: { type: "boolean", description: "Do not switch active workspace when moving (default true)." },
        float: { type: "boolean" },
        fullscreen: { type: "boolean" },
        center: { type: "boolean" },
        focus: { type: "boolean", description: "Give Wayland keyboard focus to this window." },
        ...COMMON_DESKTOP_PROPS,
      },
    },
  },
  {
    name: "desktop_close",
    description: "Close a desktop window gracefully (or kill with force=true).",
    inputSchema: {
      type: "object",
      properties: {
        force: { type: "boolean", description: "Force-stop/SIGKILL if graceful close does not exit." },
        ...COMMON_DESKTOP_PROPS,
      },
    },
  },
  {
    name: "desktop_clipboard",
    description: "Read, write, or clear the Wayland clipboard via wl-paste / wl-copy.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["get", "set", "clear"], description: "Defaults to 'set' when text is provided, otherwise 'get'." },
        text: { type: "string", description: "Text to copy when action='set'." },
        sensitive: { type: "boolean", description: "Pass --sensitive to wl-copy so Omarchy clipboard history skips recording it." },
        primary: { type: "boolean", description: "Use primary selection instead of clipboard." },
      },
    },
  },
];

const TOOL_TO_RPC: Record<string, string> = {
  status: "status",
  tabs: "tab.list",
  tab_new: "tab.new",
  tab_use: "tab.use",
  tab_close: "tab.close",
  space_close: "space.close",
  open: "page.open",
  snapshot: "page.snapshot",
  read: "page.read",
  click: "page.click",
  fill: "page.fill",
  select: "page.select",
  hover: "page.hover",
  press: "page.press",
  type: "page.type",
  scroll: "page.scroll",
  eval: "page.eval",
  wait: "page.wait",
  screenshot: "page.screenshot",
  console: "page.console",
  viewport: "page.viewport",
  script_run: "script.run",
  human_notify: "human.notify",
  human_pause: "human.pause",
  human_resume: "human.resume",
  desktop_windows: "desktop.windows",
  desktop_launch: "desktop.launch",
  desktop_use: "desktop.use",
  desktop_wait: "desktop.wait",
  desktop_snapshot: "desktop.snapshot",
  desktop_read: "desktop.read",
  desktop_click: "desktop.click",
  desktop_fill: "desktop.fill",
  desktop_shot: "desktop.shot",
  desktop_key: "desktop.key",
  desktop_type: "desktop.type",
  desktop_configure: "desktop.configure",
  desktop_close: "desktop.close",
  desktop_clipboard: "desktop.clipboard",
};

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload)),
    ...headers,
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return null;
  return JSON.parse(raw);
}

export class McpHttpHandler {
  private core: DeskCore;
  private sessions = new Map<string, McpSession>();
  private readonly sessionIdleMs: number;
  private readonly pruneTimer: ReturnType<typeof setInterval>;

  constructor(core: DeskCore, sessionIdleMs = 12 * 3_600_000) {
    this.core = core;
    this.sessionIdleMs = sessionIdleMs;
    this.pruneTimer = setInterval(() => this.pruneSessions(), 10 * 60_000);
    this.pruneTimer.unref();
  }

  /** Forget sessions idle longer than sessionIdleMs (their Spaces are reaped by DeskCore). */
  pruneSessions(now = Date.now()): void {
    for (const [id, s] of this.sessions) {
      if (now - s.lastSeenAt >= this.sessionIdleMs) this.sessions.delete(id);
    }
  }

  dispose(): void {
    clearInterval(this.pruneTimer);
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method || "GET").toUpperCase();

    if (method === "GET") {
      res.writeHead(405, { allow: "POST, DELETE" });
      res.end();
      return;
    }

    if (method === "DELETE") {
      const sid = String(req.headers["mcp-session-id"] || "");
      if (sid) {
        const session = this.sessions.get(sid);
        this.sessions.delete(sid);
        // Session ended: close its default Space's tabs so they don't pile up in persistent Chrome.
        // Fire-and-forget; space.close may wait while the desk is paused.
        void this.core.releaseSpace(session?.defaultSpace ?? `mcp-${sid.slice(0, 8)}`);
      }
      res.writeHead(204);
      res.end();
      return;
    }

    if (method !== "POST") {
      res.writeHead(405, { allow: "POST, DELETE" });
      res.end();
      return;
    }

    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: `Parse error: ${errorMessage(err)}` },
      });
      return;
    }

    if (!body || typeof body !== "object") {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid JSON-RPC request" },
      });
      return;
    }

    const msg = body as {
      jsonrpc?: string;
      id?: string | number | null;
      method?: string;
      params?: Record<string, unknown>;
    };

    const isNotification = msg.id === undefined;
    const headerSessionId = typeof req.headers["mcp-session-id"] === "string"
      ? req.headers["mcp-session-id"]
      : undefined;

    if (msg.method === "initialize") {
      const sessionId = randomUUID();
      const session: McpSession = {
        id: sessionId,
        defaultSpace: `mcp-${sessionId.slice(0, 8)}`,
        createdAt: Date.now(),
        lastSeenAt: Date.now(),
      };
      this.sessions.set(sessionId, session);

      const requested = msg.params?.protocolVersion;
      const requestedVersion =
        typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0];

      sendJson(
        res,
        200,
        {
          jsonrpc: "2.0",
          id: msg.id ?? null,
          result: {
            protocolVersion: requestedVersion,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: SERVER_INFO,
            instructions: SERVER_INSTRUCTIONS,
          },
        },
        { "mcp-session-id": sessionId },
      );
      return;
    }

    if (isNotification) {
      if (headerSessionId) {
        const s = this.sessions.get(headerSessionId);
        if (s) s.lastSeenAt = Date.now();
      }
      res.writeHead(202);
      res.end();
      return;
    }

    let session: McpSession | undefined;
    if (headerSessionId) {
      session = this.sessions.get(headerSessionId);
      if (!session) {
        // Recreate statelessly on daemon restart so clients don't break abruptly
        session = {
          id: headerSessionId,
          defaultSpace: `mcp-${headerSessionId.slice(0, 8)}`,
          createdAt: Date.now(),
          lastSeenAt: Date.now(),
        };
        this.sessions.set(headerSessionId, session);
      } else {
        session.lastSeenAt = Date.now();
      }
    }

    const replyHeaders: Record<string, string> = session ? { "mcp-session-id": session.id } : {};

    try {
      if (msg.method === "ping") {
        sendJson(res, 200, { jsonrpc: "2.0", id: msg.id ?? null, result: {} }, replyHeaders);
        return;
      }

      if (msg.method === "tools/list") {
        sendJson(
          res,
          200,
          { jsonrpc: "2.0", id: msg.id ?? null, result: { tools: MCP_TOOLS } },
          replyHeaders,
        );
        return;
      }

      if (msg.method === "tools/call") {
        const toolName = String(msg.params?.name || "");
        const rawArgs = (msg.params?.arguments || {}) as Record<string, unknown>;
        const rpcMethod = TOOL_TO_RPC[toolName];
        if (!rpcMethod) {
          sendJson(
            res,
            200,
            {
              jsonrpc: "2.0",
              id: msg.id ?? null,
              result: {
                isError: true,
                content: [{ type: "text", text: `Unknown tool: ${toolName}` }],
              },
            },
            replyHeaders,
          );
          return;
        }

        const effectiveArgs: Record<string, unknown> = {
          ...(session && rawArgs.space === undefined ? { space: session.defaultSpace } : {}),
          ...rawArgs,
        };
        const isShotTool = toolName === "screenshot" || toolName === "desktop_shot";
        const inlineImage = isShotTool && rawArgs.inlineImage !== false;
        if (inlineImage) {
          effectiveArgs.includeBase64 = true;
        }

        const result = await this.core.invoke(rpcMethod, effectiveArgs);

        if (isShotTool && result && typeof result === "object") {
          const shot = result as { path: string; base64?: string; [k: string]: unknown };
          const { base64, ...rest } = shot;
          const content: Array<Record<string, unknown>> = [
            { type: "text", text: JSON.stringify(rest) },
          ];
          if (inlineImage && typeof base64 === "string") {
            content.push({ type: "image", data: base64, mimeType: "image/png" });
          }
          sendJson(
            res,
            200,
            {
              jsonrpc: "2.0",
              id: msg.id ?? null,
              result: {
                content,
                structuredContent: rest,
                isError: false,
              },
            },
            replyHeaders,
          );
          return;
        }

        const textSummary =
          (toolName === "snapshot" || toolName === "desktop_snapshot") &&
          result &&
          typeof result === "object" &&
          "text" in result
            ? String((result as { text: string }).text || "(empty snapshot)")
            : JSON.stringify(result);

        sendJson(
          res,
          200,
          {
            jsonrpc: "2.0",
            id: msg.id ?? null,
            result: {
              content: [{ type: "text", text: textSummary }],
              structuredContent: result,
              isError: false,
            },
          },
          replyHeaders,
        );
        return;
      }

      sendJson(
        res,
        200,
        {
          jsonrpc: "2.0",
          id: msg.id ?? null,
          error: { code: -32601, message: `Method not found: ${String(msg.method)}` },
        },
        replyHeaders,
      );
    } catch (err) {
      const isDeskErr = err instanceof DeskError;
      const errPayload = {
        code: isDeskErr ? err.code : "INTERNAL_ERROR",
        message: errorMessage(err),
        ...(isDeskErr && err.detail !== undefined ? { detail: err.detail } : {}),
      };
      if (msg.method === "tools/call") {
        sendJson(
          res,
          200,
          {
            jsonrpc: "2.0",
            id: msg.id ?? null,
            result: {
              isError: true,
              content: [{ type: "text", text: JSON.stringify(errPayload) }],
              structuredContent: errPayload,
            },
          },
          replyHeaders,
        );
      } else {
        sendJson(
          res,
          200,
          {
            jsonrpc: "2.0",
            id: msg.id ?? null,
            error: { code: -32603, message: errPayload.message, data: errPayload },
          },
          replyHeaders,
        );
      }
    }
  }
}
