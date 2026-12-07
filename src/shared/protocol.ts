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
