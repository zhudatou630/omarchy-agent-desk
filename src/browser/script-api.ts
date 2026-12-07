// Method names exposed to `desk run` scripts as `desk.<name>(...)` / `page.<name>(...)`.
// Shared by the daemon side (runner.ts) and the worker side (script-worker.ts).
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
  open: (url: string, opts?: { newTab?: boolean; tabId?: string }) => Promise<unknown>;
  snapshot: (opts?: { interactiveOnly?: boolean; maxNodes?: number; tabId?: string }) => Promise<unknown>;
  read: (opts?: { maxChars?: number; tabId?: string }) => Promise<unknown>;
  click: (ref: string, opts?: { button?: "left" | "right" | "middle"; clickCount?: number; force?: boolean; tabId?: string }) => Promise<unknown>;
  fill: (ref: string, text: string, opts?: { clear?: boolean; submit?: boolean; tabId?: string }) => Promise<unknown>;
  select: (ref: string, value: string, opts?: { tabId?: string }) => Promise<unknown>;
  hover: (ref: string, opts?: { tabId?: string }) => Promise<unknown>;
  press: (key: string, opts?: { tabId?: string }) => Promise<unknown>;
  type: (text: string, opts?: { tabId?: string }) => Promise<unknown>;
  scroll: (opts?: { deltaY?: number; deltaX?: number; ref?: string; tabId?: string }) => Promise<unknown>;
  eval: (expression: string, opts?: { tabId?: string }) => Promise<unknown>;
  wait: (opts: { timeMs?: number; text?: string; urlContains?: string; selector?: string; timeoutMs?: number; tabId?: string }) => Promise<unknown>;
  screenshot: (opts?: { outPath?: string; fullPage?: boolean; tabId?: string }) => Promise<unknown>;
  tabs: (opts?: { all?: boolean }) => Promise<unknown>;
  newTab: (url?: string) => Promise<unknown>;
  useTab: (tabId: string) => Promise<unknown>;
  closeTab: (tabId?: string) => Promise<unknown>;
  console: (opts?: { onlyErrors?: boolean; limit?: number; clear?: boolean; tabId?: string }) => Promise<unknown>;
  viewport: (width: number, height: number, opts?: { deviceScaleFactor?: number; mobile?: boolean; tabId?: string }) => Promise<unknown>;
  notifyHuman: (message: string) => Promise<unknown>;
}

export interface ScriptOptionSpec {
  argIndex: number;
  keys: readonly string[];
  hints?: Readonly<Record<string, string>>;
}

// Single source of truth for `desk run` option validation in script-worker.ts.
export const SCRIPT_API_OPTION_SPECS: Partial<Record<ScriptApiMethod, ScriptOptionSpec>> = {
  open: { argIndex: 1, keys: ["newTab", "tabId"], hints: { new: "newTab" } },
  snapshot: { argIndex: 0, keys: ["interactiveOnly", "maxNodes", "tabId"], hints: { interactive: "interactiveOnly", max: "maxNodes" } },
  read: { argIndex: 0, keys: ["maxChars", "tabId"], hints: { max: "maxChars" } },
  click: { argIndex: 1, keys: ["button", "clickCount", "force", "tabId"], hints: { right: "button", double: "clickCount" } },
  fill: { argIndex: 2, keys: ["clear", "submit", "tabId"] },
  select: { argIndex: 2, keys: ["tabId"] },
  hover: { argIndex: 1, keys: ["tabId"] },
  press: { argIndex: 1, keys: ["tabId"] },
  type: { argIndex: 1, keys: ["tabId"] },
  scroll: { argIndex: 0, keys: ["deltaY", "deltaX", "ref", "tabId"], hints: { y: "deltaY", x: "deltaX" } },
  eval: { argIndex: 1, keys: ["tabId"] },
  wait: { argIndex: 0, keys: ["timeMs", "text", "urlContains", "selector", "timeoutMs", "tabId"], hints: { ms: "timeMs", timeout: "timeoutMs", url: "urlContains" } },
  screenshot: { argIndex: 0, keys: ["outPath", "fullPage", "tabId"], hints: { full: "fullPage", path: "outPath" } },
  tabs: { argIndex: 0, keys: ["all"] },
  console: { argIndex: 0, keys: ["onlyErrors", "limit", "clear", "tabId"], hints: { errorsOnly: "onlyErrors", errors: "onlyErrors" } },
  viewport: { argIndex: 2, keys: ["deviceScaleFactor", "mobile", "tabId"], hints: { dpr: "deviceScaleFactor" } },
};

// Compile-time guard: SCRIPT_API_METHODS and ScriptDeskApi must list the same names.
type _MissingFromList = Exclude<keyof ScriptDeskApi, ScriptApiMethod>;
type _MissingFromApi = Exclude<ScriptApiMethod, keyof ScriptDeskApi>;
export const _scriptApiInSync: [_MissingFromList, _MissingFromApi] extends [never, never] ? true : never = true;

// Messages between the daemon (parent) and the script worker.
export type WorkerToParent =
  | { type: "call"; id: number; method: string; args: unknown[] }
  | { type: "log"; line: string }
  | { type: "done"; result: unknown }
  | { type: "error"; message: string };

export type ParentToWorker =
  | { type: "reply"; id: number; ok: true; result: unknown }
  | { type: "reply"; id: number; ok: false; error: { code: string; message: string } };
