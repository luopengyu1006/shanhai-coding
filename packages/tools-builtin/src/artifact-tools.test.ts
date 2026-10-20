import type { ToolExecutionContext } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { artifactFindTool, artifactStatTool } from './artifact-tools.ts';
import { artifactListTool, artifactReadTool } from './fs-tools.ts';

const NOW = Date.now();

const META = {
  artifactId: 'id-1',
  alias: 'a1',
  path: 'notes/pricing.md',
  kind: 'markdown',
  toolName: 'read_file',
  source: 'read_file notes/pricing.md',
  scope: '竞品定价',
  coverage: '不完整: 仅 20/100 行',
  tokens: 120,
  lines: 9,
  bytes: 200,
  sha8: 'deadbeef',
  createdAtMs: NOW - 60_000,
  mtimeMs: NOW - 60_000,
  state: 'ok',
  sections: [{ name: '套餐对比', startLine: 3, endLine: 6, kind: 'heading' }],
  sectionsTruncated: false,
};

function ctx(artifacts: unknown): ToolExecutionContext {
  return {
    sessionId: 's1',
    runId: 'r1',
    toolCallId: 'tc',
    services: { artifacts },
  } as unknown as ToolExecutionContext;
}

describe('artifact_stat', () => {
  it('maps metadata without returning content', async () => {
    const store = { stat: () => META };
    const r = await artifactStatTool.execute({ artifactId: 'a1' }, ctx(store));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({
      artifactId: 'id-1',
      alias: 'a1',
      kind: 'markdown',
      tokens: 120,
      sha8: 'deadbeef',
      state: 'ok',
    });
    expect(r.value.sections).toEqual([{ name: '套餐对比', startLine: 3, endLine: 6 }]);
    expect(r.value.coverage).toContain('不完整');
  });

  it('returns a structured not-found error', async () => {
    const e = new Error('artifact not found: nope');
    e.name = 'ArtifactNotFoundError';
    const store = {
      stat: () => {
        throw e;
      },
    };
    const r = await artifactStatTool.execute({ artifactId: 'nope' }, ctx(store));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect((r.error as { code?: string }).code).toBe('E_TOOL_EXECUTION');
  });

  it('fails loudly when the store is absent', async () => {
    const r = await artifactStatTool.execute({ artifactId: 'a1' }, ctx(undefined));
    expect(r.ok).toBe(false);
  });
});

describe('artifact_find', () => {
  it('renders a compact manifest table and maps the query', async () => {
    const seen: unknown[] = [];
    const store = {
      find: (q: unknown) => {
        seen.push(q);
        return [META];
      },
      activeIds: () => ['a1'],
    };
    const r = await artifactFindTool.execute({ query: 'pricing', limit: 5 }, ctx(store));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.matched).toBe(1);
    expect(r.value.table).toContain('a1|notes/pricing.md|120|竞品定价');
    expect(seen[0]).toMatchObject({ text: 'pricing', limit: 5 });
    expect(r.value.artifacts[0]?.alias).toBe('a1');
  });

  it('validates the state enum', () => {
    expect(artifactFindTool.validate({ state: 'bogus' }).ok).toBe(false);
    expect(artifactFindTool.validate({ state: 'stale' }).ok).toBe(true);
  });
});

describe('artifact_read', () => {
  it('reads a section and reports precise bounds', async () => {
    const calls: unknown[] = [];
    const store = {
      read: async (id: string, opts: unknown) => {
        calls.push({ id, opts });
        return {
          content: '## 套餐对比\nBasic 10',
          startLine: 3,
          endLine: 4,
          totalLines: 9,
          digestOk: true,
          actualSha8: 'abcdef12',
          section: { name: '套餐对比', startLine: 3, endLine: 9 },
        };
      },
    };
    const r = await artifactReadTool.execute({ artifactId: 'a1', section: '套餐对比' }, ctx(store));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({
      startLine: 3,
      endLine: 4,
      totalLines: 9,
      digestOk: true,
      section: '套餐对比',
      hasMore: true,
    });
    // offset 是相对 section 起点：section.startLine=3，endLine=4 → 下一段 offset=2
    expect(r.value.meta.nextAction).toContain('offset=2');
    expect(calls[0]).toMatchObject({ id: 'a1', opts: { section: '套餐对比', limit: 400 } });
  });

  it('returns content with a warning when expectSha8 is stale', async () => {
    const store = {
      read: async () => ({
        content: 'hello',
        startLine: 1,
        endLine: 1,
        totalLines: 1,
        digestOk: false,
        actualSha8: '12345678',
      }),
    };
    const r = await artifactReadTool.execute(
      { artifactId: 'a1', expectSha8: '00000000' },
      ctx(store),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.digestOk).toBe(false);
    expect(r.value.sha8).toBe('12345678');
    expect(r.value.meta.nextAction).toContain('Digest mismatch');
    expect(r.value.meta.nextAction).toContain('12345678');
  });

  it('caps output and marks hasMore', async () => {
    const store = {
      read: async () => ({
        content: 'x',
        startLine: 1,
        endLine: 400,
        totalLines: 1000,
        digestOk: true,
      }),
    };
    const r = await artifactReadTool.execute({ artifactId: 'a1' }, ctx(store));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.hasMore).toBe(true);
    expect(r.value.meta.truncated).toBe(true);
  });

  it('surfaces available sections when an anchor misses', async () => {
    const e = new Error('section not found');
    e.name = 'ArtifactSectionNotFoundError';
    (e as unknown as { available: string[] }).available = ['套餐对比', 'FAQ'];
    const store = {
      read: async () => {
        throw e;
      },
    };
    const r = await artifactReadTool.execute({ artifactId: 'a1', section: '不存在' }, ctx(store));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const error = r.error as { code?: string; details?: unknown };
    expect(error.code).toBe('E_TOOL_EXECUTION');
    expect(JSON.stringify(error.details)).toContain('套餐对比');
  });

  it('falls back to get() for legacy stores', async () => {
    const store = { get: async () => 'a\nb\nc' };
    const r = await artifactReadTool.execute({ artifactId: 'a1', offset: 0 }, ctx(store));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.totalLines).toBe(3);
    expect(r.value.startLine).toBe(1);
  });
});

describe('artifact_list', () => {
  it('renders the manifest table for the current session', async () => {
    const store = {
      list: (sessionId?: string) => (sessionId === 's1' ? [META] : []),
      activeIds: () => ['a1'],
    };
    const r = await artifactListTool.execute({}, ctx(store));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.table.split('\n')[0]).toBe('id|path|tok|scope|age|state');
    expect(r.value.artifacts).toHaveLength(1);
    expect(r.value.cold).toBe(0);
  });

  it('filters by query before rendering', async () => {
    const store = {
      list: () => [
        META,
        {
          ...META,
          artifactId: 'id-2',
          alias: 'a2',
          path: 'src/app.ts',
          scope: 'sym:main',
          source: 'read_file src/app.ts',
        },
      ],
    };
    const r = await artifactListTool.execute({ query: 'notes/' }, ctx(store));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.artifacts.map((a) => a.alias)).toEqual(['a1']);
  });
});
