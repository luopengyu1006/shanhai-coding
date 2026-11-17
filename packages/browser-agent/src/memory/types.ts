export type ActionKind = 'click' | 'type' | 'select' | 'scroll' | 'wait' | 'press';

export interface OperationTarget {
  role: string;
  name: string;
  fallbackSelectors: string[];
}

export interface OperationTemplate {
  opId: string;
  action: ActionKind;
  target: OperationTarget;
  preconditions: string[];
  /** 凭证占位符，如 {{EMAIL}}；不得存放明文。 */
  secretRef?: string;
  /** Crawling 不自动执行不可逆操作。 */
  destructive?: boolean;
  /** 会改变会话/后端状态但可恢复（登录/提交/保存）；探索可执行，回放时供上层提示。 */
  sensitive?: boolean;
}

export interface AppState {
  id: string;
  urlPattern: string;
  semanticFingerprint: string;
  /** 指纹材料（排序后的 role|name|flags），用于相似度匹配与调试。 */
  signature?: string[];
  title?: string;
  operations: OperationTemplate[];
  destructiveOps: string[];
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface Transition {
  from: string;
  opId: string;
  to: string;
  observedCount: number;
  lastObservedAt: string;
}

export interface StateMachineMemory {
  schemaVersion: 1;
  origin: string;
  version: number;
  updatedAt: string;
  partial: boolean;
  states: Record<string, AppState>;
  transitions: Transition[];
}

export interface MemoryLoadResult {
  memory: StateMachineMemory | null;
  warnings: string[];
  recoveredFrom: string | null;
  path: string;
}

export interface MemorySaveResult {
  version: number;
  path: string;
  backupPath: string | null;
}

export interface StateMatchInput {
  urlPattern: string;
  fingerprint: string;
  signature: string[];
  threshold?: number;
}

export interface PathEdge {
  from: string;
  opId: string;
  to: string;
}

export function emptyMemory(origin: string): StateMachineMemory {
  return {
    schemaVersion: 1,
    origin,
    version: 0,
    updatedAt: new Date(0).toISOString(),
    partial: false,
    states: {},
    transitions: [],
  };
}
