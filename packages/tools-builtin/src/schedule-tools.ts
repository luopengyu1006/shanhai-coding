// §10.6 v2 — 定时任务工具（schedule_create / list / update / delete / history）
//
//   模型可直接创建定时任务：一次性提醒、固定间隔、每天/每周某时刻、cron。
//   §3.2 DI：数据源通过 ctx.services.schedule（contracts 的 ScheduleServiceHandle）注入；
//   未装配时按 §0.4 显式报 service_unavailable，不静默返回空。

import {
  err,
  ok,
  type Result,
  type SchedulePayload,
  type ScheduleRecord,
  type ScheduleRule,
  type ScheduleServiceHandle,
  type Tool,
  ToolExecutionError,
  ToolValidationError,
  unpackRawArgs,
} from '@shanhai/contracts';
import { emptyMeta, makeManifest, mkToolError, withToolError } from './manifest.ts';

// ─── 共享辅助 ────────────────────────────────────────────────────────────────

function getScheduleService(ctx: {
  services: { schedule?: ScheduleServiceHandle };
}): ScheduleServiceHandle | null {
  const svc = ctx.services.schedule;
  if (svc && typeof svc === 'object' && typeof svc.create === 'function') return svc;
  return null;
}

function unavailable(): Result<never> {
  return err(
    withToolError(
      new ToolExecutionError({ message: 'schedule service not available' }),
      mkToolError({
        toolErrorCode: 'service_unavailable',
        message: 'Schedule service is not configured in this runtime',
        retryable: false,
        nextAction:
          'Ask the user to run the desktop app or `shanhai daemon` so scheduled tasks can fire',
      }),
    ),
  );
}

function serviceFailure(message: string, details?: Record<string, unknown>): Result<never> {
  return err(
    withToolError(
      new ToolExecutionError({ message }),
      mkToolError({
        toolErrorCode: 'rejected',
        message,
        retryable: false,
        ...(details ? { details } : {}),
      }),
    ),
  );
}

const SELECTOR_KEYS = ['after_seconds', 'at', 'every_seconds', 'daily', 'weekly', 'cron'] as const;

/**
 * 从扁平的模型入参提炼规则（与 DSH 的 schedule_create 参数形状一致）。
 *   恰好一个 selector 生效；多于一个 → 明确报错（避免模型误传两个互相矛盾的时间）。
 */
function ruleFromArgs(
  raw: Record<string, unknown>,
): { ok: true; rule: ScheduleRule } | { ok: false; message: string } {
  const present = SELECTOR_KEYS.filter((k) => raw[k] !== undefined && raw[k] !== null);
  if (present.length === 0) {
    return {
      ok: false,
      message: `exactly one of ${SELECTOR_KEYS.join(' / ')} is required`,
    };
  }
  if (present.length > 1) {
    return {
      ok: false,
      message: `exactly one selector allowed, got: ${present.join(', ')}`,
    };
  }
  const key = present[0] as (typeof SELECTOR_KEYS)[number];
  const value = raw[key];

  if (key === 'after_seconds') {
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n <= 0) {
      return { ok: false, message: 'after_seconds must be a positive integer' };
    }
    return { ok: true, rule: { kind: 'after', afterSeconds: n } };
  }
  if (key === 'at') {
    if (typeof value !== 'string' || value.trim().length === 0) {
      return { ok: false, message: 'at must be an RFC 3339 date-time string' };
    }
    return { ok: true, rule: { kind: 'at', at: value.trim() } };
  }
  if (key === 'every_seconds') {
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n <= 0) {
      return { ok: false, message: 'every_seconds must be a positive integer' };
    }
    return { ok: true, rule: { kind: 'every', everySeconds: n } };
  }

  const obj = value as Record<string, unknown> | null;
  if (!obj || typeof obj !== 'object') {
    return { ok: false, message: `${key} must be an object` };
  }
  const timeZone = typeof obj['time_zone'] === 'string' ? obj['time_zone'] : '';
  if (timeZone.trim().length === 0) {
    return { ok: false, message: `${key}.time_zone is required (IANA zone, e.g. Asia/Shanghai)` };
  }

  if (key === 'daily') {
    const time = typeof obj['time'] === 'string' ? obj['time'] : '';
    return { ok: true, rule: { kind: 'daily', time, timeZone: timeZone.trim() } };
  }
  if (key === 'weekly') {
    const time = typeof obj['time'] === 'string' ? obj['time'] : '';
    const weekdays = Array.isArray(obj['weekdays']) ? obj['weekdays'].map((d) => Number(d)) : [];
    return { ok: true, rule: { kind: 'weekly', time, weekdays, timeZone: timeZone.trim() } };
  }
  const expression = typeof obj['expression'] === 'string' ? obj['expression'] : '';
  return { ok: true, rule: { kind: 'cron', expression, timeZone: timeZone.trim() } };
}

function renderTask(record: ScheduleRecord, described: string | null): string {
  const lines = [
    `- ${record.title}  [${record.id}]`,
    `  规则: ${described ?? JSON.stringify(record.rule)}`,
    `  下次触发: ${record.scheduledAt}`,
    `  状态: ${record.status}`,
  ];
  if (record.lastRunAt) lines.push(`  上次投递: ${record.lastRunAt}`);
  return lines.join('\n');
}

// ─── schedule_create ─────────────────────────────────────────────────────────

export interface ScheduleCreateInput {
  title: string;
  prompt: string;
  rule: ScheduleRule;
  workspaceRoot?: string;
  yolo?: boolean;
}

export interface ScheduleCreateOutput {
  taskId: string;
  text: string;
  record: ScheduleRecord;
  meta: ReturnType<typeof emptyMeta>;
}

const RULE_PROPERTIES = {
  after_seconds: {
    type: 'number',
    description: '一次性：N 秒后触发一次。',
  },
  at: {
    type: 'string',
    description: '一次性：绝对时刻，RFC 3339 带偏移（如 2026-03-10T09:00:00+08:00）。',
  },
  every_seconds: {
    type: 'number',
    description: '固定间隔：每 N 秒触发一次（最少 60）。',
  },
  daily: {
    type: 'object',
    additionalProperties: false,
    required: ['time', 'time_zone'],
    properties: {
      time: { type: 'string', description: '本地时刻 HH:mm 或 HH:mm:ss，如 09:00。' },
      time_zone: { type: 'string', description: 'IANA 时区，如 Asia/Shanghai。' },
    },
  },
  weekly: {
    type: 'object',
    additionalProperties: false,
    required: ['time', 'weekdays', 'time_zone'],
    properties: {
      time: { type: 'string', description: '本地时刻 HH:mm 或 HH:mm:ss。' },
      weekdays: {
        type: 'array',
        items: { type: 'integer' },
        description: 'ISO 星期：1=周一 … 7=周日。',
      },
      time_zone: { type: 'string', description: 'IANA 时区。' },
    },
  },
  cron: {
    type: 'object',
    additionalProperties: false,
    required: ['expression', 'time_zone'],
    properties: {
      expression: {
        type: 'string',
        description:
          '5 字段 cron：分 时 日 月 周，如 "*/15 9-17 * * 1-5"。两个日字段都限定时取 OR。',
      },
      time_zone: { type: 'string', description: 'IANA 时区。' },
    },
  },
} as const;

export const scheduleCreateTool: Tool<ScheduleCreateInput, ScheduleCreateOutput> = {
  manifest: makeManifest({
    name: 'schedule_create',
    title: 'Create Scheduled Task',
    description:
      '创建一个定时任务：到点自动把 prompt 作为新指令交给 agent 执行。支持一次性（after_seconds / at）、固定间隔（every_seconds）、每天（daily）、每周（weekly）、cron。恰好传一个时间选择器。',
    whenToUse: [
      '用户要求「每天/每周/定时」做某事，或「N 分钟后提醒我」',
      '需要无人值守地周期性执行一段工作（跑测试、汇总日报、巡检）',
    ].join('；'),
    whenNotToUse:
      '只是当前这轮对话里的一次性动作 → 直接做，不要建任务；需要用户当场确认的操作不要放进定时任务',
    permission: 'write',
    effects: [{ kind: 'in_process', scope: 'workspace' }],
    stages: ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['schedule', 'automation'],
    concurrencySafe: false,
    requiredCapabilities: ['schedule'],
    cost: { tier: 'low' },
    origin: 'builtin',
    schema: {
      type: 'object',
      required: ['title', 'prompt'],
      additionalProperties: false,
      properties: {
        title: {
          type: 'string',
          minLength: 1,
          maxLength: 120,
          description: '任务名（列表展示用）。',
        },
        prompt: {
          type: 'string',
          minLength: 1,
          description: '到点时交给 agent 执行的指令（完整、可独立执行，不依赖当前上下文）。',
        },
        workspaceRoot: {
          type: 'string',
          description: '执行目录；缺省用当前工作区。',
        },
        yolo: {
          type: 'boolean',
          description: '无人值守写操作开关；需要写文件/执行命令时设为 true。',
        },
        ...RULE_PROPERTIES,
      },
    },
    examples: [
      {
        description: '每天早上 9 点生成日报',
        input: {
          title: '每日日报',
          prompt: '汇总昨天的 git 提交，生成一份日报写入 docs/daily.md',
          daily: { time: '09:00', time_zone: 'Asia/Shanghai' },
          yolo: true,
        },
      },
      {
        description: '10 分钟后提醒',
        input: { title: '提醒', prompt: '提醒我检查部署状态', after_seconds: 600 },
      },
      {
        description: '工作日每小时巡检',
        input: {
          title: '巡检',
          prompt: '检查服务健康度，异常时汇总报告',
          cron: { expression: '0 9-18 * * 1-5', time_zone: 'Asia/Shanghai' },
        },
      },
    ],
  }),

  validate(input) {
    if (!input || typeof input !== 'object') {
      return err(new ToolValidationError({ message: 'invalid input' }));
    }
    const raw = unpackRawArgs(input) as Record<string, unknown>;
    const title = typeof raw['title'] === 'string' ? raw['title'].trim() : '';
    if (title.length === 0) {
      return err(new ToolValidationError({ message: 'title is required' }));
    }
    const prompt = typeof raw['prompt'] === 'string' ? raw['prompt'].trim() : '';
    if (prompt.length === 0) {
      return err(new ToolValidationError({ message: 'prompt is required' }));
    }
    const rule = ruleFromArgs(raw);
    if (!rule.ok) return err(new ToolValidationError({ message: rule.message }));
    const workspaceRoot = raw['workspaceRoot'];
    const yolo = raw['yolo'];
    return ok({
      title,
      prompt,
      rule: rule.rule,
      ...(typeof workspaceRoot === 'string' && workspaceRoot.trim().length > 0
        ? { workspaceRoot: workspaceRoot.trim() }
        : {}),
      ...(typeof yolo === 'boolean' ? { yolo } : {}),
    });
  },

  async execute(input, ctx): Promise<Result<ScheduleCreateOutput>> {
    const svc = getScheduleService(ctx);
    if (svc === null) return unavailable();

    const payload: SchedulePayload = {
      workspaceRoot: input.workspaceRoot ?? ctx.workspaceRoot,
      profileId: 'default',
      prompt: input.prompt,
      yolo: input.yolo ?? false,
      outputSink: 'session_only',
    };
    const created = svc.create({ title: input.title, rule: input.rule, payload });
    if (!created.ok) return serviceFailure(created.message, { code: created.code });
    return ok({
      taskId: created.value.id,
      text: `已创建定时任务：\n${renderTask(created.value, svc.describe(created.value.id))}`,
      record: created.value,
      meta: emptyMeta(),
    });
  },
};

// ─── schedule_list ───────────────────────────────────────────────────────────

export interface ScheduleListInput {
  status?: 'active' | 'paused' | 'inactive';
}

export interface ScheduleListOutput {
  text: string;
  tasks: ScheduleRecord[];
  meta: ReturnType<typeof emptyMeta>;
}

export const scheduleListTool: Tool<ScheduleListInput, ScheduleListOutput> = {
  manifest: makeManifest({
    name: 'schedule_list',
    title: 'List Scheduled Tasks',
    description: '列出定时任务（规则、下次触发时刻、状态）。可按 active / paused / inactive 过滤。',
    whenToUse: '用户问「有哪些定时任务」「下次什么时候跑」，或改任务前需要先拿到 task id',
    whenNotToUse: '只想看某任务的执行历史 → 用 schedule_history',
    permission: 'read',
    effects: [{ kind: 'in_process', scope: 'workspace' }],
    stages: ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['schedule'],
    concurrencySafe: true,
    requiredCapabilities: ['schedule'],
    cost: { tier: 'low' },
    origin: 'builtin',
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: {
          type: 'string',
          enum: ['active', 'paused', 'inactive'],
          description: '只列某种状态；缺省列全部。',
        },
      },
    },
    examples: [{ description: '列出生效中的任务', input: { status: 'active' } }],
  }),

  validate(input) {
    if (!input || typeof input !== 'object') return ok({});
    const raw = unpackRawArgs(input) as Record<string, unknown>;
    const status = raw['status'];
    if (status === undefined || status === null) return ok({});
    if (status !== 'active' && status !== 'paused' && status !== 'inactive') {
      return err(new ToolValidationError({ message: 'status must be active / paused / inactive' }));
    }
    return ok({ status });
  },

  async execute(input, ctx): Promise<Result<ScheduleListOutput>> {
    const svc = getScheduleService(ctx);
    if (svc === null) return unavailable();
    const tasks = svc.list(input.status ? { status: input.status } : undefined);
    if (tasks.length === 0) {
      return ok({
        text: '当前没有定时任务。可以用 schedule_create 创建一个。',
        tasks: [],
        meta: emptyMeta(),
      });
    }
    const lines = tasks.map((t) => renderTask(t, svc.describe(t.id)));
    return ok({
      text: `定时任务（${tasks.length}）：\n${lines.join('\n')}`,
      tasks,
      meta: emptyMeta(),
    });
  },
};

// ─── schedule_update ─────────────────────────────────────────────────────────

export interface ScheduleUpdateInput {
  id: string;
  title?: string;
  prompt?: string;
  rule?: ScheduleRule;
}

export interface ScheduleUpdateOutput {
  text: string;
  record: ScheduleRecord;
  meta: ReturnType<typeof emptyMeta>;
}

export const scheduleUpdateTool: Tool<ScheduleUpdateInput, ScheduleUpdateOutput> = {
  manifest: makeManifest({
    name: 'schedule_update',
    title: 'Update Scheduled Task',
    description:
      '修改已有定时任务：改标题、改 prompt，或换一个时间规则（规则可以换种类，改完自动重算下次触发）。至少给 title / prompt / 时间选择器之一。',
    whenToUse: '用户要「把日报改成 10 点」「改成每周一三五」「任务内容换一下」',
    whenNotToUse: '想删除任务 → schedule_delete；只想暂停 → 直接告诉用户可在任务面板暂停',
    permission: 'write',
    effects: [{ kind: 'in_process', scope: 'workspace' }],
    stages: ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['schedule', 'automation'],
    concurrencySafe: false,
    requiredCapabilities: ['schedule'],
    cost: { tier: 'low' },
    origin: 'builtin',
    schema: {
      type: 'object',
      required: ['id'],
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'schedule_list 返回的任务 id。' },
        title: { type: 'string', description: '新标题。' },
        prompt: { type: 'string', description: '新的执行指令。' },
        ...RULE_PROPERTIES,
      },
    },
    examples: [
      {
        description: '把日报改到 10 点',
        input: { id: 'task-id', daily: { time: '10:00', time_zone: 'Asia/Shanghai' } },
      },
    ],
  }),

  validate(input) {
    if (!input || typeof input !== 'object') {
      return err(new ToolValidationError({ message: 'invalid input' }));
    }
    const raw = unpackRawArgs(input) as Record<string, unknown>;
    const id = typeof raw['id'] === 'string' ? raw['id'].trim() : '';
    if (id.length === 0) {
      return err(new ToolValidationError({ message: 'id is required' }));
    }
    const title = typeof raw['title'] === 'string' ? raw['title'].trim() : undefined;
    const prompt = typeof raw['prompt'] === 'string' ? raw['prompt'].trim() : undefined;

    const hasSelector = SELECTOR_KEYS.some((k) => raw[k] !== undefined && raw[k] !== null);
    if (!hasSelector && title === undefined && prompt === undefined) {
      return err(
        new ToolValidationError({
          message: 'schedule_update needs a new title, prompt, or one timing selector',
        }),
      );
    }
    let rule: ScheduleRule | undefined;
    if (hasSelector) {
      const parsed = ruleFromArgs(raw);
      if (!parsed.ok) return err(new ToolValidationError({ message: parsed.message }));
      rule = parsed.rule;
    }
    return ok({
      id,
      ...(title !== undefined && title.length > 0 ? { title } : {}),
      ...(prompt !== undefined && prompt.length > 0 ? { prompt } : {}),
      ...(rule ? { rule } : {}),
    });
  },

  async execute(input, ctx): Promise<Result<ScheduleUpdateOutput>> {
    const svc = getScheduleService(ctx);
    if (svc === null) return unavailable();
    // 先读当前记录做 compare-and-update，防止「读完之后刚好投递推进了目标」被覆盖
    const current = svc.get(input.id as never);
    if (!current) return serviceFailure(`schedule ${input.id} not found`, { id: input.id });
    const updated = svc.update({
      id: current.id,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.prompt !== undefined ? { payload: { prompt: input.prompt } } : {}),
      ...(input.rule ? { rule: input.rule } : {}),
      expected: { scheduledAt: current.scheduledAt, updatedAt: current.updatedAt },
    });
    if (!updated.ok) return serviceFailure(updated.message, { code: updated.code, id: input.id });
    return ok({
      text: `已更新：\n${renderTask(updated.value, svc.describe(updated.value.id))}`,
      record: updated.value,
      meta: emptyMeta(),
    });
  },
};

// ─── schedule_delete ─────────────────────────────────────────────────────────

export interface ScheduleDeleteInput {
  id: string;
}

export interface ScheduleDeleteOutput {
  text: string;
  meta: ReturnType<typeof emptyMeta>;
}

export const scheduleDeleteTool: Tool<ScheduleDeleteInput, ScheduleDeleteOutput> = {
  manifest: makeManifest({
    name: 'schedule_delete',
    title: 'Delete Scheduled Task',
    description: '删除一个定时任务（连同它的执行历史）。删除后不可恢复。',
    whenToUse: '用户明确要求「删掉这个定时任务」「不要再每天跑了」',
    whenNotToUse: '只是想临时停一下 → 让用户在任务面板暂停；不确定删哪个时先用 schedule_list 确认',
    permission: 'destructive',
    effects: [{ kind: 'in_process', scope: 'workspace' }],
    stages: ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['schedule', 'automation'],
    concurrencySafe: false,
    requiredCapabilities: ['schedule'],
    cost: { tier: 'low' },
    origin: 'builtin',
    schema: {
      type: 'object',
      required: ['id'],
      additionalProperties: false,
      properties: { id: { type: 'string', description: 'schedule_list 返回的任务 id。' } },
    },
    examples: [{ description: '删除任务', input: { id: 'task-id' } }],
  }),

  validate(input) {
    if (!input || typeof input !== 'object') {
      return err(new ToolValidationError({ message: 'invalid input' }));
    }
    const raw = unpackRawArgs(input) as Record<string, unknown>;
    const id = typeof raw['id'] === 'string' ? raw['id'].trim() : '';
    if (id.length === 0) return err(new ToolValidationError({ message: 'id is required' }));
    return ok({ id });
  },

  async execute(input, ctx): Promise<Result<ScheduleDeleteOutput>> {
    const svc = getScheduleService(ctx);
    if (svc === null) return unavailable();
    const current = svc.get(input.id as never);
    if (!current) return serviceFailure(`schedule ${input.id} not found`, { id: input.id });
    const deleted = svc.delete(current.id);
    if (!deleted.ok) return serviceFailure(deleted.message, { code: deleted.code });
    return ok({ text: `已删除定时任务「${current.title}」`, meta: emptyMeta() });
  },
};

// ─── schedule_history ────────────────────────────────────────────────────────

export interface ScheduleHistoryInput {
  id: string;
  limit?: number;
}

export interface ScheduleHistoryOutput {
  text: string;
  runs: Array<{
    id: string;
    scheduledAt: string;
    deliveredAt: string;
    status: string | null;
    error: string | null;
    prompt: string | null;
  }>;
  meta: ReturnType<typeof emptyMeta>;
}

export const scheduleHistoryTool: Tool<ScheduleHistoryInput, ScheduleHistoryOutput> = {
  manifest: makeManifest({
    name: 'schedule_history',
    title: 'Scheduled Task History',
    description: '查看某个定时任务的投递历史：每次的计划时刻、实际投递时刻、结果与错误。',
    whenToUse: '用户问「昨天那个定时任务跑了吗」「为什么没跑」，或排查投递失败',
    whenNotToUse: '只想知道下次什么时候触发 → schedule_list',
    permission: 'read',
    effects: [{ kind: 'in_process', scope: 'workspace' }],
    stages: ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['schedule'],
    concurrencySafe: true,
    requiredCapabilities: ['schedule'],
    cost: { tier: 'low' },
    origin: 'builtin',
    schema: {
      type: 'object',
      required: ['id'],
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'schedule_list 返回的任务 id。' },
        limit: { type: 'number', description: '最多返回多少条（1-100，缺省 20）。' },
      },
    },
    examples: [{ description: '看最近 10 次投递', input: { id: 'task-id', limit: 10 } }],
  }),

  validate(input) {
    if (!input || typeof input !== 'object') {
      return err(new ToolValidationError({ message: 'invalid input' }));
    }
    const raw = unpackRawArgs(input) as Record<string, unknown>;
    const id = typeof raw['id'] === 'string' ? raw['id'].trim() : '';
    if (id.length === 0) return err(new ToolValidationError({ message: 'id is required' }));
    const limit = raw['limit'];
    return ok({
      id,
      ...(typeof limit === 'number' && Number.isFinite(limit) ? { limit: Math.trunc(limit) } : {}),
    });
  },

  async execute(input, ctx): Promise<Result<ScheduleHistoryOutput>> {
    const svc = getScheduleService(ctx);
    if (svc === null) return unavailable();
    const current = svc.get(input.id as never);
    if (!current) return serviceFailure(`schedule ${input.id} not found`, { id: input.id });
    const runs = svc.history(current.id, input.limit ?? 20);
    if (runs.length === 0) {
      return ok({ text: `任务「${current.title}」还没有投递记录。`, runs: [], meta: emptyMeta() });
    }
    const lines = runs.map(
      (r) =>
        `- 计划 ${r.scheduledAt} → 投递 ${r.deliveredAt}：${r.status ?? 'unknown'}${
          r.error ? `（${r.error}）` : ''
        }`,
    );
    return ok({
      text: `任务「${current.title}」投递历史（${runs.length}）：\n${lines.join('\n')}`,
      runs: runs.map((r) => ({
        id: r.id,
        scheduledAt: r.scheduledAt,
        deliveredAt: r.deliveredAt,
        status: r.status,
        error: r.error,
        prompt: r.prompt,
      })),
      meta: emptyMeta(),
    });
  },
};

export const ALL_SCHEDULE_TOOLS: readonly Tool[] = [
  scheduleCreateTool,
  scheduleListTool,
  scheduleUpdateTool,
  scheduleDeleteTool,
  scheduleHistoryTool,
];
