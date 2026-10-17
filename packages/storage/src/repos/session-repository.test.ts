import type { ProjectKeyId } from '@shanhai/contracts';
import { asProjectKeyId, asProviderId, asSessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { closeDb, openDb } from './../db/connection.ts';
import { runMigrations } from './../db/migration-runner.ts';
import { EventStore } from './event-store.ts';
import { SessionRepository } from './session-repository.ts';

// §19 M5-09 / ADR-0046：history 相关 repo 方法（listSummaries / setTags /
//   setArchived / exportEventsJson）单测覆盖；create / getById / list 在
//   既有调用点（orchestrator 等）已有覆盖，本卡不重复。

const BUDGET = {
  maxTokensPerRun: null,
  maxCostUsdPerRun: null,
  maxTokensPerSession: null,
  maxCostUsdPerSession: null,
  maxToolCallsPerRun: null,
  maxWallClockMsPerRun: null,
  onExceed: 'warn' as const,
};

function setup() {
  const db = openDb({ readonly: false, filePath: ':memory:' });
  runMigrations(db);
  const repo = new SessionRepository(db);
  return { db, repo };
}

function mkSession(
  repo: SessionRepository,
  id: string,
  opts: {
    title?: string;
    projectKey?: ProjectKeyId;
    parentSessionId?: ReturnType<typeof asSessionId> | null;
  } = {},
) {
  repo.create({
    id: asSessionId(id),
    workspaceRoot: '/tmp',
    projectKey: opts.projectKey ?? asProjectKeyId('default'),
    profileId: asProviderId('default'),
    budget: BUDGET,
    ...(opts.title ? { title: opts.title } : {}),
    ...(opts.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
  });
}

describe('SessionRepository — M5-09 history methods', () => {
  describe('listSummaries', () => {
    it('excludes archived by default', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1', { title: 'foo' });
        mkSession(repo, 's2', { title: 'bar' });
        repo.setArchived(asSessionId('s2'), true);
        const list = repo.listSummaries();
        expect(list.map((s) => s.id)).toEqual(['s1']);
        expect(list[0]?.title).toBe('foo');
      } finally {
        closeDb(db);
      }
    });

    it('includes archived when includeArchived=true', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1');
        mkSession(repo, 's2');
        repo.setArchived(asSessionId('s2'), true);
        const list = repo.listSummaries({ includeArchived: true });
        expect(list.map((s) => s.id).sort()).toEqual(['s1', 's2']);
        expect(list.find((s) => s.id === 's2')?.status).toBe('archived');
      } finally {
        closeDb(db);
      }
    });

    it('filters by projectKey', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1', { projectKey: asProjectKeyId('A') });
        mkSession(repo, 's2', { projectKey: asProjectKeyId('B') });
        const list = repo.listSummaries({ projectKey: asProjectKeyId('A') });
        expect(list.map((s) => s.id)).toEqual(['s1']);
      } finally {
        closeDb(db);
      }
    });

    it('filters by titleContains (LIKE)', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1', { title: 'auth flow' });
        mkSession(repo, 's2', { title: 'billing refactor' });
        mkSession(repo, 's3', { title: 'random' });
        const list = repo.listSummaries({ titleContains: 'auth' });
        expect(list.map((s) => s.id)).toEqual(['s1']);
      } finally {
        closeDb(db);
      }
    });

    it('respects limit', () => {
      const { db, repo } = setup();
      try {
        for (let i = 0; i < 5; i++) mkSession(repo, `s${i}`);
        const list = repo.listSummaries({ limit: 3 });
        expect(list).toHaveLength(3);
      } finally {
        closeDb(db);
      }
    });

    it('returns summary fields (no events payload, only meta)', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1', { title: 'x' });
        const list = repo.listSummaries();
        const s = list[0];
        expect(s).toBeTruthy();
        expect(s).toMatchObject({
          id: 's1',
          title: 'x',
          projectKey: asProjectKeyId('default'),
          status: 'idle',
          tags: [],
          parentSessionId: null,
        });
        expect(s).toHaveProperty('createdAt');
        expect(s).toHaveProperty('updatedAt');
      } finally {
        closeDb(db);
      }
    });
  });

  describe('setTags', () => {
    it('writes tags, dedupes + sorts + trims', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1');
        const result = repo.setTags(asSessionId('s1'), ['  foo  ', 'bar', 'foo', '', 'baz']);
        expect(result).toEqual(['bar', 'baz', 'foo']);
        const got = repo.getById(asSessionId('s1'));
        expect(got?.tags).toEqual(['bar', 'baz', 'foo']);
      } finally {
        closeDb(db);
      }
    });

    it('throws when session not found', () => {
      const { db, repo } = setup();
      try {
        expect(() => repo.setTags(asSessionId('missing'), ['x'])).toThrow(/session not found/);
      } finally {
        closeDb(db);
      }
    });

    it('updates updatedAt', async () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1');
        const before = repo.getById(asSessionId('s1'))?.updatedAt;
        // 等 5ms 以确保 ISO 时间戳能反映出差别
        await new Promise<void>((r) => setTimeout(r, 5));
        repo.setTags(asSessionId('s1'), ['x']);
        const after = repo.getById(asSessionId('s1'))?.updatedAt;
        expect(after).not.toBe(before);
      } finally {
        closeDb(db);
      }
    });
  });

  describe('setArchived', () => {
    it('archive flips status to archived', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1');
        repo.setArchived(asSessionId('s1'), true);
        const got = repo.getById(asSessionId('s1'));
        expect(got?.status).toBe('archived');
      } finally {
        closeDb(db);
      }
    });

    it('unarchive flips status back to idle', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1');
        repo.setArchived(asSessionId('s1'), true);
        repo.setArchived(asSessionId('s1'), false);
        const got = repo.getById(asSessionId('s1'));
        expect(got?.status).toBe('idle');
      } finally {
        closeDb(db);
      }
    });

    it('throws when session not found', () => {
      const { db, repo } = setup();
      try {
        expect(() => repo.setArchived(asSessionId('missing'), true)).toThrow(/session not found/);
      } finally {
        closeDb(db);
      }
    });
  });

  describe('deleteOne / deleteMany — §P2-D', () => {
    it('deleteOne: 真实 SQLite DELETE 生效（回归：绕过 normalizeParams 的 $id 绑定 bug）', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1');
        mkSession(repo, 's2');
        expect(repo.deleteOne(asSessionId('s1'))).toBe(1);
        expect(repo.getById(asSessionId('s1'))).toBeNull();
        // 别的行未受影响
        expect(repo.getById(asSessionId('s2'))?.id).toBe('s2');
        // 二次删 → 0 changes
        expect(repo.deleteOne(asSessionId('s1'))).toBe(0);
      } finally {
        closeDb(db);
      }
    });

    it('deleteMany({ids: [...]}): 真删指定 ids；事务原子', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1');
        mkSession(repo, 's2');
        mkSession(repo, 's3');
        const n = repo.deleteMany({ ids: [asSessionId('s1'), asSessionId('s3')] });
        expect(n).toBe(2);
        expect(repo.getById(asSessionId('s1'))).toBeNull();
        expect(repo.getById(asSessionId('s2'))?.id).toBe('s2');
        expect(repo.getById(asSessionId('s3'))).toBeNull();
      } finally {
        closeDb(db);
      }
    });

    it('deleteMany({ids: []}): 视为 0 changes，不抛错', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1');
        const n = repo.deleteMany({ ids: [] });
        expect(n).toBe(0);
        expect(repo.getById(asSessionId('s1'))?.id).toBe('s1');
      } finally {
        closeDb(db);
      }
    });

    it('deleteMany() 默认（无 ids / 无 includeArchived）: 只删非 archived', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1');
        mkSession(repo, 's2');
        repo.setArchived(asSessionId('s2'), true);
        const n = repo.deleteMany({});
        expect(n).toBe(1);
        expect(repo.getById(asSessionId('s1'))).toBeNull();
        expect(repo.getById(asSessionId('s2'))?.id).toBe('s2');
      } finally {
        closeDb(db);
      }
    });

    it('deleteMany({includeArchived:true}): 全删（包括 archived）', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1');
        mkSession(repo, 's2');
        repo.setArchived(asSessionId('s2'), true);
        const n = repo.deleteMany({ includeArchived: true });
        expect(n).toBe(2);
        expect(repo.getById(asSessionId('s1'))).toBeNull();
        expect(repo.getById(asSessionId('s2'))).toBeNull();
      } finally {
        closeDb(db);
      }
    });
  });

  describe('setActiveSkill — §34.4.1 L1.6 / ADR-0068（v1.76）', () => {
    it('写入 skill name → rowToSession 真读到非 null', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1');
        repo.setActiveSkill(asSessionId('s1'), 'code-review');
        const got = repo.getById(asSessionId('s1'));
        expect(got?.activeSkill).toBe('code-review');
      } finally {
        closeDb(db);
      }
    });

    it('name === null → 清空（解激活）', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1');
        repo.setActiveSkill(asSessionId('s1'), 'code-review');
        repo.setActiveSkill(asSessionId('s1'), null);
        const got = repo.getById(asSessionId('s1'));
        expect(got?.activeSkill).toBeNull();
      } finally {
        closeDb(db);
      }
    });

    it('session 不存在 → 抛错（§0.4 显式失败）', () => {
      const { db, repo } = setup();
      try {
        expect(() => repo.setActiveSkill(asSessionId('missing'), 'code-review')).toThrow(
          /session not found/,
        );
      } finally {
        closeDb(db);
      }
    });

    it('updated_at 也被更新（与 setStatus / setTags 一致）', async () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1');
        const before = repo.getById(asSessionId('s1'))?.updatedAt;
        await new Promise((resolve) => setTimeout(resolve, 5));
        repo.setActiveSkill(asSessionId('s1'), 'code-review');
        const after = repo.getById(asSessionId('s1'))?.updatedAt;
        expect(after).not.toBe(before);
      } finally {
        closeDb(db);
      }
    });
  });

  describe('setActiveModel — §19 M5+ / v1.92+ Models-rescue', () => {
    it('写入 modelId → rowToSession 真读到非 null', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1');
        repo.setActiveModel(asSessionId('s1'), 'm-gpt4o');
        const got = repo.getById(asSessionId('s1'));
        expect(got?.activeModelId).toBe('m-gpt4o');
      } finally {
        closeDb(db);
      }
    });

    it('modelId === null → 清空（回退到 models.json.activeModelId 兜底）', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1');
        repo.setActiveModel(asSessionId('s1'), 'm-gpt4o');
        repo.setActiveModel(asSessionId('s1'), null);
        const got = repo.getById(asSessionId('s1'));
        expect(got?.activeModelId).toBeNull();
      } finally {
        closeDb(db);
      }
    });

    it('session 不存在 → 抛错（§0.4 显式失败）', () => {
      const { db, repo } = setup();
      try {
        expect(() => repo.setActiveModel(asSessionId('missing'), 'm-gpt4o')).toThrow(
          /session not found/,
        );
      } finally {
        closeDb(db);
      }
    });

    it('updated_at 也被更新', async () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1');
        const before = repo.getById(asSessionId('s1'))?.updatedAt;
        await new Promise((resolve) => setTimeout(resolve, 5));
        repo.setActiveModel(asSessionId('s1'), 'm-gpt4o');
        const after = repo.getById(asSessionId('s1'))?.updatedAt;
        expect(after).not.toBe(before);
      } finally {
        closeDb(db);
      }
    });

    it('create 时直接绑 activeModelId', () => {
      const { db, repo } = setup();
      try {
        repo.create({
          id: asSessionId('s1'),
          workspaceRoot: '/tmp',
          projectKey: asProjectKeyId('p1'),
          profileId: asProviderId('default'),
          budget: BUDGET,
          activeModelId: 'm-gpt4o',
        });
        const got = repo.getById(asSessionId('s1'));
        expect(got?.activeModelId).toBe('m-gpt4o');
      } finally {
        closeDb(db);
      }
    });
  });

  describe('exportEventsJson', () => {
    it('returns json with meta + events + version=1', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1', { title: 'exportable' });
        const r = repo.exportEventsJson(asSessionId('s1'));
        expect(r.eventCount).toBe(0);
        expect(r.byteSize).toBeGreaterThan(0);
        const parsed = JSON.parse(r.json) as {
          version: number;
          exportedAt: string;
          meta: { id: string; title: string; tags: string[] };
          events: unknown[];
        };
        expect(parsed.version).toBe(1);
        expect(parsed.meta.id).toBe('s1');
        expect(parsed.meta.title).toBe('exportable');
        expect(parsed.meta.tags).toEqual([]);
        expect(parsed.events).toEqual([]);
      } finally {
        closeDb(db);
      }
    });

    it('throws when session not found', () => {
      const { db, repo } = setup();
      try {
        expect(() => repo.exportEventsJson(asSessionId('missing'))).toThrow(/session not found/);
      } finally {
        closeDb(db);
      }
    });
  });

  // §19 M5-09 Phase 2 (ADR-0053) — Markdown 导出
  describe('exportMarkdown', () => {
    it('returns markdown header + event count for empty session', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1', { title: 'md-test' });
        const r = repo.exportMarkdown(asSessionId('s1'));
        expect(typeof r.markdown).toBe('string');
        expect(r.eventCount).toBe(0);
        expect(r.byteSize).toBeGreaterThan(0);
        expect(r.markdown).toContain('# md-test');
        expect(r.markdown).toContain('session_id');
        expect(r.markdown).toContain('End of session');
      } finally {
        closeDb(db);
      }
    });

    it('throws when session not found', () => {
      const { db, repo } = setup();
      try {
        expect(() => repo.exportMarkdown(asSessionId('missing'))).toThrow(/session not found/);
      } finally {
        closeDb(db);
      }
    });

    it('renders user/assistant/tool flow with paired tool_call/tool_result', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1', { title: 'md-flow' });
        const eventStore = new EventStore(db);
        const now = Date.now();
        eventStore.append(
          asSessionId('s1'),
          {
            type: 'message.user',
            payload: { text: 'hello' },
          } as never,
          { at: new Date(now).toISOString() },
        );
        eventStore.append(
          asSessionId('s1'),
          {
            type: 'tool.call.started',
            payload: { toolCallId: 'tc1', name: 'read_file', args: { path: 'x' } },
          } as never,
          { at: new Date(now + 100).toISOString() },
        );
        eventStore.append(
          asSessionId('s1'),
          {
            type: 'tool.call.completed',
            payload: {
              toolCallId: 'tc1',
              name: 'read_file',
              result: 'file contents',
              isError: false,
            },
          } as never,
          { at: new Date(now + 200).toISOString() },
        );
        eventStore.append(
          asSessionId('s1'),
          {
            type: 'message.assistant',
            payload: { text: 'Got it.' },
          } as never,
          { at: new Date(now + 300).toISOString() },
        );
        const r = repo.exportMarkdown(asSessionId('s1'));
        // §9.8 debug：确认事件真的写入了（test 自身断言）
        expect(r.eventCount).toBe(4);
        // user/assistant/tool sections
        expect(r.markdown).toContain('## User · turn 1');
        expect(r.markdown).toContain('hello');
        expect(r.markdown).toContain('### Assistant');
        expect(r.markdown).toContain('Got it.');
        expect(r.markdown).toContain('#### Tool · read_file');
        // args + result
        expect(r.markdown).toContain('**args**');
        expect(r.markdown).toContain('"path": "x"');
        expect(r.markdown).toContain('**result**');
        expect(r.markdown).toContain('file contents');
      } finally {
        closeDb(db);
      }
    });

    it('flags tool errors inline', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1', { title: 'err-test' });
        const eventStore = new EventStore(db);
        eventStore.append(
          asSessionId('s1'),
          {
            type: 'tool.call.started',
            payload: { toolCallId: 'tc', name: 'write_file', args: { path: '/x' } },
          } as never,
          { at: new Date(0).toISOString() },
        );
        eventStore.append(
          asSessionId('s1'),
          {
            type: 'tool.call.completed',
            payload: {
              toolCallId: 'tc',
              name: 'write_file',
              result: 'EACCES: permission denied',
              isError: true,
            },
          } as never,
          { at: new Date(1).toISOString() },
        );
        const r = repo.exportMarkdown(asSessionId('s1'));
        expect(r.markdown).toContain('❌ tool error');
        expect(r.markdown).toContain('EACCES');
      } finally {
        closeDb(db);
      }
    });
  });
});
