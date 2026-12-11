export type BrowserMode = "workspace" | "ephemeral";

export type ActionOutcome = "delivered" | "refused" | "unknown";

export interface DeskErrorPayload {
  code: string;
  message: string;
  detail?: unknown;
}

export interface RpcRequest {
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface RpcResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: DeskErrorPayload;
}

export interface TabInfo {
  tabId: string;
  targetId: string;
  mode: BrowserMode;
  space: string;
  url: string;
  title: string;
  activeInSpace: boolean;
}

export interface SnapshotNode {
  ref: string;
  role: string;
  name: string;
  value?: string;
  checked?: boolean | "mixed";
  disabled?: boolean;
  expanded?: boolean;
  selected?: boolean;
  focused?: boolean;
  level?: number;
  description?: string;
  backendDOMNodeId: number;
  depth: number;
}

export interface SnapshotResult {
  tabId: string;
  space: string;
  mode: BrowserMode;
  url: string;
  title: string;
  snapshotId: number;
  nodeCount: number;
  text: string;
  refs: Array<{
    ref: string;
    role: string;
    name: string;
    value?: string;
    checked?: boolean | "mixed";
    disabled?: boolean;
    expanded?: boolean;
    selected?: boolean;
    focused?: boolean;
    description?: string;
  }>;
}

export interface ActionResult {
  outcome: ActionOutcome;
  tabId: string;
  url: string;
  title: string;
  code?: string;
  detail?: string;
  data?: unknown;
}

export interface TelemetryEntry {
  kind: "console" | "exception" | "network";
  level: string;
  text: string;
  url?: string;
  status?: number;
  ts: number;
}

export type WindowOrigin = "launched" | "claimed" | "unowned" | "browser";

export interface WindowInfo {
  winId: string;
  stableId: string;
  address: string;
  pid: number;
  space: string;
  origin: WindowOrigin;
  unit?: string;
  class: string;
  initialClass: string;
  title: string;
  workspace: string;
  floating: boolean;
  fullscreen: number;
  xwayland: boolean;
  visible: boolean;
  focused: boolean;
  at: [number, number];
  size: [number, number];
  tags: string[];
  activeInSpace: boolean;
}

export interface DesktopShotResult {
  outcome: ActionOutcome;
  path: string;
  target: "window" | "output" | "region";
  winId?: string;
  title?: string;
  base64?: string;
}

export interface ClipboardResult {
  outcome: ActionOutcome;
  action: "get" | "set" | "clear";
  text?: string;
  empty?: boolean;
  sensitive?: boolean;
  primary?: boolean;
}

export interface DesktopBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopSnapshotRef {
  ref: string;
  role: string;
  name: string;
  value?: string;
  enabled: boolean;
  disabled?: boolean;
  checked?: boolean | "mixed";
  focused?: boolean;
  expanded?: boolean;
  selected?: boolean;
  editable?: boolean;
  actions?: string[];
  bounds?: DesktopBounds;
  description?: string;
}

export interface DesktopSnapshotResult {
  winId: string;
  space: string;
  class: string;
  title: string;
  pid: number;
  toolkit?: string;
  snapshotId: number;
  nodeCount: number;
  truncated: boolean;
  text: string;
  refs: DesktopSnapshotRef[];
}

export interface DesktopReadResult {
  winId: string;
  space: string;
  class: string;
  title: string;
  text: string;
  truncated: boolean;
}

export interface DesktopClickResult {
  outcome: ActionOutcome;
  winId: string;
  title: string;
  ref: string;
  via?: "action" | "selection";
  action?: string;
  code?: string;
  detail?: string;
}

export interface DesktopFillResult {
  outcome: ActionOutcome;
  winId: string;
  title: string;
  ref: string;
  via?: "editable_text" | "value";
  submitted?: boolean;
  actualValue?: string;
  code?: string;
  detail?: string;
}
