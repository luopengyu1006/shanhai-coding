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
//   本文件用轻量接口 MemoryServiceHandle，避免直接依赖 @shanhai/kernel 形成循环。

import {
  err,
  type IsoTimestamp,
  type MemoryEntry,
  type MemoryFilter,
  type MemoryId,
  type MemoryKind,
  type MemoryLayer,
  type MemoryQuery,
  type MemoryScope,
  type MemoryStatus,
  type MemoryUpdate,
  type MemoryWriteInput,
  ok,
  type Result,
  type Tool,
  type ToolCallId,
  ToolValidationError,
} from '@shanhai/contracts';
import { makeManifest } from './manifest.ts';

// ─── 1. MemoryServiceHandle 接口（避免循环依赖）─────
export interface MemoryWriteResultLike {
  entry: MemoryEntry;
  action: 'created' | 'updated';
  previousId?: MemoryId;
}

export interface MemoryInjectionLike {
  entries: MemoryEntry[];
  renderedBlock: string;
  omittedCount: number;
}

export interface MemoryServiceHandle {
  recall(q: MemoryQuery): Promise<MemoryInjectionLike>;
  write(input: MemoryWriteInput): Promise<Result<MemoryWriteResultLike, Error>>;
  list(filter?: MemoryFilter): MemoryEntry[];
  getById(id: MemoryId): MemoryEntry | null;
  update(id: MemoryId, patch: MemoryUpdate): Promise<Result<MemoryEntry, Error>>;
  remove(id: MemoryId): Promise<Result<true, Error>>;
  promote(id: MemoryId): Promise<Result<MemoryEntry, Error>>;
  reject(id: MemoryId): Promise<Result<MemoryEntry, Error>>;
  archive(id: MemoryId): Promise<Result<MemoryEntry, Error>>;
  pin(id: MemoryId): Promise<Result<MemoryEntry, Error>>;
  reflect?(candidates: MemoryWriteInput[], scope: MemoryScope): Promise<MemoryEntry[]>;
}

export function getMemoryService(ctx: {
  services: { memory: unknown };
}): MemoryServiceHandle | null {
  const svc = ctx.services.memory;
  if (svc && typeof svc === 'object' && 'write' in svc && 'list' in svc) {
    return svc as MemoryServiceHandle;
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
    const scope: MemoryScope = { sessionId: ctx.sessionId };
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
    description: '写入长期记忆；自动去重 + 冲突消解（§7.6）',
    whenToUse: '用户明确指令/纠正，或模型抽取稳定事实时',
    whenNotToUse: '临时结论请用 scratchpad_write',
    permission: 'write',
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
        content: { type: 'string' },
        detail: { type: 'string' },
        confidence: { type: 'number' },
        scope: { type: 'object' },
        tags: { type: 'array' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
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
      return err(new ToolValidationError({ message: 'content exceeds 300 chars' }));
    return ok({
      layer: i['layer'] as MemoryLayer,
      kind: i['kind'] as MemoryKind,
      content: contentVal,
      ...(i['detail'] !== undefined ? { detail: i['detail'] as string } : {}),
      ...(i['confidence'] !== undefined ? { confidence: i['confidence'] as number } : {}),
      ...(i['scope'] !== undefined ? { scope: i['scope'] as MemoryScope } : {}),
      ...(i['tags'] !== undefined ? { tags: i['tags'] as string[] } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<MemoryWriteToolOutput>> {
    const svc = getMemoryService(ctx);
    if (!svc) return err(new ToolValidationError({ message: 'memory service not available' }));
    const scope: MemoryScope = {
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
    return ok({
      ...(i['layer'] !== undefined ? { layer: i['layer'] as MemoryLayer[] } : {}),
      ...(i['kind'] !== undefined ? { kind: i['kind'] as MemoryKind[] } : {}),
      ...(i['status'] !== undefined ? { status: i['status'] as MemoryStatus[] } : {}),
      ...(i['searchText'] !== undefined ? { searchText: i['searchText'] as string } : {}),
      ...(i['limit'] !== undefined ? { limit: i['limit'] as number } : {}),
    });
  },
  execute(input, ctx): Promise<Result<MemoryListOutput>> {
    const svc = getMemoryService(ctx);
    if (!svc)
      return Promise.resolve(
        err(new ToolValidationError({ message: 'memory service not available' })),
      );
    const entries = svc.list({
      ...(input.layer ? { layer: input.layer } : {}),
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(input.searchText ? { searchText: input.searchText } : {}),
      ...(input.limit ? { limit: input.limit } : {}),
    });
    return Promise.resolve(
      ok({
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
      }),
    );
  },
};

export const memoryUpdateTool: Tool<MemoryUpdateInput, { entryId: MemoryId }> = {
  manifest: makeManifest({
    name: 'memory_update',
    title: 'Memory Update',
    description: '更新记忆条目（content/detail/status/confidence/tags）',
    whenToUse: '需要修订已存在的记忆',
    permission: 'write',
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
] as const;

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
];

export type { ToolCallId };
