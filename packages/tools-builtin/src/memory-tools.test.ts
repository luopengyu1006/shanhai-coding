// SPEC §7.8 / §19 M3-18 — memory_* 工具集单测
//   覆盖：
//     1. 11 个 memory_* 工具全部注册到 ALL_MEMORY_TOOLS
//     2. validate：合法输入返回 ok；缺失字段返回 err
//     3. execute：service 不存在时返回 err；service 存在时正常返回结果

import type {
  MemoryEntry,
  MemoryFilter,
  MemoryId,
  MemoryInjection,
  MemoryInjectionLike,
  MemoryQuery,
  MemoryScope,
  MemoryServiceHandle,
  MemoryUpdate,
  MemoryWriteInput,
  MemoryWriteResultLike,
  Result,
  Tool,
} from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  ALL_MEMORY_TOOLS,
  getMemoryService,
  MEMORY_TOOL_NAMES,
  memoryArchiveTool,
  memoryFeedbackTool,
  memoryListTool,
  memoryPinTool,
  memoryPromoteTool,
  memoryRecallTool,
  memoryRejectTool,
  memoryRemoveTool,
  memoryUpdateTool,
  memoryWhyTool,
  memoryWriteTool,
} from './memory-tools.ts';

const NOW = '2026-09-23T12:00:00.000Z';
const id = (s: string): MemoryId => s as MemoryId;

function mkEntry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id: overrides.id ?? id('mem_test'),
    layer: 'longterm',
    kind: 'user_preference',
    content: 'use pnpm',
    scope: {},
    status: 'active',
    confidence: 0.9,
    hitCount: 0,
    lastHitAt: null,
    createdAt: NOW as never,
    updatedAt: NOW as never,
    source: { type: 'user_explicit', messageId: 'm' as never },
    supersedes: null,
    embeddingKey: null,
    tags: [],
    ...overrides,
  };
}

class StubMemoryService implements MemoryServiceHandle {
  entries: MemoryEntry[] = [];
  writes: MemoryWriteInput[] = [];
  recalls: MemoryQuery[] = [];
  updates: Array<{ id: MemoryId; patch: MemoryUpdate }> = [];
  removes: MemoryId[] = [];
  feedbacks: Array<{ id: MemoryId; signal: 'useful' | 'not_useful' }> = [];
  whyCalls: MemoryId[] = [];
  async recall(q: MemoryQuery): Promise<MemoryInjectionLike> {
    this.recalls.push(q);
    const injection: MemoryInjection = {
      entries: this.entries,
      tokens: 100,
      renderedBlock: '<memory></memory>',
      omittedCount: 0,
    };
    return injection;
  }
  async write(input: MemoryWriteInput): Promise<Result<MemoryWriteResultLike, Error>> {
    this.writes.push(input);
    const entry = mkEntry({
      id: id('mem_new'),
      content: input.content,
      kind: input.kind,
      layer: input.layer,
    });
    this.entries.push(entry);
    return { ok: true, value: { entry, action: 'created' } };
  }
  async list(_filter?: MemoryFilter): Promise<MemoryEntry[]> {
    return this.entries;
  }
  async getById(mid: MemoryId): Promise<MemoryEntry | null> {
    return this.entries.find((e) => e.id === mid) ?? null;
  }
  async update(mid: MemoryId, patch: MemoryUpdate): Promise<Result<MemoryEntry, Error>> {
    this.updates.push({ id: mid, patch });
    const existing = await this.getById(mid);
    if (!existing) return { ok: false, error: new Error('not found') };
    return { ok: true, value: existing };
  }
  async remove(mid: MemoryId): Promise<Result<true, Error>> {
    this.removes.push(mid);
    this.entries = this.entries.filter((e) => e.id !== mid);
    return { ok: true, value: true };
  }
  async promote(mid: MemoryId): Promise<Result<MemoryEntry, Error>> {
    const e = await this.getById(mid);
    if (!e) return { ok: false, error: new Error('not found') };
    return { ok: true, value: { ...e, status: 'active' } };
  }
  async reject(mid: MemoryId): Promise<Result<MemoryEntry, Error>> {
    const e = await this.getById(mid);
    if (!e) return { ok: false, error: new Error('not found') };
    return { ok: true, value: { ...e, status: 'rejected' } };
  }
  async archive(mid: MemoryId): Promise<Result<MemoryEntry, Error>> {
    const e = await this.getById(mid);
    if (!e) return { ok: false, error: new Error('not found') };
    return { ok: true, value: { ...e, status: 'archived' } };
  }
  async pin(mid: MemoryId): Promise<Result<MemoryEntry, Error>> {
    const e = await this.getById(mid);
    if (!e) return { ok: false, error: new Error('not found') };
    return { ok: true, value: { ...e, status: 'pinned' } };
  }
  async feedback(input: {
    id: MemoryId;
    signal: 'useful' | 'not_useful';
    note?: string;
    source?: 'user' | 'model';
  }): Promise<Result<MemoryEntry, Error>> {
    this.feedbacks.push({ id: input.id, signal: input.signal });
    const e = await this.getById(input.id);
    if (!e) return { ok: false, error: new Error('not found') };
    return { ok: true, value: { ...e, utility: input.signal === 'useful' ? 0.7 : 0.3 } };
  }
  why(mid: MemoryId): import('@shanhai/contracts').MemoryExposureView[] {
    this.whyCalls.push(mid);
    return [];
  }
}

function mkCtx(
  svc: MemoryServiceHandle | null | undefined,
  memoryScope?: MemoryScope,
): {
  services: { memory: MemoryServiceHandle | null | undefined };
  sessionId: MemoryScope['sessionId'];
  toolCallId: string;
  memoryScope?: MemoryScope;
} {
  return {
    services: { memory: svc },
    sessionId: 'sess_test' as never,
    toolCallId: 'tc_test',
    ...(memoryScope ? { memoryScope } : {}),
  };
}

describe('ALL_MEMORY_TOOLS registry', () => {
  it('contains all expected tool names', () => {
    const names = ALL_MEMORY_TOOLS.map((t: Tool) => t.manifest.name);
    expect(MEMORY_TOOL_NAMES).toHaveLength(11);
    for (const n of MEMORY_TOOL_NAMES) {
      expect(names).toContain(n);
    }
  });

  it('each tool has required manifest fields', () => {
    for (const t of ALL_MEMORY_TOOLS) {
      expect(t.manifest.name).toBeTruthy();
      expect(t.manifest.title).toBeTruthy();
      expect(t.manifest.description).toBeTruthy();
      expect(typeof t.validate).toBe('function');
      expect(typeof t.execute).toBe('function');
    }
  });
});

describe('getMemoryService', () => {
  it('returns null when memory service is missing / not an object', () => {
    expect(
      getMemoryService({ services: { memory: undefined as unknown as MemoryServiceHandle } }),
    ).toBeNull();
    expect(
      getMemoryService({ services: { memory: null as unknown as MemoryServiceHandle } }),
    ).toBeNull();
  });

  it('returns the handle when service is present', () => {
    const svc = new StubMemoryService();
    expect(getMemoryService(mkCtx(svc) as never)).toBe(svc);
  });
});

describe('memoryRecallTool', () => {
  it('validate: empty input → err', () => {
    const r = memoryRecallTool.validate({});
    expect(r.ok).toBe(false);
  });

  it('validate: text required', () => {
    const r = memoryRecallTool.validate({ layer: ['longterm'] });
    expect(r.ok).toBe(false);
  });

  it('validate: text only → ok', () => {
    const r = memoryRecallTool.validate({ text: 'pnpm' });
    expect(r.ok).toBe(true);
  });

  it('execute: no service → err', async () => {
    const r = await memoryRecallTool.execute({ text: 'x' }, mkCtx(null) as never);
    expect(r.ok).toBe(false);
  });

  it('execute: invokes svc.recall', async () => {
    const svc = new StubMemoryService();
    const r = await memoryRecallTool.execute({ text: 'pnpm', limit: 5 }, mkCtx(svc) as never);
    expect(r.ok).toBe(true);
    expect(svc.recalls).toHaveLength(1);
    expect(svc.recalls[0]?.text).toBe('pnpm');
    expect(svc.recalls[0]?.limit).toBe(5);
  });

  it('execute: P0 修复 — ctx.memoryScope 合入 recall scope（否则 longterm/project 召回为空）', async () => {
    const svc = new StubMemoryService();
    const ctx = mkCtx(svc, { projectKey: 'proj-1', userId: 'user-1' });
    await memoryRecallTool.execute({ text: 'pnpm' }, ctx as never);
    expect(svc.recalls[0]?.scope.projectKey).toBe('proj-1');
    expect(svc.recalls[0]?.scope.userId).toBe('user-1');
    expect(svc.recalls[0]?.scope.sessionId).toBe('sess_test');
  });
});

describe('memoryWriteTool', () => {
  it('validate: missing layer → err', () => {
    const r = memoryWriteTool.validate({ kind: 'user_preference', content: 'x' });
    expect(r.ok).toBe(false);
  });

  it('validate: empty content → err', () => {
    const r = memoryWriteTool.validate({ layer: 'longterm', kind: 'user_preference', content: '' });
    expect(r.ok).toBe(false);
  });

  it('validate: > 300 chars → err', () => {
    const r = memoryWriteTool.validate({
      layer: 'longterm',
      kind: 'user_preference',
      content: 'x'.repeat(301),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/put the full text in detail/);
  });

  it('validate: non-string tags → err', () => {
    const r = memoryWriteTool.validate({
      layer: 'longterm',
      kind: 'user_preference',
      content: 'use pnpm',
      tags: [{ $text: 'user' }],
    });
    expect(r.ok).toBe(false);
  });

  it('validate: ok', () => {
    const r = memoryWriteTool.validate({
      layer: 'longterm',
      kind: 'user_preference',
      content: 'use pnpm',
    });
    expect(r.ok).toBe(true);
  });

  it('validate: trigger 合法时透传，非法时拒绝（P4）', () => {
    const okTrigger = memoryWriteTool.validate({
      layer: 'longterm',
      kind: 'workflow',
      content: '跑测试前先编译',
      trigger: { type: 'command', command: 'pnpm test' },
    });
    expect(okTrigger.ok).toBe(true);
    if (okTrigger.ok) {
      expect(okTrigger.value.trigger).toEqual({ type: 'command', command: 'pnpm test' });
    }

    const bad = memoryWriteTool.validate({
      layer: 'longterm',
      kind: 'workflow',
      content: 'x',
      trigger: { type: 'command' },
    });
    expect(bad.ok).toBe(false);
  });

  it('validate: trigger 同义字段名（file_glob.pattern / error_signature.value / command.cmd）', () => {
    const glob = memoryWriteTool.validate({
      layer: 'project',
      kind: 'pitfall',
      content: 'WAL 模式下不要直接复制 sqlite 文件',
      trigger: { type: 'file_glob', pattern: '*.sqlite3' },
    });
    expect(glob.ok).toBe(true);
    if (glob.ok) expect(glob.value.trigger).toEqual({ type: 'file_glob', glob: '*.sqlite3' });

    const signature = memoryWriteTool.validate({
      layer: 'project',
      kind: 'pitfall',
      content: '看到 ENOENT 先检查父目录',
      trigger: { type: 'error_signature', value: 'ENOENT' },
    });
    expect(signature.ok).toBe(true);
    if (signature.ok) {
      expect(signature.value.trigger).toEqual({ type: 'error_signature', pattern: 'ENOENT' });
    }

    const cmd = memoryWriteTool.validate({
      layer: 'longterm',
      kind: 'workflow',
      content: '跑测试前先编译',
      trigger: { type: 'command', cmd: 'pnpm build' },
    });
    expect(cmd.ok).toBe(true);
    if (cmd.ok) expect(cmd.value.trigger).toEqual({ type: 'command', command: 'pnpm build' });
  });

  it('validate: recovers cumulative __raw args', () => {
    const args = { layer: 'longterm', kind: 'user_preference', content: '用户有两个孩子' };
    // 模拟流式累积快照：最后一个完整 JSON 对象才是有效参数
    const raw = `{"layer":"longterm"${JSON.stringify(args)}`;
    const r = memoryWriteTool.validate({ __raw: raw });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.content).toBe('用户有两个孩子');
  });

  it('validate: takes the last object when snapshots are concatenated', () => {
    // 真实日志形态：多个完整快照首尾拼接，只有最后一个对象字段齐全
    const raw =
      '{"layer":"longterm"}{"layer":"longterm","kind":"api_contract"}' +
      '{"layer":"longterm","kind":"user_preference","content":"用户有两个孩子"}';
    const r = memoryWriteTool.validate({ __raw: raw });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.kind).toBe('user_preference');
      expect(r.value.content).toBe('用户有两个孩子');
    }
  });

  it('execute: invokes svc.write with proper scope', async () => {
    const svc = new StubMemoryService();
    const r = await memoryWriteTool.execute(
      { layer: 'longterm', kind: 'user_preference', content: 'use pnpm' },
      mkCtx(svc) as never,
    );
    expect(r.ok).toBe(true);
    expect(svc.writes).toHaveLength(1);
    expect(svc.writes[0]?.content).toBe('use pnpm');
    expect(svc.writes[0]?.scope.sessionId).toBeDefined();
  });
});

describe('memoryListTool', () => {
  it('validate: empty → ok', () => {
    expect(memoryListTool.validate({}).ok).toBe(true);
  });

  it('validate: 剥 `$text` 包装并按枚举校验（真实日志形态）', () => {
    const r = memoryListTool.validate({
      layer: [{ $text: 'project' }, { $text: 'longterm' }],
      kind: [{ $text: 'user_preference' }],
      status: ['active'],
      searchText: 'name',
      limit: 20,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.layer).toEqual(['project', 'longterm']);
      expect(r.value.kind).toEqual(['user_preference']);
      expect(r.value.status).toEqual(['active']);
    }
  });

  it('validate: 单值字符串按数组处理', () => {
    const r = memoryListTool.validate({ layer: 'project', kind: 'pitfall' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.layer).toEqual(['project']);
      expect(r.value.kind).toEqual(['pitfall']);
    }
  });

  it('validate: 非法枚举 / 非法 limit → fail-loud（不再崩在 SQLite bind）', () => {
    expect(memoryListTool.validate({ layer: ['nope'] }).ok).toBe(false);
    expect(memoryListTool.validate({ kind: [{ foo: 'bar' }] }).ok).toBe(false);
    expect(memoryListTool.validate({ limit: { $text: '20' } }).ok).toBe(false);
    expect(memoryListTool.validate({ searchText: { $text: 1 } }).ok).toBe(false);
  });

  it('execute: returns count + entries', () => {
    const svc = new StubMemoryService();
    svc.entries = [mkEntry({ id: id('e1') }), mkEntry({ id: id('e2') })];
    const r = memoryListTool.execute({}, mkCtx(svc) as never);
    return r.then((out: Result<{ count: number; entries: unknown[] }, Error>) => {
      expect(out.ok).toBe(true);
      if (out.ok) expect(out.value.count).toBe(2);
    });
  });
});

describe('memoryUpdateTool', () => {
  it('validate: missing id → err', () => {
    expect(memoryUpdateTool.validate({ content: 'x' }).ok).toBe(false);
  });

  it('execute: invokes svc.update', async () => {
    const svc = new StubMemoryService();
    svc.entries = [mkEntry({ id: id('e1') })];
    const r = await memoryUpdateTool.execute(
      { id: id('e1'), content: 'updated content' },
      mkCtx(svc) as never,
    );
    expect(r.ok).toBe(true);
    expect(svc.updates).toHaveLength(1);
  });
});

describe('memoryRemoveTool', () => {
  it('execute: invokes svc.remove', async () => {
    const svc = new StubMemoryService();
    svc.entries = [mkEntry({ id: id('e1') })];
    const r = await memoryRemoveTool.execute({ id: id('e1') }, mkCtx(svc) as never);
    expect(r.ok).toBe(true);
    expect(svc.removes).toContain(id('e1'));
  });
});

describe('memoryPromoteTool / memoryRejectTool / memoryPinTool / memoryArchiveTool', () => {
  it('promote', async () => {
    const svc = new StubMemoryService();
    svc.entries = [mkEntry({ id: id('e1'), status: 'candidate' })];
    const r = await memoryPromoteTool.execute({ id: id('e1') }, mkCtx(svc) as never);
    expect(r.ok).toBe(true);
  });

  it('reject', async () => {
    const svc = new StubMemoryService();
    svc.entries = [mkEntry({ id: id('e1') })];
    const r = await memoryRejectTool.execute({ id: id('e1') }, mkCtx(svc) as never);
    expect(r.ok).toBe(true);
  });

  it('pin', async () => {
    const svc = new StubMemoryService();
    svc.entries = [mkEntry({ id: id('e1') })];
    const r = await memoryPinTool.execute({ id: id('e1') }, mkCtx(svc) as never);
    expect(r.ok).toBe(true);
  });

  it('archive', async () => {
    const svc = new StubMemoryService();
    svc.entries = [mkEntry({ id: id('e1') })];
    const r = await memoryArchiveTool.execute({ id: id('e1') }, mkCtx(svc) as never);
    expect(r.ok).toBe(true);
  });
});

describe('memoryFeedbackTool / memoryWhyTool（P3）', () => {
  it('feedback: 校验 signal', () => {
    expect(memoryFeedbackTool.validate({ id: 'e1', signal: 'useful' }).ok).toBe(true);
    expect(memoryFeedbackTool.validate({ id: 'e1', signal: 'bad' } as never).ok).toBe(false);
    expect(memoryFeedbackTool.validate({ signal: 'useful' } as never).ok).toBe(false);
  });

  it('feedback: 调 svc.feedback 并返回 utility', async () => {
    const svc = new StubMemoryService();
    svc.entries = [mkEntry({ id: id('e1') })];
    const r = await memoryFeedbackTool.execute({ id: 'e1', signal: 'useful' }, mkCtx(svc) as never);
    expect(r.ok).toBe(true);
    expect(svc.feedbacks).toEqual([{ id: 'e1', signal: 'useful' }]);
    if (r.ok) expect(r.value.utility).toBe(0.7);
  });

  it('why: 调 svc.why 并返回曝光列表', async () => {
    const svc = new StubMemoryService();
    const r = await memoryWhyTool.execute({ id: 'e1' }, mkCtx(svc) as never);
    expect(r.ok).toBe(true);
    expect(svc.whyCalls).toEqual(['e1']);
    if (r.ok) expect(r.value.exposures).toEqual([]);
  });
});
