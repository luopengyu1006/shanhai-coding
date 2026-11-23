// SPEC §7.8 / §19 M3-18 — memory_* 工具集 + scratchpad_*
//   模型可主动维护记忆的工具：
//     * memory_recall     — 主动召回（不被 prompt 注入触发）
//     * memory_write      — 写入记忆（带去重 + 冲突消解）
//     * memory_list       — 列条目
//     * memory_update     — 更新 content/confidence/tags
//     * memory_remove     — 删除
//     * memory_promote    — candidate → active
//     * memory_reject     — 拒收 candidate
//     * memory_pin        — pin 条目（不会被预算裁剪）
//     * memory_archive    — archive 条目
//   scratchpad_* 已由 shell-tools.ts 实现（M1-13）；本卡不重复
//
// §3.2 DI：MemoryService 通过 ctx.services.memory 注入（runtime 在 ToolPipeline 装配时挂载）。
//   A-3 / ADR-0024：MemoryServiceHandle / MemoryInjectionLike / MemoryWriteResultLike 已迁到
//   contracts/tool.ts（§3.2），工具侧直接 import contracts 版本（消除本地重复定义）。

import {
  err,
  type IsoTimestamp,
  MEMORY_KINDS,
  MEMORY_LAYERS,
  MEMORY_STATUSES,
  type MemoryEntry,
  type MemoryExposureView,
  type MemoryId,
  type MemoryKind,
  type MemoryLayer,
  type MemoryScope,
  type MemoryServiceHandle,
  type MemoryStatus,
  type MemoryTrigger,
  type MemoryUpdate,
  ok,
  type Result,
  type Tool,
  type ToolCallId,
  ToolValidationError,
  unpackRawArgs,
} from '@shanhai/contracts';
import { makeManifest, withRequiredCapabilities } from './manifest.ts';

export function getMemoryService(ctx: {
  services: { memory?: MemoryServiceHandle };
}): MemoryServiceHandle | null {
  const svc = ctx.services.memory;
  if (svc && typeof svc === 'object' && 'write' in svc && 'list' in svc) {
    return svc;
  }
  return null;
}

// ─── 2. 工具输入输出类型 ──────────────────────────────
export interface MemoryRecallInput {
  text: string;
  layer?: MemoryLayer[];
  kind?: MemoryKind[];
  status?: MemoryStatus[];
  limit?: number;
  minConfidence?: number;
}

export interface MemoryRecallOutput {
  entries: MemoryEntry[];
  renderedBlock: string;
  omittedCount: number;
  count: number;
}

export interface MemoryWriteToolInput {
  layer: MemoryLayer;
  kind: MemoryKind;
  content: string;
  detail?: string;
  confidence?: number;
  scope?: MemoryScope;
  tags?: string[];
  // P4：触发条件（command / error_signature / file_glob）
  trigger?: MemoryTrigger;
}

export interface MemoryWriteToolOutput {
  action: 'created' | 'updated';
  entryId: MemoryId;
}

export interface MemoryListInput {
  layer?: MemoryLayer[];
  kind?: MemoryKind[];
  status?: MemoryStatus[];
  searchText?: string;
  limit?: number;
}

export interface MemoryListOutput {
  count: number;
  entries: Array<{
    id: MemoryId;
    layer: MemoryLayer;
    kind: MemoryKind;
    content: string;
    status: MemoryStatus;
    confidence: number;
    hitCount: number;
    updatedAt: IsoTimestamp;
  }>;
}

export interface MemoryUpdateInput {
  id: MemoryId;
  content?: string;
  detail?: string;
  status?: MemoryStatus;
  confidence?: number;
  tags?: string[];
}

export interface MemoryIdInput {
  id: MemoryId;
}

// ─── 3. 工具定义 ─────────────────────────────────────

export const memoryRecallTool: Tool<MemoryRecallInput, MemoryRecallOutput> = {
  manifest: makeManifest({
    name: 'memory_recall',
    title: 'Memory Recall',
    description: '按 query 召回相关记忆（不依赖 prompt 自动注入）',
    whenToUse: '需要查找某条记忆但 prompt 自动注入不足时',
    permission: 'read',
    stages: ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['memory'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string' },
        layer: { type: 'array' },
        kind: { type: 'array' },
        status: { type: 'array' },
        limit: { type: 'number' },
        minConfidence: { type: 'number' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['text'] !== 'string')
      return err(new ToolValidationError({ message: 'text required' }));
    return ok({
      text: i['text'] as string,
      ...(i['layer'] !== undefined ? { layer: i['layer'] as MemoryLayer[] } : {}),
      ...(i['kind'] !== undefined ? { kind: i['kind'] as MemoryKind[] } : {}),
      ...(i['status'] !== undefined ? { status: i['status'] as MemoryStatus[] } : {}),
      ...(i['limit'] !== undefined ? { limit: i['limit'] as number } : {}),
      ...(i['minConfidence'] !== undefined ? { minConfidence: i['minConfidence'] as number } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<MemoryRecallOutput>> {
    const svc = getMemoryService(ctx);
    if (!svc) return err(new ToolValidationError({ message: 'memory service not available' }));
    // P0 修复：longterm/project 召回必须带 projectKey / userId（sessionId 只用于 working 层）。
    //   MemoryStore 对「无任何 scope 维度」是 fail-closed；原实现只传 sessionId →
    //   memory_recall 实际永远返回空。这里从 ctx.memoryScope 取 runtime 注入的默认 scope。
    const scope: MemoryScope = {
      ...(ctx.memoryScope ?? {}),
      sessionId: ctx.sessionId,
    };
    const result = await svc.recall({
      text: input.text,
      ...(input.layer ? { layer: input.layer } : {}),
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.status ? { status: input.status } : {}),
      scope,
      limit: input.limit ?? 20,
      minConfidence: input.minConfidence ?? 0.0,
      strategy: 'hybrid',
    });
    return ok({
      entries: result.entries,
      renderedBlock: result.renderedBlock,
      omittedCount: result.omittedCount,
      count: result.entries.length,
    });
  },
};

export const memoryWriteTool: Tool<MemoryWriteToolInput, MemoryWriteToolOutput> = {
  manifest: makeManifest({
    name: 'memory_write',
    title: 'Memory Write',
    description:
      '写入长期记忆；自动去重 + 冲突消解（§7.6）。content 是短摘要（≤300 字），完整长文放 detail。',
    whenToUse: '用户明确指令/纠正，或模型抽取稳定事实时',
    whenNotToUse: '临时结论请用 scratchpad_write',
    permission: 'write',
    // 步骤 1：memory_* 走内存/DB 服务，不触碰工作区文件系统。
    //   声明为 in_process 让 Guard 不再把它当成「解析不出路径 → 危险」。
    effects: [{ kind: 'in_process', scope: 'workspace' }],
    stages: ['explore', 'plan', 'implement', 'verify', 'cleanup'],
    tags: ['memory'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['layer', 'kind', 'content'],
      properties: {
        layer: { type: 'string', enum: ['working', 'longterm', 'project'] },
        kind: {
          type: 'string',
          enum: [
            'user_preference',
            'correction',
            'code_style',
            'project_convention',
            'architecture_fact',
            'api_contract',
            'workflow',
            'pitfall',
            'decision',
            'environment',
          ],
        },
        content: { type: 'string', minLength: 1, maxLength: 300 },
        detail: { type: 'string' },
        confidence: { type: 'number' },
        scope: { type: 'object' },
        tags: { type: 'array', items: { type: 'string' } },
        // P4：触发式记忆
        trigger: {
          type: 'object',
          required: ['type'],
          properties: {
            type: { type: 'string', enum: ['command', 'error_signature', 'file_glob'] },
            command: { type: 'string' },
            pattern: { type: 'string' },
            glob: { type: 'string' },
          },
        },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    // 与其它工具一致：兼容流式累计/多层 __raw；ToolPipeline 入口已兜底，这里再兜一层。
    const i = unpackRawArgs(input) as Record<string, unknown>;
    if (typeof i['layer'] !== 'string')
      return err(new ToolValidationError({ message: 'layer required' }));
    if (typeof i['kind'] !== 'string')
      return err(new ToolValidationError({ message: 'kind required' }));
    if (typeof i['content'] !== 'string')
      return err(new ToolValidationError({ message: 'content required' }));
    const contentVal = i['content'] as string;
    if (contentVal.length === 0)
      return err(new ToolValidationError({ message: 'content cannot be empty' }));
    if (contentVal.length > 300)
      return err(
        new ToolValidationError({
          message: 'content exceeds 300 chars; put the full text in detail and keep content short',
        }),
      );
    if (
      i['tags'] !== undefined &&
      (!Array.isArray(i['tags']) || i['tags'].some((t) => typeof t !== 'string'))
    ) {
      return err(new ToolValidationError({ message: 'tags must be an array of strings' }));
    }
    const trigger = parseTriggerInput(i['trigger']);
    if (trigger === null) {
      return err(
        new ToolValidationError({
          message: 'trigger must be {type:command|error_signature|file_glob, ...}',
        }),
      );
    }
    return ok({
      layer: i['layer'] as MemoryLayer,
      kind: i['kind'] as MemoryKind,
      content: contentVal,
      ...(i['detail'] !== undefined ? { detail: i['detail'] as string } : {}),
      ...(i['confidence'] !== undefined ? { confidence: i['confidence'] as number } : {}),
      ...(i['scope'] !== undefined ? { scope: i['scope'] as MemoryScope } : {}),
      ...(i['tags'] !== undefined ? { tags: i['tags'] as string[] } : {}),
      ...(trigger !== undefined ? { trigger } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<MemoryWriteToolOutput>> {
    const svc = getMemoryService(ctx);
    if (!svc) return err(new ToolValidationError({ message: 'memory service not available' }));
    // P0：以 runtime 注入的 projectKey/userId 为默认 scope；input.scope 可显式覆盖。
    //   否则模型用 memory_write 写的 longterm 条目只有 sessionId → 后续召回不可见。
    const scope: MemoryScope = {
      ...(ctx.memoryScope ?? {}),
      sessionId: ctx.sessionId,
      ...(input.scope ?? {}),
    };
    const r = await svc.write({
      layer: input.layer,
      kind: input.kind,
      content: input.content,
      scope,
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
      ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
      ...(input.tags !== undefined ? { tags: input.tags } : {}),
      ...(input.trigger !== undefined ? { trigger: input.trigger } : {}),
      source: { type: 'user_explicit', messageId: `msg_${ctx.toolCallId}` as never },
    });
    if (!r.ok) {
      return err(r.error) as Result<MemoryWriteToolOutput>;
    }
    return ok({
      action: r.value.action,
      entryId: r.value.entry.id,
    });
  },
};

/**
 * 兼容部分网关把标量包成 `{"$text": "..."}` 的形态（真实日志：memory_list 因此崩在
 *   `t.includes is not a function` / `SQLite3 can only bind ...`）。
 */
function unwrapTextEnvelope(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const text = (value as Record<string, unknown>)['$text'];
    if (typeof text === 'string') return text;
  }
  return null;
}

/** 过滤条件：允许单值或数组，逐项校验枚举并去掉重复项；非法值 fail-loud。 */
function normalizeEnumFilter<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
): { ok: true; value?: T[] } | { ok: false; message: string } {
  if (value === undefined || value === null) return { ok: true };
  const list = Array.isArray(value) ? value : [value];
  const out: T[] = [];
  for (const item of list) {
    const text = unwrapTextEnvelope(item);
    if (text === null || !(allowed as readonly string[]).includes(text)) {
      return { ok: false, message: `${field} must be one of: ${allowed.join(' | ')}` };
    }
    if (!out.includes(text as T)) out.push(text as T);
  }
  return { ok: true, value: out };
}

export const memoryListTool: Tool<MemoryListInput, MemoryListOutput> = {
  manifest: makeManifest({
    name: 'memory_list',
    title: 'Memory List',
    description: '按过滤条件列出记忆条目',
    whenToUse: '需要查看已存在的记忆或维护候选区',
    permission: 'read',
    stages: ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['memory'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      properties: {
        layer: { type: 'array' },
        kind: { type: 'array' },
        status: { type: 'array' },
        searchText: { type: 'string' },
        limit: { type: 'number' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    const layer = normalizeEnumFilter(i['layer'], MEMORY_LAYERS, 'layer');
    if (!layer.ok) return err(new ToolValidationError({ message: layer.message }));
    const kind = normalizeEnumFilter(i['kind'], MEMORY_KINDS, 'kind');
    if (!kind.ok) return err(new ToolValidationError({ message: kind.message }));
    const status = normalizeEnumFilter(i['status'], MEMORY_STATUSES, 'status');
    if (!status.ok) return err(new ToolValidationError({ message: status.message }));
    let searchText: string | undefined;
    if (i['searchText'] !== undefined) {
      const text = unwrapTextEnvelope(i['searchText']);
      if (text === null) {
        return err(new ToolValidationError({ message: 'searchText must be a string' }));
      }
      searchText = text;
    }
    if (i['limit'] !== undefined && typeof i['limit'] !== 'number') {
      return err(new ToolValidationError({ message: 'limit must be a number' }));
    }
    return ok({
      ...(layer.value !== undefined ? { layer: layer.value } : {}),
      ...(kind.value !== undefined ? { kind: kind.value } : {}),
      ...(status.value !== undefined ? { status: status.value } : {}),
      ...(searchText !== undefined ? { searchText } : {}),
      ...(typeof i['limit'] === 'number' ? { limit: i['limit'] } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<MemoryListOutput>> {
    const svc = getMemoryService(ctx);
    if (!svc) return err(new ToolValidationError({ message: 'memory service not available' }));
    const entries = await svc.list({
      ...(input.layer ? { layer: input.layer } : {}),
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(input.searchText ? { searchText: input.searchText } : {}),
      ...(input.limit ? { limit: input.limit } : {}),
    });
    return ok({
      count: entries.length,
      entries: entries.map((e) => ({
        id: e.id,
        layer: e.layer,
        kind: e.kind,
        content: e.content,
        status: e.status,
        confidence: e.confidence,
        hitCount: e.hitCount,
        updatedAt: e.updatedAt,
      })),
    });
  },
};

export const memoryUpdateTool: Tool<MemoryUpdateInput, { entryId: MemoryId }> = {
  manifest: makeManifest({
    name: 'memory_update',
    title: 'Memory Update',
    description: '更新记忆条目（content/detail/status/confidence/tags）',
    whenToUse: '需要修订已存在的记忆',
    permission: 'write',
    effects: [{ kind: 'in_process', scope: 'workspace' }],
    stages: ['plan', 'implement', 'verify', 'cleanup'],
    tags: ['memory'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string' },
        content: { type: 'string' },
        detail: { type: 'string' },
        status: { type: 'string' },
        confidence: { type: 'number' },
        tags: { type: 'array' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['id'] !== 'string')
      return err(new ToolValidationError({ message: 'id required' }));
    return ok({
      id: i['id'] as MemoryId,
      ...(i['content'] !== undefined ? { content: i['content'] as string } : {}),
      ...(i['detail'] !== undefined ? { detail: i['detail'] as string } : {}),
      ...(i['status'] !== undefined ? { status: i['status'] as MemoryStatus } : {}),
      ...(i['confidence'] !== undefined ? { confidence: i['confidence'] as number } : {}),
      ...(i['tags'] !== undefined ? { tags: i['tags'] as string[] } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<{ entryId: MemoryId }>> {
    const svc = getMemoryService(ctx);
    if (!svc) return err(new ToolValidationError({ message: 'memory service not available' }));
    const patch: MemoryUpdate = {};
    if (input.content !== undefined) patch.content = input.content;
    if (input.detail !== undefined) patch.detail = input.detail;
    if (input.status !== undefined) patch.status = input.status;
    if (input.confidence !== undefined) patch.confidence = input.confidence;
    if (input.tags !== undefined) patch.tags = input.tags;
    const r = await svc.update(input.id, patch);
    if (!r.ok) return err(r.error) as Result<{ entryId: MemoryId }>;
    return ok({ entryId: r.value.id });
  },
};

export const memoryRemoveTool: Tool<MemoryIdInput, { removed: true }> = {
  manifest: makeManifest({
    name: 'memory_remove',
    title: 'Memory Remove',
    description: '删除记忆条目（不可逆）',
    whenToUse: '用户明确要求删除或确认某条记忆无效',
    permission: 'write',
    effects: [{ kind: 'in_process', scope: 'workspace' }],
    stages: ['verify', 'cleanup'],
    tags: ['memory'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['id'] !== 'string')
      return err(new ToolValidationError({ message: 'id required' }));
    return ok({ id: i['id'] as MemoryId });
  },
  async execute(input, ctx): Promise<Result<{ removed: true }>> {
    const svc = getMemoryService(ctx);
    if (!svc) return err(new ToolValidationError({ message: 'memory service not available' }));
    const r = await svc.remove(input.id);
    if (!r.ok) return err(r.error) as Result<{ removed: true }>;
    return ok({ removed: true });
  },
};

export const memoryPromoteTool: Tool<MemoryIdInput, { entryId: MemoryId }> = {
  manifest: makeManifest({
    name: 'memory_promote',
    title: 'Memory Promote',
    description: '把候选条目（status=candidate）提升为 active',
    whenToUse: '用户在候选待审区批准某条记忆',
    permission: 'read',
    stages: ['verify', 'review', 'cleanup'],
    tags: ['memory'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['id'] !== 'string')
      return err(new ToolValidationError({ message: 'id required' }));
    return ok({ id: i['id'] as MemoryId });
  },
  async execute(input, ctx): Promise<Result<{ entryId: MemoryId }>> {
    const svc = getMemoryService(ctx);
    if (!svc) return err(new ToolValidationError({ message: 'memory service not available' }));
    const r = await svc.promote(input.id);
    if (!r.ok) return err(r.error) as Result<{ entryId: MemoryId }>;
    return ok({ entryId: r.value.id });
  },
};

export const memoryRejectTool: Tool<MemoryIdInput, { entryId: MemoryId }> = {
  manifest: makeManifest({
    name: 'memory_reject',
    title: 'Memory Reject',
    description: '拒收候选条目（status=candidate → rejected；同语义不再重复提议）',
    whenToUse: '用户在候选待审区否决某条记忆',
    permission: 'read',
    stages: ['verify', 'review', 'cleanup'],
    tags: ['memory'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['id'] !== 'string')
      return err(new ToolValidationError({ message: 'id required' }));
    return ok({ id: i['id'] as MemoryId });
  },
  async execute(input, ctx): Promise<Result<{ entryId: MemoryId }>> {
    const svc = getMemoryService(ctx);
    if (!svc) return err(new ToolValidationError({ message: 'memory service not available' }));
    const r = await svc.reject(input.id);
    if (!r.ok) return err(r.error) as Result<{ entryId: MemoryId }>;
    return ok({ entryId: r.value.id });
  },
};

export const memoryPinTool: Tool<MemoryIdInput, { entryId: MemoryId }> = {
  manifest: makeManifest({
    name: 'memory_pin',
    title: 'Memory Pin',
    description: '把条目标记为 pinned（注入时无条件保留，受硬上限约束）',
    whenToUse: '用户希望某条记忆永远生效',
    permission: 'read',
    stages: ['verify', 'review', 'cleanup'],
    tags: ['memory'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['id'] !== 'string')
      return err(new ToolValidationError({ message: 'id required' }));
    return ok({ id: i['id'] as MemoryId });
  },
  async execute(input, ctx): Promise<Result<{ entryId: MemoryId }>> {
    const svc = getMemoryService(ctx);
    if (!svc) return err(new ToolValidationError({ message: 'memory service not available' }));
    const r = await svc.pin(input.id);
    if (!r.ok) return err(r.error) as Result<{ entryId: MemoryId }>;
    return ok({ entryId: r.value.id });
  },
};

export const memoryArchiveTool: Tool<MemoryIdInput, { entryId: MemoryId }> = {
  manifest: makeManifest({
    name: 'memory_archive',
    title: 'Memory Archive',
    description: '把条目转 archived（不再注入；可恢复）',
    whenToUse: '记忆不再相关但想保留历史',
    permission: 'write',
    effects: [{ kind: 'in_process', scope: 'workspace' }],
    stages: ['cleanup'],
    tags: ['memory'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['id'] !== 'string')
      return err(new ToolValidationError({ message: 'id required' }));
    return ok({ id: i['id'] as MemoryId });
  },
  async execute(input, ctx): Promise<Result<{ entryId: MemoryId }>> {
    const svc = getMemoryService(ctx);
    if (!svc) return err(new ToolValidationError({ message: 'memory service not available' }));
    const r = await svc.archive(input.id);
    if (!r.ok) return err(r.error) as Result<{ entryId: MemoryId }>;
    return ok({ entryId: r.value.id });
  },
};

// ─── P3：反馈 / 为什么注入 ───────────────────────────
export interface MemoryFeedbackToolInput {
  id: string;
  signal: 'useful' | 'not_useful';
  note?: string;
}

export const memoryFeedbackTool: Tool<
  MemoryFeedbackToolInput,
  { entryId: MemoryId; utility: number; confidence: number; status: string }
> = {
  manifest: makeManifest({
    name: 'memory_feedback',
    title: 'Memory Feedback',
    description: '记录一条记忆是否有用（仅在用户明确认可 / 否定时调用，不要自行猜测）',
    whenToUse: '用户明确说「这条对」「以后就这样」或「这条不对」时',
    permission: 'write',
    // 与其它 memory_* 同型：走内存/DB 服务，不触碰工作区文件系统。
    //   缺这条声明时 Guard 走「猜 args 键名」路径 → 解析不出路径 →
    //   unknownSemantics → 风险被判为 high（比兄弟工具更严，不合理）。
    effects: [{ kind: 'in_process', scope: 'workspace' }],
    stages: ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['memory'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        signal: { type: 'string', enum: ['useful', 'not_useful'] },
        note: { type: 'string' },
      },
      required: ['id', 'signal'],
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['id'] !== 'string' || i['id'].length === 0) {
      return err(new ToolValidationError({ message: 'id is required' }));
    }
    if (i['signal'] !== 'useful' && i['signal'] !== 'not_useful') {
      return err(new ToolValidationError({ message: 'signal must be useful | not_useful' }));
    }
    return ok({
      id: i['id'],
      signal: i['signal'],
      ...(typeof i['note'] === 'string' ? { note: i['note'] } : {}),
    });
  },
  async execute(input, ctx) {
    const svc = getMemoryService(ctx);
    if (!svc?.feedback) {
      return err(new ToolValidationError({ message: 'memory feedback not available' }));
    }
    const r = await svc.feedback(
      {
        id: input.id as MemoryId,
        signal: input.signal,
        source: 'model',
        ...(input.note ? { note: input.note } : {}),
      },
      ctx.sessionId,
    );
    if (!r.ok) return err(r.error);
    return ok({
      entryId: r.value.id,
      utility: r.value.utility ?? 0.5,
      confidence: r.value.confidence,
      status: r.value.status,
    });
  },
};

export interface MemoryWhyToolInput {
  id: string;
}

export const memoryWhyTool: Tool<
  MemoryWhyToolInput,
  { entryId: MemoryId; exposures: MemoryExposureView[] }
> = {
  manifest: makeManifest({
    name: 'memory_why',
    title: 'Memory Why',
    description: '解释一条记忆最近为什么被注入（曝光记录 / 通道贡献 / 是否真的注入）',
    whenToUse: '用户问「你怎么知道这个」「为什么带上这条记忆」时',
    permission: 'read',
    stages: ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['memory'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['id'] !== 'string' || i['id'].length === 0) {
      return err(new ToolValidationError({ message: 'id is required' }));
    }
    return ok({ id: i['id'] });
  },
  async execute(input, ctx) {
    const svc = getMemoryService(ctx);
    if (!svc?.why) {
      return ok({ entryId: input.id as MemoryId, exposures: [] });
    }
    return ok({
      entryId: input.id as MemoryId,
      exposures: svc.why(input.id as MemoryId),
    });
  },
};

// ─── 4. 集合 ────────────────────────────────────────
export const MEMORY_TOOL_NAMES = [
  'memory_recall',
  'memory_write',
  'memory_list',
  'memory_update',
  'memory_remove',
  'memory_promote',
  'memory_reject',
  'memory_pin',
  'memory_archive',
  'memory_feedback',
  'memory_why',
] as const;

// P1-8：memory_* 全部硬依赖 ctx.services.memory（未装配时工具内部会抛错），
//   在集合装配处统一声明 → 选择阶段裁剪 + 执行前 fail-fast。
export const ALL_MEMORY_TOOLS: readonly Tool[] = [
  memoryRecallTool,
  memoryWriteTool,
  memoryListTool,
  memoryUpdateTool,
  memoryRemoveTool,
  memoryPromoteTool,
  memoryRejectTool,
  memoryPinTool,
  memoryArchiveTool,
  memoryFeedbackTool,
  memoryWhyTool,
].map((t) => withRequiredCapabilities(t, 'memory'));

export type { ToolCallId };

// P4：解析 trigger 输入。undefined = 未提供；null = 非法
function firstNonEmptyString(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  }
  return null;
}

function parseTriggerInput(value: unknown): MemoryTrigger | undefined | null {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object') return null;
  const v = value as {
    type?: unknown;
    command?: unknown;
    cmd?: unknown;
    pattern?: unknown;
    glob?: unknown;
    value?: unknown;
  };
  // 模型常把字段名写成同义形态（真实日志：file_glob 用了 pattern）。
  //   这里按「主字段 → 别名」顺序取第一个非空字符串，避免整次写入被 schema 卡死。
  if (v.type === 'command') {
    const command = firstNonEmptyString(v.command, v.cmd, v.value);
    return command ? { type: 'command', command } : null;
  }
  if (v.type === 'error_signature') {
    const pattern = firstNonEmptyString(v.pattern, v.value);
    return pattern ? { type: 'error_signature', pattern } : null;
  }
  if (v.type === 'file_glob') {
    const glob = firstNonEmptyString(v.glob, v.pattern, v.value);
    return glob ? { type: 'file_glob', glob } : null;
  }
  return null;
}
