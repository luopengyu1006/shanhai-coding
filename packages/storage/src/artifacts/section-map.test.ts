import { describe, expect, it } from 'vitest';
import {
  buildSectionMap,
  detectDocumentKind,
  formatSectionMap,
  locateSection,
  sectionNames,
  sliceSection,
} from './section-map.ts';

describe('detectDocumentKind', () => {
  it('uses extension when available', () => {
    expect(detectDocumentKind('a/b/readme.md')).toBe('markdown');
    expect(detectDocumentKind('data.json')).toBe('json');
    expect(detectDocumentKind('src/kernel/orchestrator.ts')).toBe('code');
    expect(detectDocumentKind('table.csv')).toBe('csv');
  });

  it('sniffs content when extension is unknown', () => {
    expect(detectDocumentKind('artifact', '# Title\nbody')).toBe('markdown');
    expect(detectDocumentKind('artifact', '{"a":1}')).toBe('json');
    expect(detectDocumentKind('artifact', '<html><h1>x</h1></html>')).toBe('html');
  });
});

describe('markdown sections', () => {
  const md = ['# A', 'x', '## B', 'y', '## C', 'z', '# D', 'w'].join('\n');

  it('ends a heading at the next same-or-higher level', () => {
    const { sections } = buildSectionMap(md, 'markdown');
    expect(sections.map((s) => [s.name, s.startLine, s.endLine])).toEqual([
      ['A', 1, 6],
      ['B', 3, 4],
      ['C', 5, 6],
      ['D', 7, 8],
    ]);
  });

  it('locates by exact, partial and fuzzy name', () => {
    const { sections } = buildSectionMap(md, 'markdown');
    expect(locateSection(sections, 'B')?.name).toBe('B');
    expect(locateSection(sections, 'b')?.name).toBe('B');
    expect(locateSection(sections, 'zzz')).toBeNull();
  });

  it('slices a section by inclusive line range', () => {
    const { sections } = buildSectionMap(md, 'markdown');
    const b = sections.find((s) => s.name === 'B');
    expect(b).toBeDefined();
    expect(sliceSection(md, b as never)).toBe('## B\ny');
  });

  it('formats a compact map', () => {
    const { sections } = buildSectionMap(md, 'markdown');
    expect(formatSectionMap(sections)).toContain('1-6 A');
    expect(sectionNames(sections)).toEqual(['A', 'B', 'C', 'D']);
  });
});

describe('json sections', () => {
  const json = ['{', '  "a": 1,', '  "b": {', '    "c": 2', '  },', '  "d": [1,2]', '}'].join('\n');

  it('maps top-level keys to line ranges', () => {
    const { sections } = buildSectionMap(json, 'json');
    expect(sections.map((s) => [s.name, s.startLine, s.endLine])).toEqual([
      ['a', 2, 2],
      ['b', 3, 5],
      ['d', 6, 7],
    ]);
  });
});

describe('csv sections', () => {
  it('keeps a header plus row chunks', () => {
    const rows = ['a,b,c'];
    for (let i = 0; i < 600; i += 1) rows.push(`${i},x,y`);
    const { sections } = buildSectionMap(rows.join('\n'), 'csv');
    expect(sections[0]?.name).toBe('header(3列)');
    expect(sections[1]?.name).toBe('rows 2-501');
    expect(sections[2]?.name).toBe('rows 502-601');
  });
});

describe('code sections', () => {
  const ts = [
    'export function alpha() {',
    '  return 1;',
    '}',
    '',
    'export class Beta {',
    '  run() {',
    '    return 2;',
    '  }',
    '}',
  ].join('\n');

  it('extracts top-level symbols with brace ranges', () => {
    const { sections } = buildSectionMap(ts, 'code');
    const alpha = sections.find((s) => s.name === 'alpha');
    const beta = sections.find((s) => s.name === 'Beta');
    expect(alpha).toMatchObject({ startLine: 1, endLine: 3 });
    expect(beta).toMatchObject({ startLine: 5, endLine: 9 });
  });

  it('extracts methods', () => {
    const { sections } = buildSectionMap(ts, 'code');
    const run = sections.find((s) => s.name === 'run');
    expect(run).toMatchObject({ startLine: 6, endLine: 8 });
  });
});

describe('html sections', () => {
  it('maps headings to anchors', () => {
    const html = [
      '<html>',
      '<h1>Intro</h1>',
      '<p>x</p>',
      '<h2>Details</h2>',
      '<p>y</p>',
      '</html>',
    ].join('\n');
    const { sections } = buildSectionMap(html, 'html');
    expect(sections.map((s) => [s.name, s.startLine, s.endLine])).toEqual([
      ['Intro', 2, 3],
      ['Details', 4, 6],
    ]);
  });
});

describe('text sections', () => {
  it('chunks long text blocks', () => {
    const lines = Array.from({ length: 450 }, (_, i) => `line ${i}`);
    const { sections } = buildSectionMap(lines.join('\n'), 'text');
    expect(sections.map((s) => s.name)).toEqual(['block 1-200', 'block 201-400', 'block 401-450']);
  });
});

describe('section map limits', () => {
  it('truncates beyond maxSections and flags it', () => {
    const md = Array.from({ length: 30 }, (_, i) => `## S${i}\nx`).join('\n');
    const map = buildSectionMap(md, 'markdown', { maxSections: 10 });
    expect(map.sections).toHaveLength(10);
    expect(map.truncated).toBe(true);
  });
});
