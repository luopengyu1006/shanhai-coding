import { describe, expect, it } from 'vitest';
import {
  type ArtifactMeta,
  buildCoverage,
  deriveScope,
  estimateTokens,
  filterManifest,
  formatAge,
  matchManifestQuery,
  renderManifest,
  toManifestEntry,
} from './artifact-manifest.ts';
import { buildSectionMap } from './section-map.ts';

const NOW = 1_760_000_000_000;

function meta(over: Partial<ArtifactMeta> = {}): ArtifactMeta {
  return {
    artifactId: 'id-1',
    alias: 'a1',
    sessionId: 's1',
    path: 'notes/plan.md',
    kind: 'markdown',
    toolName: 'read_file',
    source: 'read_file notes/plan.md',
    scope: '任务计划',
    tokens: 410,
    lines: 40,
    bytes: 900,
    sha8: 'deadbeef',
    createdAtMs: NOW - 300_000,
    mtimeMs: NOW - 300_000,
    state: 'ok',
    sections: [{ name: '任务计划', startLine: 1, endLine: 40, kind: 'heading' }],
    sectionsTruncated: false,
    ...over,
  };
}

describe('estimateTokens', () => {
  it('is zero for empty text', () => {
    expect(estimateTokens('')).toBe(0);
  });

  it('charges CJK more than latin per character', () => {
    expect(estimateTokens('你好世界')).toBeGreaterThan(estimateTokens('abcd'));
  });
});

describe('formatAge', () => {
  it('formats relative age compactly', () => {
    expect(formatAge(NOW, NOW - 30_000)).toBe('now');
    expect(formatAge(NOW, NOW - 5 * 60_000)).toBe('5m');
    expect(formatAge(NOW, NOW - 2 * 3_600_000)).toBe('2h');
    expect(formatAge(NOW, NOW - 3 * 86_400_000)).toBe('3d');
  });
});

describe('toManifestEntry', () => {
  it('maps metadata to the six L0 columns', () => {
    expect(toManifestEntry(meta(), NOW)).toEqual({
      id: 'a1',
      path: 'notes/plan.md',
      tok: 410,
      scope: '任务计划',
      age: '5m',
      state: 'ok',
    });
  });
});

describe('renderManifest', () => {
  it('renders a pipe table with a header', () => {
    const { text, shown, cold } = renderManifest([meta()], { nowMs: NOW });
    expect(text.split('\n')[0]).toBe('id|path|tok|scope|age|state');
    expect(text).toContain('a1|notes/plan.md|410|任务计划|5m|ok');
    expect(shown).toBe(1);
    expect(cold).toBe(0);
  });

  it('folds overflow into a cold summary', () => {
    const metas = Array.from({ length: 5 }, (_, i) =>
      meta({ artifactId: `id-${i}`, alias: `a${i + 1}`, mtimeMs: NOW - i * 1000 }),
    );
    const { text, shown, cold } = renderManifest(metas, { nowMs: NOW, hotLimit: 3 });
    expect(shown).toBe(3);
    expect(cold).toBe(2);
    expect(text).toContain('+2 more (artifact_find)');
  });

  it('puts active aliases first', () => {
    const metas = [
      meta({ alias: 'a1', mtimeMs: NOW - 10_000 }),
      meta({ alias: 'a2', mtimeMs: NOW - 1_000 }),
    ];
    const { text } = renderManifest(metas, { nowMs: NOW, activeIds: ['a1'] });
    const lines = text.split('\n');
    expect(lines[1]?.startsWith('a1|')).toBe(true);
  });

  it('handles an empty manifest', () => {
    expect(renderManifest([], { nowMs: NOW }).text).toBe('(no artifacts)');
  });
});

describe('query matching', () => {
  it('matches text across path/scope/tool/source', () => {
    expect(matchManifestQuery(meta(), { text: 'plan' })).toBe(true);
    expect(matchManifestQuery(meta(), { text: '任务' })).toBe(true);
    expect(matchManifestQuery(meta(), { text: 'pricing' })).toBe(false);
  });

  it('filters by state, kind, pathPrefix and window', () => {
    const m = meta();
    expect(matchManifestQuery(m, { state: 'ok' })).toBe(true);
    expect(matchManifestQuery(m, { state: 'stale' })).toBe(false);
    expect(matchManifestQuery(m, { kind: 'markdown' })).toBe(true);
    expect(matchManifestQuery(m, { pathPrefix: 'notes/' })).toBe(true);
    expect(matchManifestQuery(m, { pathPrefix: 'src/' })).toBe(false);
    expect(matchManifestQuery(m, { sinceMs: NOW })).toBe(false);
  });

  it('sorts by mtime desc and applies limit', () => {
    const metas = [
      meta({ artifactId: 'x', alias: 'a1', mtimeMs: NOW - 2000 }),
      meta({ artifactId: 'y', alias: 'a2', mtimeMs: NOW - 1000 }),
    ];
    expect(filterManifest(metas, {}).map((m) => m.alias)).toEqual(['a2', 'a1']);
    expect(filterManifest(metas, { limit: 1 }).map((m) => m.alias)).toEqual(['a2']);
  });
});

describe('deriveScope', () => {
  it('uses the first markdown heading', () => {
    const content = '# 竞品定价\n\n正文';
    const map = buildSectionMap(content, 'markdown');
    expect(deriveScope(content, 'markdown', map.sections)).toBe('竞品定价');
  });

  it('uses exported symbols for code', () => {
    const content = 'export function alpha() {}\nexport class Beta {}';
    const map = buildSectionMap(content, 'code');
    expect(deriveScope(content, 'code', map.sections)).toContain('alpha');
  });

  it('summarizes csv dimensions', () => {
    expect(deriveScope('a,b,c\n1,2,3', 'csv', [])).toContain('2行/3列');
  });

  it('detects grep-like text output', () => {
    const content = ['src/a.ts:12:foo', 'src/a.ts:40:bar', 'src/b.ts:7:baz'].join('\n');
    expect(deriveScope(content, 'text', [])).toBe('命中 3 处/2 文件');
  });
});

describe('buildCoverage', () => {
  it('is empty when complete', () => {
    expect(buildCoverage({ truncated: false })).toBeUndefined();
  });

  it('marks truncated artifacts as partial', () => {
    expect(buildCoverage({ truncated: true, totalLines: 100, returnedLines: 20 })).toContain(
      '不完整',
    );
  });
});
