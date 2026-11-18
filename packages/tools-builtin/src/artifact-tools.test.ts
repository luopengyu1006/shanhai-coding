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

  it('2026-11-18：附件来源（source=attachment）带去歧义 note —— path 只是原始文件名', async () => {
    const attachmentMeta = { ...META, source: 'attachment', path: '粘贴文本.txt' };
    const r = await artifactStatTool.execute(
      { artifactId: 'a1' },
      ctx({ stat: () => attachmentMeta }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.note).toContain('文件系统里没有这个文件');
    expect(r.value.note).toContain('artifact_read');
    expect(r.value.note).toContain('原始文件名');
    // 非附件来源不带 note（工具结果外部化的 path 落盘在 artifacts 目录，无歧义）
    const r2 = await artifactStatTool.execute({ artifactId: 'a1' }, ctx({ stat: () => META }));
    expect(r2.ok).toBe(true);
    if (r2.ok) expect(r2.value.note).toBeUndefined();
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

describe('artifact_read — 2026-11-18 whole 一次读完（减少碎片分页）', () => {
  /** 模拟 4592 行 / 190KB 中文附件（约 14.5 字符/行 → 66k 字符，未超单次上限）。 */
  function bigStore(lines = 4592) {
    const all = Array.from({ length: lines }, (_, i) => `第${i + 1}题边缘推理选项甲乙丙丁`).join(
      '\n',
    );
    const rows = all.split('\n');
    return {
      read: (id: string, opts?: { offset?: number; limit?: number }) => {
        const start = opts?.offset ?? 0;
        const limit = opts?.limit ?? 400;
        const end = Math.min(rows.length, start + limit);
        return {
          content: rows.slice(start, end).join('\n'),
          startLine: start + 1,
          endLine: end,
          totalLines: rows.length,
          digestOk: true,
          actualSha8: 'deadbeef',
          hasMore: end < rows.length,
        };
      },
    };
  }

  it('whole=true 一次取满单次预算（32k 字符），并标记 tokensThisCall / 剩余 offset', async () => {
    const r = await artifactReadTool.execute({ artifactId: 'a1', whole: true }, ctx(bigStore()));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.startLine).toBe(1);
    // 32k 字符预算下，66k 字符的附件只覆盖一部分（约一半）
    expect(r.value.endLine).toBeGreaterThan(1000);
    expect(r.value.endLine).toBeLessThan(4592);
    expect(r.value.hasMore).toBe(true);
    expect(r.value.content.length).toBeLessThanOrEqual(32_000);
    // 单次增量可控：≈8k tokens（不是 30k+）
    expect(r.value.tokensThisCall).toBeLessThanOrEqual(10_000);
    expect(r.value.tokensThisCall).toBeGreaterThan(5_000);
    expect(String(r.value.meta.nextAction)).toContain('Pass offset=');
  });

  it('普通调用（不传 limit）仍是 400 行，并给出剩余量提示', async () => {
    const r = await artifactReadTool.execute({ artifactId: 'a1' }, ctx(bigStore()));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.endLine).toBe(400);
    expect(r.value.hasMore).toBe(true);
    expect(r.value.tokensThisCall).toBeGreaterThan(0);
    expect(r.value.tokensRemaining).toBeGreaterThan(r.value.tokensThisCall ?? 0);
    expect(String(r.value.meta.nextAction)).toContain('还有');
    expect(String(r.value.meta.nextAction)).toContain('Pass offset=400');
  });

  it('whole=true 超过单次预算 → truncatedByBudget + 可继续的 offset', async () => {
    // 造 15 万字符，远超 32k 单次上限
    const long = Array.from({ length: 4000 }, (_, i) => `第${i}行 ${'长'.repeat(40)}`).join('\n');
    const store = {
      read: () => ({
        content: long,
        startLine: 1,
        endLine: 4000,
        totalLines: 4000,
        digestOk: true,
        hasMore: false,
      }),
    };
    const r = await artifactReadTool.execute({ artifactId: 'a1', whole: true }, ctx(store));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.truncatedByBudget).toBe(true);
    expect(r.value.hasMore).toBe(true);
    expect(r.value.content.length).toBeLessThanOrEqual(32_000);
    expect(String(r.value.meta.nextAction)).toContain('Pass offset=');
  });

  // 2026-11-18（MiniMax 实测）：两次「section + 越界 offset」静默返回 1 行 / 0 tokens，
  //   白烧两轮。下面锁住修复后的两个契约。
  it('section + offset 同时给 → 忽略 section，offset 按全文行号解释（不再空洞读）', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const rows = Array.from({ length: 4592 }, (_, i) => `第${i + 1}行 题目内容`);
    const store = {
      read: (_id: string, opts?: Record<string, unknown>) => {
        calls.push(opts ?? {});
        const start = typeof opts?.['offset'] === 'number' ? (opts['offset'] as number) : 0;
        const limit = typeof opts?.['limit'] === 'number' ? (opts['limit'] as number) : 400;
        const end = Math.min(rows.length, start + limit);
        return {
          content: rows.slice(start, end).join('\n'),
          startLine: start + 1,
          endLine: end,
          totalLines: rows.length,
          digestOk: true,
          hasMore: end < rows.length,
        };
      },
    };
    // 复刻 MiniMax 的真实调用：section="第 1 部分" + offset=4450（section 内相对会越界）
    const r = await artifactReadTool.execute(
      { artifactId: 'a1', section: '第 1 部分', offset: 4450, limit: 150 },
      ctx(store),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // 传给 store 的 opts 不带 section（被忽略），offset 保持 4450 → 读到真实内容
    expect(calls[0]?.['section']).toBeUndefined();
    expect(calls[0]?.['offset']).toBe(4450);
    expect(r.value.startLine).toBe(4451);
    expect(r.value.content.length).toBeGreaterThan(0);
    expect(r.value.tokensThisCall).toBeGreaterThan(0);
    expect(String(r.value.note)).toContain('忽略 section');
  });

  it('只给 section → 仍按段落锚点读（行为不变）', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const store = {
      read: (_id: string, opts?: Record<string, unknown>) => {
        calls.push(opts ?? {});
        return {
          content: '第3行\n第4行',
          startLine: 3,
          endLine: 4,
          totalLines: 100,
          digestOk: true,
          hasMore: true,
        };
      },
    };
    const r = await artifactReadTool.execute({ artifactId: 'a1', section: '套餐对比' }, ctx(store));
    expect(r.ok).toBe(true);
    expect(calls[0]?.['section']).toBe('套餐对比');
    expect(calls[0]?.['offset']).toBeUndefined();
  });

  it('空区间（offset 越界）→ 明确报错，不再静默返回 0 tokens', async () => {
    const store = {
      read: () => ({
        content: '',
        startLine: 4453,
        endLine: 4453,
        totalLines: 84,
        digestOk: true,
        hasMore: false,
      }),
    };
    const r = await artifactReadTool.execute(
      { artifactId: 'a1', offset: 9999, limit: 150 },
      ctx(store),
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const tool = (r.error as { details?: Record<string, unknown> }).details?.['toolError'] as
      | { message?: string; nextAction?: string; details?: Record<string, unknown> }
      | undefined;
    expect(String(tool?.message)).toContain('读取范围为空');
    expect(String(tool?.nextAction)).toContain('offset 取 0~');
    expect(tool?.details?.['totalLines']).toBe(84);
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
