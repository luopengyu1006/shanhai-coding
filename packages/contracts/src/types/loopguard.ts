import type { AgentStage } from './tool.ts';

export type LoopGuardKind =
  | 'repeat_tool_call'
  | 'repeat_failed_edit'
  | 'no_progress'
  | 'oscillation'
  | 'vision_no_change'
  | 'tool_call_thrashing'
  | 'budget_burn'
  | 'turn_limit_soft';

export type LoopGuardAction =
  | 'warn'
  | 'nudge'
  | 'strategy_switch'
  | 'rollback'
  | 'ask_user'
  | 'abort';

// 工具层细信号（M2-08 LoopGuard 6 种模式所需；kernel StageDetector 启发式规则 1-6 也消费此对象）
export interface ToolSignals {
  hasReadTool?: boolean;
  hasWriteTool?: boolean;
  hasEditTool?: boolean;
  hasSearchReplace?: boolean;
  hasTestRun?: boolean;
  hasFileWrite?: boolean;
  hasAssistantText?: boolean;
  toolCallCount?: number;
  // index signature 允许任意额外信号（向后兼容新规则）
  [key: string]: boolean | number | string | undefined;
}

export type SessionStage = AgentStage;

export interface StageDetectionConfig {
  mode: 'heuristic' | 'classifier' | 'hybrid';
  classifierEnabled: boolean;
  stickyTurns: number;
}

export interface StageSwitchEvent {
  from: SessionStage;
  to: SessionStage;
  switchCount: number;
  at: string;
}

// LoopGuard 观察信号层：携带触发检测所需的原始信号
//   kind 表示「这条信号来自哪一层」，不是检测结果分类（那是 LoopGuardKind）
//   这些字段按需出现；存在即说明该信号被采集到。
export type LoopGuardObservationKind = 'tool_call' | 'file_write' | 'assistant_text';

export interface LoopGuardObservation {
  kind: LoopGuardObservationKind;
  occurrences: number;
  windowSize: number;
  evidence: Record<string, unknown>;
  // 工具调用层（repeat_tool_call / repeat_failed_edit / tool_call_thrashing 用）
  name?: string;
  argsHash?: string;
  resultHash?: string;
  isError?: boolean;
  turn?: number;
  // 文件层（oscillation 等用）
  path?: string;
  contentHash?: string;
  // 文本层（oscillation/assistant_text 用）
  textHash?: string;
  promptTokens?: number;
  completionTokens?: number;
}

export interface LoopGuardVerdict {
  triggered: boolean;
  action: LoopGuardAction | null;
  observation: LoopGuardObservation | null;
  reason?: string;
  // 调试/可视化用的原始证据文本（如 `tool=write_file count=3`）
  evidence?: string;
  // 注入提示文本（nudge 文案）
  nudgeMessage?: string;
  // 兼容旧调用方：部分位置返回的是 { type: ... } 形式
  type?: LoopGuardKind;
}

export interface StageEvidence {
  source: 'tool_call' | 'message' | 'metric';
  weight: number;
  observed: string;
  suggestsStage: SessionStage;
  // 工具调用层的细信号（来自 codeintel 或 toolcall 序列）
  toolSignals?: ToolSignals;
  intentTags?: string[];
  turnIndex?: number;
  // 复合态偏好（implement ↔ verify sticky）
  compoundPreference?: AgentStage[] | null;
  // 已切换次数（粘滞用）
  switchCount?: number;
  // 测试相关（用于切换到 verify）
  lastTestStatus?: 'passed' | 'failed' | 'none';
  // 任务完成信号
  taskComplete?: boolean;
}

export interface StageVote {
  stage: SessionStage;
  // 复合（compound）：当前 sticky stage 列表
  compound?: AgentStage[] | null;
  // 实际生效的 stage（粘滞锁定时与 stage 不同）
  effective?: SessionStage;
  // 切换计数（粘滞用）
  switchCount?: number;
  // classifier 是否启用
  classifierEnabled?: boolean;
  // 兼容旧字段：加权聚合时的总权重（早期 StageDetector 曾用）
  totalWeight?: number;
  evidences?: StageEvidence[];
}
