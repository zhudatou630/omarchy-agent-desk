// Method names exposed to `desk run` scripts as `desk.<name>(...)` / `page.<name>(...)`
// and `desktop.<name>(...)`. Shared by the daemon side (runner.ts) and worker side (script-worker.ts).
export const SCRIPT_API_METHODS = [
  "open",
  "snapshot",
  "read",
  "click",
  "fill",
  "select",
  "hover",
  "press",
  "type",
  "scroll",
  "eval",
  "wait",
  "screenshot",
  "tabs",
  "newTab",
  "useTab",
  "closeTab",
  "console",
  "viewport",
  "notifyHuman",
] as const;

export type ScriptApiMethod = (typeof SCRIPT_API_METHODS)[number];

export interface ScriptDeskApi {
  open: (url: string, opts?: { newTab?: boolean; tabId?: string; allowForeign?: boolean }) => Promise<unknown>;
  snapshot: (opts?: { interactiveOnly?: boolean; maxNodes?: number; tabId?: string; allowForeign?: boolean }) => Promise<unknown>;
  read: (opts?: { maxChars?: number; tabId?: string; allowForeign?: boolean }) => Promise<unknown>;
  click: (ref: string, opts?: { button?: "left" | "right" | "middle"; clickCount?: number; force?: boolean; tabId?: string; allowForeign?: boolean }) => Promise<unknown>;
  fill: (ref: string, text: string, opts?: { clear?: boolean; submit?: boolean; tabId?: string; allowForeign?: boolean }) => Promise<unknown>;
  select: (ref: string, value: string, opts?: { tabId?: string; allowForeign?: boolean }) => Promise<unknown>;
  hover: (ref: string, opts?: { tabId?: string; allowForeign?: boolean }) => Promise<unknown>;
  press: (key: string, opts?: { tabId?: string; allowForeign?: boolean }) => Promise<unknown>;
  type: (text: string, opts?: { tabId?: string; allowForeign?: boolean }) => Promise<unknown>;
  scroll: (opts?: { deltaY?: number; deltaX?: number; ref?: string; tabId?: string; allowForeign?: boolean }) => Promise<unknown>;
  eval: (expression: string, opts?: { tabId?: string; allowForeign?: boolean }) => Promise<unknown>;
  wait: (opts: { timeMs?: number; text?: string; urlContains?: string; selector?: string; timeoutMs?: number; tabId?: string; allowForeign?: boolean }) => Promise<unknown>;
  screenshot: (opts?: { outPath?: string; fullPage?: boolean; tabId?: string; allowForeign?: boolean }) => Promise<unknown>;
  tabs: (opts?: { all?: boolean }) => Promise<unknown>;
  newTab: (url?: string) => Promise<unknown>;
  useTab: (tabId: string, opts?: { claim?: boolean; allowForeign?: boolean }) => Promise<unknown>;
  closeTab: (tabId?: string) => Promise<unknown>;
  console: (opts?: { onlyErrors?: boolean; limit?: number; clear?: boolean; tabId?: string; allowForeign?: boolean }) => Promise<unknown>;
  viewport: (width: number, height: number, opts?: { deviceScaleFactor?: number; mobile?: boolean; tabId?: string; allowForeign?: boolean }) => Promise<unknown>;
  notifyHuman: (message: string) => Promise<unknown>;
}

export const DESKTOP_SCRIPT_API_METHODS = [
  "windows",
  "launch",
  "use",
  "wait",
  "snapshot",
  "read",
  "click",
  "fill",
  "shot",
  "key",
  "type",
  "configure",
  "focus",
  "close",
  "clipboard",
] as const;

export type DesktopScriptApiMethod = (typeof DESKTOP_SCRIPT_API_METHODS)[number];

export interface ScriptDesktopApi {
  windows: (opts?: { all?: boolean }) => Promise<unknown>;
  launch: (
    cmd: string,
    args?: string[],
    opts?: {
      cwd?: string;
      env?: Record<string, string>;
      enableIme?: boolean;
      float?: boolean;
      size?: [number, number];
      waitWindow?: boolean;
      timeoutMs?: number;
    },
  ) => Promise<unknown>;
  use: (winId: string, opts?: { claim?: boolean; allowForeign?: boolean }) => Promise<unknown>;
  wait: (opts?: {
    winId?: string;
    appClass?: string;
    titleContains?: string;
    text?: string;
    role?: string;
    gone?: boolean;
    all?: boolean;
    allowForeign?: boolean;
    timeMs?: number;
    timeoutMs?: number;
  }) => Promise<unknown>;
  snapshot: (opts?: {
    interactiveOnly?: boolean;
    maxNodes?: number;
    winId?: string;
    allowForeign?: boolean;
  }) => Promise<unknown>;
  read: (opts?: {
    maxChars?: number;
    winId?: string;
    allowForeign?: boolean;
  }) => Promise<unknown>;
  click: (
    ref: string,
    opts?: {
      action?: string;
      winId?: string;
      allowForeign?: boolean;
    },
  ) => Promise<unknown>;
  fill: (
    ref: string,
    text: string,
    opts?: {
      clear?: boolean;
      submit?: boolean;
      winId?: string;
      allowForeign?: boolean;
    },
  ) => Promise<unknown>;
  shot: (opts?: {
    winId?: string;
    output?: string;
    region?: string;
    scale?: number;
    outPath?: string;
    allowForeign?: boolean;
  }) => Promise<unknown>;
  key: (key: string, opts?: { winId?: string; allowForeign?: boolean }) => Promise<unknown>;
  type: (
    text: string,
    opts?: {
      winId?: string;
      delayMs?: number;
      submit?: boolean;
      focus?: boolean;
      allowForeign?: boolean;
    },
  ) => Promise<unknown>;
  configure: (opts: {
    winId?: string;
    resize?: [number, number];
    move?: [number, number];
    workspace?: string;
    silent?: boolean;
    float?: boolean;
    fullscreen?: boolean;
    center?: boolean;
    focus?: boolean;
    allowForeign?: boolean;
  }) => Promise<unknown>;
  focus: (opts?: { winId?: string; allowForeign?: boolean }) => Promise<unknown>;
  close: (winId?: string, opts?: { winId?: string; force?: boolean; allowForeign?: boolean }) => Promise<unknown>;
  clipboard: (opts?: {
    action?: "get" | "set" | "clear";
    text?: string;
    sensitive?: boolean;
    primary?: boolean;
  }) => Promise<unknown>;
}

export interface ScriptOptionSpec {
  argIndex: number;
  keys: readonly string[];
  hints?: Readonly<Record<string, string>>;
}

// Single source of truth for `desk run` option validation in script-worker.ts.
export const SCRIPT_API_OPTION_SPECS: Partial<Record<ScriptApiMethod, ScriptOptionSpec>> = {
  open: { argIndex: 1, keys: ["newTab", "tabId", "allowForeign"], hints: { new: "newTab" } },
  snapshot: { argIndex: 0, keys: ["interactiveOnly", "maxNodes", "tabId", "allowForeign"], hints: { interactive: "interactiveOnly", max: "maxNodes" } },
  read: { argIndex: 0, keys: ["maxChars", "tabId", "allowForeign"], hints: { max: "maxChars" } },
  click: { argIndex: 1, keys: ["button", "clickCount", "force", "tabId", "allowForeign"], hints: { right: "button", double: "clickCount" } },
  fill: { argIndex: 2, keys: ["clear", "submit", "tabId", "allowForeign"] },
  select: { argIndex: 2, keys: ["tabId", "allowForeign"] },
  hover: { argIndex: 1, keys: ["tabId", "allowForeign"] },
  press: { argIndex: 1, keys: ["tabId", "allowForeign"] },
  type: { argIndex: 1, keys: ["tabId", "allowForeign"] },
  scroll: { argIndex: 0, keys: ["deltaY", "deltaX", "ref", "tabId", "allowForeign"], hints: { y: "deltaY", x: "deltaX" } },
  eval: { argIndex: 1, keys: ["tabId", "allowForeign"] },
  wait: { argIndex: 0, keys: ["timeMs", "text", "urlContains", "selector", "timeoutMs", "tabId", "allowForeign"], hints: { ms: "timeMs", timeout: "timeoutMs", url: "urlContains" } },
  screenshot: { argIndex: 0, keys: ["outPath", "fullPage", "tabId", "allowForeign"], hints: { full: "fullPage", path: "outPath" } },
  tabs: { argIndex: 0, keys: ["all"] },
  useTab: { argIndex: 1, keys: ["claim", "allowForeign"], hints: { force: "allowForeign" } },
  console: { argIndex: 0, keys: ["onlyErrors", "limit", "clear", "tabId", "allowForeign"], hints: { errorsOnly: "onlyErrors", errors: "onlyErrors" } },
  viewport: { argIndex: 2, keys: ["deviceScaleFactor", "mobile", "tabId", "allowForeign"], hints: { dpr: "deviceScaleFactor" } },
};

export const DESKTOP_SCRIPT_API_OPTION_SPECS: Partial<Record<DesktopScriptApiMethod, ScriptOptionSpec>> = {
  windows: { argIndex: 0, keys: ["all"] },
  launch: {
    argIndex: 2,
    keys: ["cwd", "env", "enableIme", "float", "size", "waitWindow", "timeoutMs"],
    hints: { ime: "enableIme", wait: "waitWindow", timeout: "timeoutMs" },
  },
  use: { argIndex: 1, keys: ["claim", "allowForeign"], hints: { force: "allowForeign" } },
  wait: {
    argIndex: 0,
    keys: ["winId", "appClass", "titleContains", "text", "role", "gone", "all", "allowForeign", "timeMs", "timeoutMs"],
    hints: { class: "appClass", title: "titleContains", ms: "timeMs", timeout: "timeoutMs", win: "winId" },
  },
  snapshot: {
    argIndex: 0,
    keys: ["interactiveOnly", "maxNodes", "winId", "allowForeign"],
    hints: { interactive: "interactiveOnly", max: "maxNodes", win: "winId", force: "allowForeign" },
  },
  read: {
    argIndex: 0,
    keys: ["maxChars", "winId", "allowForeign"],
    hints: { max: "maxChars", win: "winId", force: "allowForeign" },
  },
  click: {
    argIndex: 1,
    keys: ["action", "winId", "allowForeign"],
    hints: { win: "winId", force: "allowForeign" },
  },
  fill: {
    argIndex: 2,
    keys: ["clear", "submit", "winId", "allowForeign"],
    hints: { win: "winId", force: "allowForeign" },
  },
  shot: {
    argIndex: 0,
    keys: ["winId", "output", "region", "scale", "outPath", "allowForeign"],
    hints: { path: "outPath", win: "winId" },
  },
  key: { argIndex: 1, keys: ["winId", "allowForeign"], hints: { win: "winId", force: "allowForeign" } },
  type: {
    argIndex: 1,
    keys: ["winId", "delayMs", "submit", "focus", "allowForeign"],
    hints: { delay: "delayMs", win: "winId", force: "allowForeign" },
  },
  configure: {
    argIndex: 0,
    keys: ["winId", "resize", "move", "workspace", "silent", "float", "fullscreen", "center", "focus", "allowForeign"],
    hints: { size: "resize", win: "winId" },
  },
  focus: { argIndex: 0, keys: ["winId", "allowForeign"], hints: { win: "winId", force: "allowForeign" } },
  close: { argIndex: 1, keys: ["winId", "force", "allowForeign"], hints: { win: "winId" } },
  clipboard: { argIndex: 0, keys: ["action", "text", "sensitive", "primary"] },
};

// Compile-time guards: method lists and API interfaces must list the exact same names.
type _MissingFromList = Exclude<keyof ScriptDeskApi, ScriptApiMethod>;
type _MissingFromApi = Exclude<ScriptApiMethod, keyof ScriptDeskApi>;
export const _scriptApiInSync: [_MissingFromList, _MissingFromApi] extends [never, never] ? true : never = true;

type _MissingDesktopFromList = Exclude<keyof ScriptDesktopApi, DesktopScriptApiMethod>;
type _MissingDesktopFromApi = Exclude<DesktopScriptApiMethod, keyof ScriptDesktopApi>;
export const _desktopScriptApiInSync: [_MissingDesktopFromList, _MissingDesktopFromApi] extends [never, never]
  ? true
  : never = true;

// Messages between the daemon (parent) and the script worker.
export type WorkerToParent =
  | { type: "ready" }
  | { type: "call"; id: number; method: string; args: unknown[] }
  | { type: "log"; line: string }
  | { type: "done"; result: unknown }
  | { type: "error"; message: string };

export type ParentToWorker =
  | { type: "exec"; code: string; space: string; mode: string }
  | { type: "reply"; id: number; ok: true; result: unknown }
  | { type: "reply"; id: number; ok: false; error: { code: string; message: string } };
