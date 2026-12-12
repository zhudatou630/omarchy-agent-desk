import type { CdpClient } from "./cdp.ts";
import type { SnapshotNode } from "../shared/protocol.ts";

export interface RawAxValue {
  type?: string;
  value?: unknown;
}

export interface RawAxProperty {
  name: string;
  value?: RawAxValue;
}

export interface RawAxNode {
  nodeId: string;
  ignored?: boolean;
  role?: RawAxValue;
  name?: RawAxValue;
  value?: RawAxValue;
  description?: RawAxValue;
  properties?: RawAxProperty[];
  childIds?: string[];
  backendDOMNodeId?: number;
}

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "slider",
  "spinbutton",
  "treeitem",
  "listbox",
  "summary",
]);

const STRUCTURAL_KEEP_ROLES = new Set([
  "heading",
  "main",
  "navigation",
  "dialog",
  "alertdialog",
  "alert",
  "status",
  "form",
  "region",
  "table",
  "row",
  "cell",
  "columnheader",
  "listitem",
  "img",
]);

const SKIP_WRAPPER_ROLES = new Set([
  "none",
  "presentation",
  "generic",
  "InlineTextBox",
  "LineBreak",
  "RootWebArea",
  "WebArea",
  "LayoutTable",
  "LayoutTableRow",
  "LayoutTableCell",
]);

function axStr(v?: RawAxValue): string {
  if (!v || v.value === undefined || v.value === null) return "";
  return String(v.value).replace(/\s+/g, " ").trim();
}

function isPasswordField(role: string, name: string, roledescription: unknown): boolean {
  if (role !== "textbox") return false;
  if (roledescription === "password") return true;
  if (/password|密码|passcode|secret|token/i.test(name)) return true;
  return false;
}

export interface PrunedSnapshot {
  nodes: SnapshotNode[];
  refToBackendNodeId: Map<string, number>;
  text: string;
}

export interface SnapshotOptions {
  interactiveOnly?: boolean;
  maxNodes?: number;
  allocateRef?: (backendNodeId: number) => string;
}

export function buildSnapshotFromAxTree(
  rawNodes: RawAxNode[],
  opts: SnapshotOptions = {},
): PrunedSnapshot {
  const interactiveOnly = opts.interactiveOnly ?? false;
  const maxNodes = opts.maxNodes ?? 260;

  const byId = new Map<string, RawAxNode>();
  const childSet = new Set<string>();
  for (const n of rawNodes) {
    byId.set(n.nodeId, n);
    if (n.childIds) {
      for (const cid of n.childIds) childSet.add(cid);
    }
  }

  const roots = rawNodes.filter((n) => !childSet.has(n.nodeId));
  const startNodes = roots.length > 0 ? roots : rawNodes.slice(0, 1);

  const nodes: SnapshotNode[] = [];
  const refToBackendNodeId = new Map<string, number>();
  const lines: string[] = [];
  let refCounter = 1;
  const visited = new Set<string>();

  const walk = (nodeId: string, depth: number, ancestorInteractiveName?: string): void => {
    if (nodes.length >= maxNodes || visited.has(nodeId)) return;
    visited.add(nodeId);

    const node = byId.get(nodeId);
    if (!node) return;

    const role = axStr(node.role);
    const name = axStr(node.name);
    const valueRaw = axStr(node.value);
    const description = axStr(node.description);

    let focusable = false;
    let editable = false;
    let disabled = false;
    let expanded: boolean | undefined;
    let selected: boolean | undefined;
    let focused = false;
    let checkedRaw: unknown;
    let level: number | undefined;
    let roledescription: unknown;

    if (node.properties) {
      for (const prop of node.properties) {
        const val = prop.value?.value;
        switch (prop.name) {
          case "focusable":
            focusable = val === true;
            break;
          case "editable":
            editable = Boolean(val);
            break;
          case "disabled":
            disabled = val === true;
            break;
          case "expanded":
            if (typeof val === "boolean") expanded = val;
            break;
          case "selected":
            if (typeof val === "boolean") selected = val;
            break;
          case "focused":
            focused = val === true;
            break;
          case "checked":
            checkedRaw = val;
            break;
          case "level":
            if (typeof val === "number") level = val;
            break;
          case "roledescription":
            roledescription = val;
            break;
        }
      }
    }

    const checked = checkedRaw === "true" || checkedRaw === true
      ? true
      : checkedRaw === "mixed"
        ? "mixed"
        : checkedRaw === "false" || checkedRaw === false
          ? false
          : undefined;

    const isInteractive =
      !node.ignored &&
      role !== "StaticText" &&
      !SKIP_WRAPPER_ROLES.has(role) &&
      typeof node.backendDOMNodeId === "number" &&
      (INTERACTIVE_ROLES.has(role) || editable || focusable);

    // Skip duplicate StaticText that just repeats its interactive parent's label
    if (role === "StaticText" && ancestorInteractiveName && name === ancestorInteractiveName) {
      return;
    }

    const shouldEmit =
      !node.ignored &&
      (isInteractive ||
        (!interactiveOnly &&
          ((role === "StaticText" && name.length > 0) ||
            (STRUCTURAL_KEEP_ROLES.has(role) && (name.length > 0 || role === "dialog" || role === "alert")))));

    let nextDepth = depth;
    if (shouldEmit) {
      const ref =
        isInteractive && typeof node.backendDOMNodeId === "number"
          ? opts.allocateRef
            ? opts.allocateRef(node.backendDOMNodeId)
            : `@e${refCounter++}`
          : "";
      const safeValue = valueRaw
        ? isPasswordField(role, name, roledescription)
          ? "***"
          : valueRaw.slice(0, 120)
        : undefined;

      if (isInteractive && typeof node.backendDOMNodeId === "number") {
        refToBackendNodeId.set(ref, node.backendDOMNodeId);
        nodes.push({
          ref,
          role,
          name: name.slice(0, 160),
          value: safeValue,
          checked,
          disabled: disabled || undefined,
          expanded,
          selected,
          focused: focused || undefined,
          level,
          description: description ? description.slice(0, 120) : undefined,
          backendDOMNodeId: node.backendDOMNodeId,
          depth,
        });
      }

      const indent = "  ".repeat(Math.min(depth, 8));
      const parts: string[] = [];
      if (ref) parts.push(`[${ref}]`);
      parts.push(role === "heading" && level ? `h${level}` : role);
      if (name) parts.push(JSON.stringify(name.slice(0, 160)));
      if (safeValue !== undefined && safeValue !== name) parts.push(`val=${JSON.stringify(safeValue)}`);
      if (checked !== undefined) parts.push(checked === true ? "(checked)" : checked === "mixed" ? "(mixed)" : "(unchecked)");
      if (expanded !== undefined) parts.push(expanded ? "(expanded)" : "(collapsed)");
      if (selected) parts.push("(selected)");
      if (focused) parts.push("(focused)");
      if (disabled) parts.push("(disabled)");
      if (description && description !== name) parts.push(`desc=${JSON.stringify(description.slice(0, 80))}`);

      lines.push(`${indent}${parts.join(" ")}`);
      nextDepth = depth + 1;
    }

    const nextAncestorName = isInteractive ? name : ancestorInteractiveName;
    if (node.childIds) {
      for (const cid of node.childIds) {
        if (nodes.length >= maxNodes) break;
        walk(cid, nextDepth, nextAncestorName);
      }
    }
  };

  for (const root of startNodes) {
    walk(root.nodeId, 0);
  }

  return {
    nodes,
    refToBackendNodeId,
    text: lines.join("\n"),
  };
}

export async function captureAxSnapshot(
  cdp: CdpClient,
  sessionId: string,
  opts: SnapshotOptions = {},
): Promise<PrunedSnapshot> {
  const res = await cdp.send<{ nodes?: RawAxNode[] }>(
    "Accessibility.getFullAXTree",
    {},
    sessionId,
    15_000,
  );
  return buildSnapshotFromAxTree(res.nodes || [], opts);
}

export async function readPageText(
  cdp: CdpClient,
  sessionId: string,
  maxChars = 16_000,
): Promise<{ url: string; title: string; text: string; truncated: boolean }> {
  const res = await cdp.send<{ result?: { value?: { url: string; title: string; text: string } } }>(
    "Runtime.evaluate",
    {
      expression: `(() => {
        const root = document.querySelector('main, article, [role="main"]') || document.body;
        const mainText = (root ? root.innerText : '') || '';
        // Active ARIA dialogs/modals/alerts often render as portals outside <main>.
        const overlaySel = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open], [role="alert"], [role="status"]';
        const candidates = Array.from(document.querySelectorAll(overlaySel)).filter((el) => {
          if (root && root !== document.body && root.contains(el)) return false;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        const topOverlays = candidates.filter((el) => !candidates.some((other) => other !== el && other.contains(el)));
        const overlayParts = topOverlays.map((el) => (el.innerText || '').trim()).filter(Boolean);
        const text = overlayParts.length > 0
          ? '[Dialog / Overlay]\\n' + overlayParts.join('\\n---\\n') + '\\n\\n' + mainText
          : mainText;
        return { url: location.href, title: document.title || '', text };
      })()`,
      returnByValue: true,
    },
    sessionId,
    10_000,
  );

  const val = res.result?.value || { url: "", title: "", text: "" };
  const cleaned = val.text.replace(/\n{3,}/g, "\n\n").trim();
  const truncated = cleaned.length > maxChars;
  return {
    url: val.url,
    title: val.title,
    text: truncated ? `${cleaned.slice(0, maxChars)}\n... [truncated ${cleaned.length - maxChars} chars]` : cleaned,
    truncated,
  };
}
