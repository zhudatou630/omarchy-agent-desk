import type { ClipboardResult } from "../shared/protocol.ts";
import { DeskError } from "../shared/errors.ts";
import { errorMessage } from "../shared/util.ts";
import { defaultDesktopExec, type DesktopExec } from "./exec.ts";

export const MAX_CLIPBOARD_BYTES = 1024 * 1024;
const SENSITIVE_MIME = "x-kde-passwordManagerHint";

function isEmptyClipboardError(msg: string): boolean {
  return /nothing is copied|no selection|clipboard is empty/i.test(msg);
}

function hasTextMime(types: string[]): boolean {
  return types.some(
    (t) =>
      t.startsWith("text/") ||
      t === "UTF8_STRING" ||
      t === "STRING" ||
      t === "TEXT",
  );
}

export async function getClipboard(
  opts: { primary?: boolean } = {},
  exec: DesktopExec = defaultDesktopExec,
): Promise<ClipboardResult> {
  const selectionArgs = opts.primary ? ["--primary"] : [];
  let types: string[];
  try {
    const listRes = await exec.runFile("wl-paste", [...selectionArgs, "--list-types"], {
      timeoutMs: 2000,
    });
    types = listRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch (err) {
    const msg = errorMessage(err);
    if (isEmptyClipboardError(msg)) {
      return {
        outcome: "delivered",
        action: "get",
        text: "",
        empty: true,
        ...(opts.primary ? { primary: true } : {}),
      };
    }
    throw new DeskError("CLIPBOARD_ERROR", `wl-paste failed: ${msg}`);
  }

  if (types.length === 0) {
    return {
      outcome: "delivered",
      action: "get",
      text: "",
      empty: true,
      ...(opts.primary ? { primary: true } : {}),
    };
  }

  if (types.includes(SENSITIVE_MIME)) {
    throw new DeskError(
      "CLIPBOARD_SENSITIVE",
      "Refusing to read clipboard content marked sensitive by a password manager",
    );
  }

  if (!hasTextMime(types)) {
    return {
      outcome: "delivered",
      action: "get",
      text: "",
      empty: false,
      ...(opts.primary ? { primary: true } : {}),
    };
  }

  try {
    const res = await exec.runFile("wl-paste", [...selectionArgs, "--no-newline"], {
      timeoutMs: 2000,
      maxBuffer: MAX_CLIPBOARD_BYTES + 4096,
    });
    // Re-check MIME types right after reading so a sensitive password-manager copy landing
    // between the pre-check and the read is still caught and discarded before returning.
    const postTypesRes = await exec
      .runFile("wl-paste", [...selectionArgs, "--list-types"], { timeoutMs: 2000 })
      .catch(() => ({ stdout: "" }));
    const postTypes = postTypesRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (postTypes.includes(SENSITIVE_MIME)) {
      throw new DeskError(
        "CLIPBOARD_SENSITIVE",
        "Refusing to read clipboard content marked sensitive by a password manager",
      );
    }
    return {
      outcome: "delivered",
      action: "get",
      text: res.stdout,
      empty: false,
      ...(opts.primary ? { primary: true } : {}),
    };
  } catch (err) {
    if (err instanceof DeskError) throw err;
    const msg = errorMessage(err);
    if (isEmptyClipboardError(msg)) {
      return {
        outcome: "delivered",
        action: "get",
        text: "",
        empty: true,
        ...(opts.primary ? { primary: true } : {}),
      };
    }
    throw new DeskError("CLIPBOARD_ERROR", `wl-paste failed: ${msg}`);
  }
}

export async function setClipboard(
  text: string,
  opts: { sensitive?: boolean; primary?: boolean } = {},
  exec: DesktopExec = defaultDesktopExec,
): Promise<ClipboardResult> {
  if (Buffer.byteLength(text, "utf8") > MAX_CLIPBOARD_BYTES) {
    throw new DeskError(
      "INVALID_PARAMS",
      `Clipboard text exceeds maximum size of ${MAX_CLIPBOARD_BYTES} bytes`,
    );
  }
  const args: string[] = [];
  if (opts.primary) args.push("--primary");
  if (opts.sensitive) args.push("--sensitive");

  try {
    // Feed via stdin with ignored stdout/stderr so arguments never leak in `ps` and
    // wl-copy's forked background server does not hold Node pipes open.
    await exec.spawnStdin("wl-copy", args, text, { timeoutMs: 2500, ignoreStdio: true });
  } catch (err) {
    throw new DeskError("CLIPBOARD_ERROR", `wl-copy failed: ${errorMessage(err)}`);
  }

  return {
    outcome: "delivered",
    action: "set",
    ...(opts.sensitive ? { sensitive: true } : {}),
    ...(opts.primary ? { primary: true } : {}),
  };
}

export async function clearClipboard(
  opts: { primary?: boolean } = {},
  exec: DesktopExec = defaultDesktopExec,
): Promise<ClipboardResult> {
  const args = ["--clear", ...(opts.primary ? ["--primary"] : [])];
  try {
    await exec.runFile("wl-copy", args, { timeoutMs: 2000 });
  } catch (err) {
    throw new DeskError("CLIPBOARD_ERROR", `wl-copy --clear failed: ${errorMessage(err)}`);
  }
  return {
    outcome: "delivered",
    action: "clear",
    empty: true,
    ...(opts.primary ? { primary: true } : {}),
  };
}
