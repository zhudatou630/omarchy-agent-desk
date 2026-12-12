import type { ActionOutcome, WindowInfo } from "../shared/protocol.ts";
import { DeskError } from "../shared/errors.ts";
import { errorMessage, sleep, throwIfAborted } from "../shared/util.ts";
import { defaultDesktopExec, luaQuote, type DesktopExec } from "./exec.ts";
import { toggleSpecialWorkspace } from "./workspace.ts";

export const MAX_TYPE_CHARS = 4096;
const TYPE_CHUNK_SIZE = 16;
const KEY_TAP_HOLD_MS = 35;

interface KeyStroke {
  mods: string;
  key: string;
}

const MOD_ALIASES: Readonly<Record<string, string>> = {
  ctrl: "CTRL",
  control: "CTRL",
  shift: "SHIFT",
  alt: "ALT",
  option: "ALT",
  mod1: "ALT",
  super: "SUPER",
  meta: "SUPER",
  win: "SUPER",
  cmd: "SUPER",
  command: "SUPER",
  mod4: "SUPER",
};

const KEY_ALIASES: Readonly<Record<string, string>> = {
  enter: "Return",
  return: "Return",
  esc: "Escape",
  escape: "Escape",
  tab: "Tab",
  space: "space",
  " ": "space",
  backspace: "BackSpace",
  delete: "Delete",
  del: "Delete",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "Prior",
  prior: "Prior",
  pagedown: "Next",
  next: "Next",
  arrowup: "Up",
  up: "Up",
  arrowdown: "Down",
  down: "Down",
  arrowleft: "Left",
  left: "Left",
  arrowright: "Right",
  right: "Right",
  capslock: "Caps_Lock",
  print: "Print",
};

const ASCII_PUNCTUATION: Readonly<Record<string, { shift: boolean; key: string }>> = {
  " ": { shift: false, key: "space" },
  "\n": { shift: false, key: "Return" },
  "\t": { shift: false, key: "Tab" },
  "`": { shift: false, key: "grave" },
  "~": { shift: true, key: "grave" },
  "!": { shift: true, key: "1" },
  "@": { shift: true, key: "2" },
  "#": { shift: true, key: "3" },
  $: { shift: true, key: "4" },
  "%": { shift: true, key: "5" },
  "^": { shift: true, key: "6" },
  "&": { shift: true, key: "7" },
  "*": { shift: true, key: "8" },
  "(": { shift: true, key: "9" },
  ")": { shift: true, key: "0" },
  "-": { shift: false, key: "minus" },
  _: { shift: true, key: "minus" },
  "=": { shift: false, key: "equal" },
  "+": { shift: true, key: "equal" },
  "[": { shift: false, key: "bracketleft" },
  "{": { shift: true, key: "bracketleft" },
  "]": { shift: false, key: "bracketright" },
  "}": { shift: true, key: "bracketright" },
  "\\": { shift: false, key: "backslash" },
  "|": { shift: true, key: "backslash" },
  ";": { shift: false, key: "semicolon" },
  ":": { shift: true, key: "semicolon" },
  "'": { shift: false, key: "apostrophe" },
  '"': { shift: true, key: "apostrophe" },
  ",": { shift: false, key: "comma" },
  "<": { shift: true, key: "comma" },
  ".": { shift: false, key: "period" },
  ">": { shift: true, key: "period" },
  "/": { shift: false, key: "slash" },
  "?": { shift: true, key: "slash" },
};

function splitChordTokens(raw: string): string[] {
  if (!raw) return [];
  if (raw === " ") return ["space"];
  // Preserve trailing "+ " as modifier + space before trimming outer whitespace.
  if (/\+ $/.test(raw) && !/\+\+$/.test(raw.trimEnd())) {
    const head = raw.slice(0, raw.lastIndexOf("+"));
    const parts = head.split("+").map((s) => s.trim());
    if (parts.some((p) => !p)) {
      throw new DeskError("INVALID_PARAMS", `Malformed key chord '${raw}'`);
    }
    return [...parts, "space"];
  }
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed === "+") return ["+"];
  if (trimmed.endsWith("++")) {
    const prefix = trimmed.slice(0, -2).split("+").map((s) => s.trim());
    if (prefix.some((p) => !p)) {
      throw new DeskError("INVALID_PARAMS", `Malformed key chord '${raw}'`);
    }
    return [...prefix, "+"];
  }
  const parts = trimmed.split("+").map((s) => s.trim());
  if (parts.some((p) => !p)) {
    throw new DeskError("INVALID_PARAMS", `Malformed key chord '${raw}'`);
  }
  return parts;
}

export function normalizeHyprKey(raw: string): KeyStroke {
  const tokens = splitChordTokens(raw);
  if (tokens.length === 0) {
    throw new DeskError("INVALID_PARAMS", "Missing key name");
  }

  const modSet = new Set<string>();
  for (let i = 0; i < tokens.length - 1; i++) {
    const mod = MOD_ALIASES[tokens[i].toLowerCase()];
    if (!mod) {
      throw new DeskError("INVALID_PARAMS", `Unknown modifier '${tokens[i]}' in key '${raw}'`);
    }
    modSet.add(mod);
  }

  const keyToken = tokens[tokens.length - 1];
  const lower = keyToken.toLowerCase();
  if (MOD_ALIASES[lower]) {
    throw new DeskError(
      "INVALID_PARAMS",
      `Incomplete key chord '${raw}': modifier '${keyToken}' requires a target key (or explicit XKB keysym like Control_L)`,
    );
  }

  let key: string;
  if (KEY_ALIASES[lower]) {
    key = KEY_ALIASES[lower];
  } else if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(keyToken)) {
    key = keyToken.toUpperCase();
  } else if (/^[a-zA-Z]$/.test(keyToken)) {
    if (modSet.size === 0 && keyToken >= "A" && keyToken <= "Z") {
      modSet.add("SHIFT");
    }
    key = lower;
  } else if (/^[0-9]$/.test(keyToken)) {
    key = keyToken;
  } else if (ASCII_PUNCTUATION[keyToken]) {
    const punct = ASCII_PUNCTUATION[keyToken];
    if (punct.shift) modSet.add("SHIFT");
    key = punct.key;
  } else if (/^[A-Za-z0-9_]+$/.test(keyToken)) {
    // Pass valid XKB keysym names (e.g. KP_Enter, XF86AudioMute) straight through.
    key = keyToken;
  } else {
    throw new DeskError("INVALID_PARAMS", `Unsupported key '${keyToken}'`);
  }

  const orderedMods = ["CTRL", "ALT", "SHIFT", "SUPER"].filter((m) => modSet.has(m));
  return { mods: orderedMods.join(" "), key };
}

export function normalizeInputNewlines(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export function isPrintableUsAscii(text: string): boolean {
  const norm = normalizeInputNewlines(text);
  for (let i = 0; i < norm.length; i++) {
    const c = norm.charCodeAt(i);
    if (c === 0x0a || c === 0x09) continue;
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}

function asciiCharToStroke(ch: string): KeyStroke {
  if (ch >= "a" && ch <= "z") return { mods: "", key: ch };
  if (ch >= "A" && ch <= "Z") return { mods: "SHIFT", key: ch.toLowerCase() };
  if (ch >= "0" && ch <= "9") return { mods: "", key: ch };
  const punct = ASCII_PUNCTUATION[ch];
  if (!punct) {
    throw new DeskError("INVALID_PARAMS", `Unsupported ASCII character 0x${ch.charCodeAt(0).toString(16)}`);
  }
  return { mods: punct.shift ? "SHIFT" : "", key: punct.key };
}

/**
 * Single compositor-atomic Lua snippet that schedules both key-down and key-up timers inside
 * Hyprland, preventing stuck repeating keys even if deskd times out or crashes mid-call.
 */
function buildLuaKeyBatch(address: string, strokes: KeyStroke[], stepMs: number, holdMs: number): string {
  const target = luaQuote(`address:${address}`);
  const lines: string[] = [`local w = ${target}`];
  for (let i = 0; i < strokes.length; i++) {
    const s = strokes[i];
    const modsLit = luaQuote(s.mods);
    const keyLit = luaQuote(s.key);
    const downCall = `hl.dispatch(hl.dsp.send_key_state({ mods = ${modsLit}, key = ${keyLit}, state = "down", window = w }))`;
    const upCall = `hl.dispatch(hl.dsp.send_key_state({ mods = ${modsLit}, key = ${keyLit}, state = "up", window = w }))`;
    const downAt = i * stepMs;
    const upAt = downAt + holdMs;
    if (downAt === 0) {
      lines.push(downCall);
    } else {
      lines.push(`hl.timer(function() ${downCall} end, { timeout = ${downAt}, type = "oneshot" })`);
    }
    lines.push(`hl.timer(function() ${upCall} end, { timeout = ${upAt}, type = "oneshot" })`);
  }
  return lines.join("; ");
}

async function assertUsCompatibleKeymap(exec: DesktopExec): Promise<void> {
  try {
    const res = await exec.runFile("hyprctl", ["devices", "-j"], { timeoutMs: 2000 });
    const parsed = JSON.parse(res.stdout || "{}") as {
      keyboards?: Array<{ main?: boolean; active_keymap?: string; name?: string }>;
    };
    const kbs = parsed.keyboards ?? [];
    const main = kbs.find((k) => k.main) ?? kbs[0];
    const keymap = main?.active_keymap?.trim();
    if (keymap && !/^(english\s*\(us.*\)|us\b|ansi)/i.test(keymap)) {
      throw new DeskError(
        "KEYMAP_UNSUPPORTED",
        `Active keyboard layout '${keymap}' is not US-ASCII compatible for background send_key_state typing; pass focus=true / --focus to type via wtype`,
      );
    }
  } catch (err) {
    if (err instanceof DeskError) throw err;
  }
}

export async function pressWindowKey(
  win: Pick<WindowInfo, "winId" | "address" | "title">,
  rawKey: string,
  exec: DesktopExec = defaultDesktopExec,
): Promise<{ outcome: ActionOutcome; winId: string; title: string; key: string }> {
  const stroke = normalizeHyprKey(rawKey);
  const lua = buildLuaKeyBatch(win.address, [stroke], KEY_TAP_HOLD_MS, KEY_TAP_HOLD_MS);
  const res = await exec.runFile("hyprctl", ["eval", lua], { timeoutMs: 3000 });
  if (res.stdout.trim() !== "ok") {
    throw new DeskError("HYPRCTL_ERROR", `hyprctl eval send_key_state failed: ${res.stdout.trim()}`);
  }
  await sleep(KEY_TAP_HOLD_MS + 10);
  return {
    outcome: "delivered",
    winId: win.winId,
    title: win.title,
    key: stroke.mods ? `${stroke.mods.replace(/ /g, "+")}+${stroke.key}` : stroke.key,
  };
}

interface ActiveSeatSnapshot {
  activeStableId: string;
  activeAddress: string;
  activeWorkspace: string;
  specialVisible: boolean;
}

async function snapshotSeat(exec: DesktopExec, hyprWorkspace: string): Promise<ActiveSeatSnapshot> {
  let activeRaw: string;
  let monitorsRaw: string;
  if (exec.batchHyprJson) {
    [activeRaw, monitorsRaw] = await exec.batchHyprJson(["j/activewindow", "j/monitors"], {
      timeoutMs: 2000,
    });
  } else {
    const [activeRes, monitorsRes] = await Promise.all([
      exec.runFile("hyprctl", ["activewindow", "-j"], { timeoutMs: 2000 }),
      exec.runFile("hyprctl", ["monitors", "-j"], { timeoutMs: 2000 }),
    ]);
    activeRaw = activeRes.stdout || "{}";
    monitorsRaw = monitorsRes.stdout || "[]";
  }
  const active = JSON.parse(activeRaw || "{}") as {
    address?: string;
    stableId?: string;
    workspace?: { name?: string };
  };
  const monitors = JSON.parse(monitorsRaw || "[]") as Array<{
    specialWorkspace?: { name?: string };
  }>;
  return {
    activeStableId: active.stableId || "",
    activeAddress: active.address || "",
    activeWorkspace: active.workspace?.name || "",
    specialVisible: monitors.some((m) => m.specialWorkspace?.name === hyprWorkspace),
  };
}

async function restoreSeatIfUnchanged(
  exec: DesktopExec,
  targetStableId: string,
  before: ActiveSeatSnapshot,
  hyprWorkspace: string,
): Promise<void> {
  try {
    const after = await snapshotSeat(exec, hyprWorkspace);
    // Still restore seat if focus remained on the target, shifted to a sibling window in special:agent,
    // cleared to empty when Return closed the dialog (even if close_special_on_empty hid the workspace),
    // or fell back to the user's prior window while an empty special:agent overlay remained open.
    const userSwitchedElsewhere =
      Boolean(after.activeStableId) &&
      after.activeStableId !== targetStableId &&
      after.activeStableId !== before.activeStableId &&
      after.activeWorkspace !== hyprWorkspace;
    if (userSwitchedElsewhere) return;

    if (!before.specialVisible && after.specialVisible) {
      await toggleSpecialWorkspace(hyprWorkspace, exec);
    }

    if (
      before.activeAddress &&
      before.activeStableId &&
      before.activeStableId !== targetStableId &&
      after.activeStableId !== before.activeStableId
    ) {
      const clientsRes = await exec.runFile("hyprctl", ["clients", "-j"], { timeoutMs: 2000 });
      const clients = JSON.parse(clientsRes.stdout || "[]") as Array<{
        stableId?: string;
        address?: string;
      }>;
      const prev = clients.find((c) => c.stableId === before.activeStableId);
      if (prev?.address) {
        await exec.runFile(
          "hyprctl",
          ["eval", `hl.dispatch(hl.dsp.focus({ window = ${luaQuote(`address:${prev.address}`)} }))`],
          { timeoutMs: 2000 },
        );
      }
    }
  } catch {}
}

export async function typeWindowText(
  win: WindowInfo,
  rawText: string,
  opts: {
    delayMs?: number;
    submit?: boolean;
    focus?: boolean;
    hyprWorkspace?: string;
    signal?: AbortSignal;
  } = {},
  exec: DesktopExec = defaultDesktopExec,
): Promise<{
  outcome: ActionOutcome;
  winId: string;
  title: string;
  method: "send_key_state" | "wtype";
  code?: string;
  detail?: string;
}> {
  const text = normalizeInputNewlines(rawText);
  if (text.length > MAX_TYPE_CHARS) {
    throw new DeskError(
      "INVALID_PARAMS",
      `'text' length (${text.length}) exceeds maximum ${MAX_TYPE_CHARS} characters per call`,
    );
  }
  throwIfAborted(opts.signal, "Desktop input cancelled before completion");

  const hyprWorkspace = opts.hyprWorkspace || "special:agent";

  // Fast zero-focus-theft path for printable US-ASCII when focus was not requested.
  if (!opts.focus && isPrintableUsAscii(text)) {
    await assertUsCompatibleKeymap(exec);
    const strokes = [...text].map(asciiCharToStroke);
    if (opts.submit) {
      strokes.push({ mods: "", key: "Return" });
    }
    if (strokes.length === 0) {
      return { outcome: "delivered", winId: win.winId, title: win.title, method: "send_key_state" };
    }

    const stepMs = Math.max(10, Math.min(opts.delayMs ?? 16, 200));
    const holdMs = Math.min(12, Math.max(6, Math.floor(stepMs * 0.6)));
    for (let offset = 0; offset < strokes.length; offset += TYPE_CHUNK_SIZE) {
      throwIfAborted(opts.signal);
      const chunk = strokes.slice(offset, offset + TYPE_CHUNK_SIZE);
      const lua = buildLuaKeyBatch(win.address, chunk, stepMs, holdMs);
      const res = await exec.runFile("hyprctl", ["eval", lua], { timeoutMs: 5000 });
      if (res.stdout.trim() !== "ok") {
        throw new DeskError("HYPRCTL_ERROR", `hyprctl eval send_key_state batch failed: ${res.stdout.trim()}`);
      }
      await sleep(chunk.length * stepMs + holdMs + 10);
    }

    return { outcome: "delivered", winId: win.winId, title: win.title, method: "send_key_state" };
  }

  // Non-ASCII / Unicode path (or explicit focus: true): Wayland virtual keyboard requires seat focus.
  const before = await snapshotSeat(exec, hyprWorkspace);
  if (!opts.focus) {
    if (before.activeStableId !== win.stableId) {
      return {
        outcome: "refused",
        winId: win.winId,
        title: win.title,
        method: "wtype",
        code: "UNICODE_REQUIRES_FOCUS",
        detail:
          "Non-ASCII / Unicode keyboard typing via 'wtype' requires window focus. Use desktop.fill('@uN', text) for zero-focus background Unicode/Chinese input via AT-SPI, or pass focus=true / --focus.",
      };
    }
  }

  const switchedFocus = Boolean(opts.focus && before.activeStableId !== win.stableId);
  try {
    if (switchedFocus) {
      await exec.runFile(
        "hyprctl",
        ["eval", `hl.dispatch(hl.dsp.focus({ window = ${luaQuote(`address:${win.address}`)} }))`],
        { timeoutMs: 2000 },
      );
      let landed = false;
      for (let i = 0; i < 6; i++) {
        await sleep(40);
        throwIfAborted(opts.signal);
        const cur = await snapshotSeat(exec, hyprWorkspace);
        if (cur.activeStableId === win.stableId) {
          landed = true;
          break;
        }
      }
      if (!landed) {
        return {
          outcome: "refused",
          winId: win.winId,
          title: win.title,
          method: "wtype",
          code: "FOCUS_FAILED",
          detail: `Window '${win.winId}' did not receive Wayland keyboard focus; aborted wtype to avoid typing into the wrong window`,
        };
      }
    }

    throwIfAborted(opts.signal);
    const preTextSeat = await snapshotSeat(exec, hyprWorkspace);
    if (preTextSeat.activeStableId !== win.stableId) {
      return {
        outcome: "refused",
        winId: win.winId,
        title: win.title,
        method: "wtype",
        code: "FOCUS_LOST",
        detail: `Target window '${win.winId}' lost focus before typing started`,
      };
    }

    if (text.length > 0) {
      await exec.runFile("wtype", ["--", text], { timeoutMs: 10_000 });
    }

    if (opts.submit) {
      throwIfAborted(opts.signal);
      const preSubmitSeat = await snapshotSeat(exec, hyprWorkspace);
      if (preSubmitSeat.activeStableId !== win.stableId) {
        return {
          outcome: "refused",
          winId: win.winId,
          title: win.title,
          method: "wtype",
          code: "FOCUS_LOST",
          detail: `Target window '${win.winId}' lost focus before Return could be sent`,
        };
      }
      await exec.runFile("wtype", ["-k", "Return"], { timeoutMs: 2000 });
    }
  } catch (err) {
    if (err instanceof DeskError) throw err;
    throw new DeskError("INPUT_ERROR", `wtype failed: ${errorMessage(err)}`);
  } finally {
    if (switchedFocus) {
      await restoreSeatIfUnchanged(exec, win.stableId, before, hyprWorkspace);
    }
  }

  return { outcome: "delivered", winId: win.winId, title: win.title, method: "wtype" };
}
