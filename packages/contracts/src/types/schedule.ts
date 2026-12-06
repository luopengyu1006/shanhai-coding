// SPEC §10.6 定时任务（v2）— 多规则类型 + 显式时区 + 精确 timer 调度
//
//   设计参考 DeepSeek Harness `packages/schedule`：
//     * 规则不止 cron：after / at / every / daily / weekly / cron 六种，全部带显式 IANA 时区
//     * 存储「已提交的下一次目标时刻」（scheduledAt，RFC 3339 UTC），调度器只比较时刻，
//       不重新解析规则 —— 规则语义与投递时机解耦
//     * 周期规则在补投时只投递「最近一次到期」，不逐条回放历史（避免重启后风暴）
//     * 一次性规则投递后置为 inactive，不物理删除（保留交付历史）
//
//   与既有 task.ts（v1 TaskQueue）并存：v1 保留给旧 IPC / 旧数据，v2 是新增能力面。

import { z } from 'zod';
import type { IsoTimestamp, RunId, SessionId, TaskId, TaskRunId } from './ids.ts';
import type { RunUsage } from './run.ts';
import type { Budget } from './session.ts';

// ─── 规则（discriminated union）──────────────────────────────────────────────

/** 一次性：创建后延迟 N 秒触发一次。 */
export const AfterRuleSchema = z.object({
  kind: z.literal('after'),
  afterSeconds: z.number().int().positive(),
});

/** 一次性：绝对时刻（RFC 3339，必须带时区偏移或 Z）。 */
export const AtRuleSchema = z.object({
  kind: z.literal('at'),
  at: z.string().min(1),
});

/** 固定间隔：以「已提交目标」为锚点，每 N 秒一次（改间隔会重新对齐到保存时刻）。 */
export const EveryRuleSchema = z.object({
  kind: z.literal('every'),
  everySeconds: z.number().int().positive(),
});

/** 每天的本地时刻（HH:mm 或 HH:mm:ss）+ 显式 IANA 时区。 */
export const DailyRuleSchema = z.object({
  kind: z.literal('daily'),
  time: z.string().min(1),
  timeZone: z.string().min(1),
});

/** 每周指定星期（ISO 1..7，周一=1）+ 本地时刻 + 显式 IANA 时区。 */
export const WeeklyRuleSchema = z.object({
  kind: z.literal('weekly'),
  time: z.string().min(1),
  weekdays: z.array(z.number().int().min(1).max(7)).min(1),
  timeZone: z.string().min(1),
});

/** 5 字段 Vixie cron + 显式 IANA 时区。 */
export const CronRuleSchema = z.object({
  kind: z.literal('cron'),
  expression: z.string().min(1),
  timeZone: z.string().min(1),
});

export const ScheduleRuleSchema = z.discriminatedUnion('kind', [
  AfterRuleSchema,
  AtRuleSchema,
  EveryRuleSchema,
  DailyRuleSchema,
  WeeklyRuleSchema,
  CronRuleSchema,
]);

export type AfterRule = z.infer<typeof AfterRuleSchema>;
export type AtRule = z.infer<typeof AtRuleSchema>;
export type EveryRule = z.infer<typeof EveryRuleSchema>;
export type DailyRule = z.infer<typeof DailyRuleSchema>;
export type WeeklyRule = z.infer<typeof WeeklyRuleSchema>;
export type CronRule = z.infer<typeof CronRuleSchema>;
export type ScheduleRule = z.infer<typeof ScheduleRuleSchema>;
export type ScheduleRuleKind = ScheduleRule['kind'];

/** 周期规则（投递后还有下一次）；after / at 为一次性。 */
export type RecurringRule = EveryRule | DailyRule | WeeklyRule | CronRule;

export function isRecurringRule(rule: ScheduleRule): rule is RecurringRule {
  return rule.kind !== 'after' && rule.kind !== 'at';
}

// ─── 任务载荷（无人值守执行约束）────────────────────────────────────────────

export const SchedulePayloadSchema = z.object({
  workspaceRoot: z.string().min(1),
  profileId: z.string().min(1).default('default'),
  /** 投递时作为初始用户消息发给 agent 的指令。 */
  prompt: z.string().min(1),
  allowedTools: z.array(z.string()).optional(),
  /** 默认 false：无人值守写操作必须显式开启。 */
  yolo: z.boolean().default(false),
  budget: z.custom<Budget>().optional(),
  outputSink: z.enum(['session_only', 'file', 'notification']).default('session_only'),
  outputPath: z.string().optional(),
});

export type SchedulePayload = z.infer<typeof SchedulePayloadSchema>;

// ─── 任务记录 ────────────────────────────────────────────────────────────────

/**
 * active   = 等待投递（scheduler 会为其挂 timer）
 * paused   = 用户显式暂停（保留记录与历史，不投递）
 * inactive = 一次性规则已投递完 / 周期规则已无后续目标
 */
export const ScheduleStatusSchema = z.enum(['active', 'paused', 'inactive']);
export type ScheduleStatus = z.infer<typeof ScheduleStatusSchema>;

export const ScheduleRecordSchema = z.object({
  id: z.string(),
  /** 任务名（UI 卡片 / 列表用）；trim 后非空，≤ 120 字符。 */
  title: z.string().min(1).max(120),
  status: ScheduleStatusSchema,
  rule: ScheduleRuleSchema,
  payload: SchedulePayloadSchema,
  /** 已提交的下一次目标时刻（RFC 3339 UTC）；inactive 时为最后一次目标。 */
  scheduledAt: z.string(),
  /** 绑定的原会话（可选）；缺省表示每次投递新建独立会话。 */
  sessionId: z.string().nullable().default(null),
  lastRunAt: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export interface ScheduleRecord extends z.infer<typeof ScheduleRecordSchema> {
  id: TaskId;
  sessionId: SessionId | null;
  scheduledAt: IsoTimestamp;
  lastRunAt: IsoTimestamp | null;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

// ─── 执行历史（交付回执）────────────────────────────────────────────────────

export const ScheduleRunSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  runId: z.string().nullable(),
  sessionId: z.string().nullable(),
  /** 本次投递对应的规则目标时刻。 */
  scheduledAt: z.string(),
  /** 实际投递时刻。 */
  deliveredAt: z.string(),
  finishedAt: z.string().nullable(),
  status: z.string().nullable(),
  error: z.string().nullable(),
  /** 当次投递发送的 prompt（历史回看用）。 */
  prompt: z.string().nullable(),
  usage: z.custom<RunUsage>(),
});

export interface ScheduleRun extends z.infer<typeof ScheduleRunSchema> {
  id: TaskRunId;
  taskId: TaskId;
  runId: RunId | null;
  sessionId: SessionId | null;
  scheduledAt: IsoTimestamp;
  deliveredAt: IsoTimestamp;
  finishedAt: IsoTimestamp | null;
}

// ─── 请求 / 结果 ─────────────────────────────────────────────────────────────

export interface ScheduleCreateInput {
  title: string;
  rule: ScheduleRule;
  payload: SchedulePayload;
  sessionId?: SessionId | null;
  enabled?: boolean;
}

export interface ScheduleListFilter {
  status?: ScheduleStatus;
  /** 只看绑定了某会话的任务。 */
  sessionId?: SessionId;
  limit?: number;
}

export interface ScheduleUpdateInput {
  id: TaskId;
  title?: string;
  rule?: ScheduleRule;
  payload?: Partial<SchedulePayload>;
  /** 期望的当前记录；不匹配 → schedule_conflict（防止投递推进后覆盖）。 */
  expected?: { scheduledAt: string; updatedAt: string };
}

export type ScheduleErrorCode =
  | 'schedule_invalid_rule'
  | 'schedule_not_found'
  | 'schedule_ended'
  | 'schedule_conflict'
  | 'schedule_invalid_input'
  | 'schedule_storage_failed';

export type ScheduleResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: ScheduleErrorCode; message: string };

/** 调度服务（kernel 实现；tools / IPC 只依赖此契约面）。 */
export interface ScheduleService {
  create(input: ScheduleCreateInput): ScheduleResult<ScheduleRecord>;
  list(filter?: ScheduleListFilter): ScheduleRecord[];
  get(id: TaskId): ScheduleRecord | null;
  update(input: ScheduleUpdateInput): ScheduleResult<ScheduleRecord>;
  delete(id: TaskId): ScheduleResult<{ deleted: true }>;
  pause(id: TaskId): ScheduleResult<ScheduleRecord>;
  resume(id: TaskId): ScheduleResult<ScheduleRecord>;
  /** 立即投递一次（不改变规则锚点）。 */
  triggerNow(id: TaskId): ScheduleResult<{ runId: RunId }>;
  history(id: TaskId, limit: number): ScheduleRun[];
  /** 规则可读描述（UI / 模型展示用）。 */
  describe(id: TaskId): string | null;
}

// ─── 工具侧句柄（ToolServices.schedule）─────────────────────────────────────

/**
 * 工具层消费的最小接口（duck-type）。runtime 装配 kernel 的 ScheduleService 后挂上；
 * 未注入时 schedule_* 工具按 §0.4 显式报 service_unavailable。
 */
export type ScheduleServiceHandle = ScheduleService;
