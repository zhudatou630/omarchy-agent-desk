import vm from "node:vm";
import type { BrowserMode } from "../shared/protocol.ts";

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

export async function runDeskScript(
  code: string,
  api: ScriptDeskApi,
  meta: { space: string; mode: BrowserMode; timeoutMs?: number },
): Promise<{ result: unknown; logs: string[] }> {
  const logs: string[] = [];
  const timeoutMs = Math.min(meta.timeoutMs ?? 60_000, 120_000);

  const sandbox = {
    desk: api,
    page: api,
    space: meta.space,
    mode: meta.mode,
    sleep: (ms: number) => new Promise((r) => setTimeout(r, Math.min(ms, 30_000))),
    console: {
      log: (...args: unknown[]) => logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")),
      warn: (...args: unknown[]) => logs.push("[warn] " + args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")),
      error: (...args: unknown[]) => logs.push("[error] " + args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")),
    },
    JSON,
    URL,
    URLSearchParams,
    Math,
    Date,
    RegExp,
    Array,
    Object,
    Map,
    Set,
    Promise,
  };

  const wrapped = `(async () => {\n${code}\n})()`;
  const context = vm.createContext(sandbox);
  const script = new vm.Script(wrapped, { filename: "desk-run.js" });

  const execution = Promise.resolve(script.runInContext(context, { timeout: 10_000 }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      execution,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`desk run timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
    return { result, logs };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
