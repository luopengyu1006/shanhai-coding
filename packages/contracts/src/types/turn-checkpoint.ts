// TurnCheckpoint — 「一键回退到某次输入之前」的契约
//
// 设计要点（与 checkpoint.ts 的区别）：
//   * checkpoint.ts 是 §11.5 的通用快照（按 targets 捕获、供工具使用）
//   * 本文件是「会话轮次回退点」：一次用户输入 = 一个回退点，
//     同时记录文件树锚点（pre/post commit）与会话事件锚点（promptAnchorSeq/
//     truncateToSeq），支持文件 + 提示词一起回退。
//
// 状态机：
//   pending    → 本轮进行中（可能尚未捕获 / 已捕获 pre 但未 finalize）
//   ready      → 快照完整（文件 + 提示词均可回退）
//   partial    → 文件快照不完整（post 树缺失），仅提示词可回退
//   failed     → 捕获失败（写入被拦截），仅提示词可回退
//   superseded → 已被更晚的回退点覆盖（历史数据保留，UI 不展示）
//   rolled_back→ 用户已回退到此点
//
// §0.1 硬规则 10：所有可失败步骤都要把失败原因写入 error 字段，不静默。

import type { IsoTimestamp, RunId, SessionId } from './ids.ts';
import type { UserQuestion } from './permission.ts';

export type TurnCheckpointStatus =
  | 'pending'
  | 'ready'
  | 'partial'
  | 'failed'
  | 'superseded'
  | 'rolled_back';

/** 回退点类型：'turn' = 一次用户输入；'ask' = ask_user 提问时刻（方案 B） */
export type TurnCheckpointKind = 'turn' | 'ask';

/** 回退点列表项（renderer 侧展示用；不含内部 commit sha） */
export interface TurnCheckpointView {
  id: string;
  sessionId: SessionId;
  runId: RunId | null;
  createdAt: IsoTimestamp;
  capturedAt: IsoTimestamp | null;
  /** 该轮用户输入的前 160 字（时间线展示）；ask 锚点为「提问：…」 */
  preview: string;
  status: TurnCheckpointStatus;
  /** 回退点类型（ask 锚点回退后会重新弹出问题卡片） */
  kind: TurnCheckpointKind;
  /** 捕获到的文件数；无文件快照时为 0 */
  fileCount: number;
  /** 是否具备文件回退能力 */
  hasFileSnapshot: boolean;
  /** 是否具备提示词回退能力（truncateToSeq >= 0） */
  hasPromptRollback: boolean;
}

export type CheckpointFileAction = 'restore' | 'delete' | 'merge' | 'unchanged' | 'conflict';

export interface CheckpointPlanFile {
  path: string;
  action: CheckpointFileAction;
}

/** 回退预检结果：确认弹窗展示；不写任何文件 */
export interface CheckpointPlanView {
  checkpointId: string;
  sessionId: SessionId;
  files: CheckpointPlanFile[];
  /** 三方合并冲突路径（>0 时不可执行，需用户手工处理） */
  conflicts: string[];
  /** 将被丢弃的用户消息条数 */
  discardedMessages: number;
  /** 被撤销的那条用户输入（回填输入框用） */
  promptText: string | null;
  /** 是否允许执行回退（仅表达环境约束：运行中 / 目录缺失 / 预检失败）。冲突由 ack + force 处理。 */
  canRollback: boolean;
  /** canRollback=false 时的原因（中文，可直接展示） */
  blockedReason: string | null;
  /**
   * true = 部分历史回退点缺少 post 树，只能按「目标 → 当前」全量差异估算；
   * 可能包含其他会话的改动，UI 需明确提示。
   */
  degraded: boolean;
}

/** 方案 B：回退到提问点后重新弹卡所需的最小信息 */
export interface CheckpointAskQuestionView {
  /** 重新注册后的 requestId（用户提交答案时用它） */
  requestId: string;
  runId: RunId;
  questions: UserQuestion[];
}

/** 回退执行结果 */
export interface CheckpointRollbackView {
  checkpointId: string;
  restored: number;
  deleted: number;
  merged: number;
  conflicts: string[];
  /** 截断后会话的最后事件 seq（0 = 会话被清空到起点之前） */
  historyLastSeq: number;
  promptText: string | null;
  /**
   * 回退类别：
   *   * 'turn'（缺省）→ 普通轮次回退，撤销该条输入及其后的全部动作；
   *   * 'ask'        → 回到提问时刻：**提问之前的写入保留**，之后的重来，
   *                    并且 question 会重新弹出供用户改选。
   */
  kind?: TurnCheckpointKind;
  /** kind='ask' 时：重新弹出的问题（renderer 据此重新渲染卡片） */
  question?: CheckpointAskQuestionView;
}

export interface CheckpointListResult {
  checkpoints: TurnCheckpointView[];
}
