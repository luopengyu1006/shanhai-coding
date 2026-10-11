// SPEC §10.6 / §19 M5-10 — TaskQueue + croner 调度类型契约
//   §10.6 任务队列与定时调度（D13）：
//     - cron 任务由内核内的 croner 调度器驱动，要求 Runtime 进程存活（CLI daemon 常驻）
//     - 任务会话独立于交互会话，在 UI 任务面板中列出
//   §19 M5-10：TaskQueue + croner 调度 + task_schedule/task_run 表
//
// 字段（与 migrations/001_init.ts 表 schema 一一对应）：
//   task_schedule (id, name, kind IN('cron','queue'), cron, timezone, payload_json,
//                  enabled, last_run_at, next_run_at, created_at)
//   task_run     (id, task_id FK, run_id, session_id, started_at, finished_at,
//                  status, error, usage_json)

import { z } from 'zod';
import type { IsoTimestamp, RunId, TaskId, TaskRunId } from './ids.ts';
import type { RunUsage } from './run.ts';
import type { Budget } from './session.ts';

// 任务调度类型（§10.6）：cron 表达式 5 字段标准（minute / hour / dom / month / dow）
//   M5-10 §0.10 最小间隔 10 分钟（避免秒级锁死造成调度抖动）
//   不引入 croner / cron-parser 等第三方依赖——5 字段 cron 可用纯 JS 表实现（详见 §kernel/src/task/cron.ts）
export type CronExpression = string & { readonly __cron: true };

// 任务类型 — 'cron'（定时触发）/ 'queue'（手动触发 + 历史）
export type TaskKind = 'cron' | 'queue';

// 任务启用 / 暂停状态 — scheduler 跳过 disabled 但保留在 db row
export type TaskStatus = 'enabled' | 'paused' | 'disabled';

// 任务 payload（§10.6）：与 start input 形状同型，但加上无人值守约束
export const TaskPayloadSchema = z.object({
  workspaceRoot: z.string(),
  profileId: z.string(), // ProfileId 字符串即可（payload JSON 内不强 brand）
  prompt: z.string().min(1),
  allowedTools: z.array(z.string()).optional(),
  yolo: z.boolean().default(false), // 默认 false：无人值守时若需写操作必须显式开启
  budget: z.custom<Budget>(), // Budget 由 §10.4 schema 校验
  outputSink: z.enum(['session_only', 'file', 'notification']).default('session_only'),
  outputPath: z.string().optional(),
});
export type TaskPayload = z.infer<typeof TaskPayloadSchema>;

// §10.6 enqueue 入参（caller 友好形态：缺字段由 TaskQueue 补齐）
//   与 ScheduledTask 相比缺 id/timezone/enabled/lastRunAt/nextRunAt/createdAt 六字段
export interface EnqueueInput {
  name: string;
  kind: TaskKind;
  cron?: string | null;
  timezone?: string;
  payload: TaskPayload;
  enabled?: boolean;
}

// 单条定时任务
export const ScheduledTaskSchema = z.object({
  id: z.string(), // TaskId（zod 不强 brand，TS 端 as 强转）
  name: z.string(),
  kind: z.enum(['cron', 'queue']),
  cron: z.string().nullable(), // 仅 kind='cron' 时非空
  timezone: z.string().default('UTC'),
  payload: TaskPayloadSchema,
  enabled: z.boolean(),
  lastRunAt: z.string().nullable(),
  nextRunAt: z.string().nullable(),
  createdAt: z.string(),
});
export interface ScheduledTask extends z.infer<typeof ScheduledTaskSchema> {
  id: TaskId;
  taskId?: never;
}

// 任务过滤条件
export interface TaskQueryFilter {
  kind?: TaskKind;
  enabled?: boolean;
  limit?: number;
}

// 任务执行历史
export const TaskRunSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  runId: z.string().nullable(),
  sessionId: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  status: z.string().nullable(), // 自由 RunStatus + null（未跑完）
  error: z.string().nullable(),
  usage: z.custom<RunUsage>(), // RunUsage 由 §10.4 schema 校验
});
export interface TaskRun extends z.infer<typeof TaskRunSchema> {
  id: TaskRunId;
  taskId: TaskId;
}

// TaskQueue 接口（§10.6）：
//   enqueue / list / cancel / pause / resume / triggerNow / history
//   §3.2 DI：实现走 storage.TaskScheduleRepository + TaskRunRepository + orchestrator.start({trigger:'schedule'})
//   enqueue 入参同时接受 EnqueueInput（caller 友好，缺字段补齐）与 ScheduledTask（完整）
export interface TaskQueue {
  enqueue(input: EnqueueInput | ScheduledTask): Promise<TaskId>;
  list(filter?: TaskQueryFilter): Promise<ScheduledTask[]>;
  cancel(taskId: TaskId): Promise<void>;
  pause(taskId: TaskId): Promise<void>;
  resume(taskId: TaskId): Promise<void>;
  triggerNow(taskId: TaskId): Promise<RunId>;
  history(taskId: TaskId, limit: number): Promise<TaskRun[]>;
}

// croner 调度器接口：内部用 setInterval 驱动，按 cron 表达式在 nextRunAt 时刻调 triggerNow
export interface TaskScheduler {
  start(): void;
  stop(): Promise<void>;
  // 重新计算 taskId 的 nextRunAt（pause/resume 或 cron 改动后调）
  recomputeNextRunAt(taskId: TaskId): Promise<IsoTimestamp | null>;
}

// 5 字段 cron parser 纯函数（minute hour dom month dow）
//   §0.10 最小间隔 10 分钟：合法 cron 至少 minute 字段含 0/10/20/30/40/50 之一（无通配）
//   返回 null 表示非法 cron；调用方应在 enqueue 时拒绝
export interface CronParser {
  /** 解析 cron 字段为 5 元组数组 [minute=0..59, hour=0..23, dom=1..31, month=1..12, dow=0..6] */
  parse(
    expr: string,
  ): { minute: number[]; hour: number[]; dom: number[]; month: number[]; dow: number[] } | null;
  /** 给定当前时间，返回下次匹配时刻（UTC ms）；非法 cron 返回 null */
  next(expr: string, fromMs: number): number | null;
}

// 内置 ID 工厂（与其它 ids.ts 同型：`asTaskId(raw: string)`）
export function asTaskId(raw: string): TaskId {
  return raw as TaskId;
}
export function asTaskRunId(raw: string): TaskRunId {
  return raw as TaskRunId;
}
