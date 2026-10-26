import type { PreservedFact } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  MAX_PRESERVED_FACT_CHARS,
  MAX_PRESERVED_FACTS,
  parsePreservedFacts,
} from './preserved-facts.ts';

describe('parsePreservedFacts (§7.3 压缩摘要 → 不可遗忘事实)', () => {
  it('无 FACTS 标记时只返回正文', () => {
    const r = parsePreservedFacts('任务已完成，改了 3 个文件。');
    expect(r.summary).toBe('任务已完成，改了 3 个文件。');
    expect(r.facts).toEqual([]);
  });

  it('解析正文 + FACTS 数组', () => {
    const text = [
      '摘要正文',
      'FACTS: [',
      '  {"kind":"decision","text":"用 pnpm 管理依赖","refs":[]},',
      '  {"kind":"file_changed","text":"改了 storage 层","refs":[{"filePath":"src/db.ts"}]}',
      ']',
    ].join('\n');
    const r = parsePreservedFacts(text);
    expect(r.summary).toBe('摘要正文');
    expect(r.facts).toEqual([
      { kind: 'decision', text: '用 pnpm 管理依赖', refs: [] },
      { kind: 'file_changed', text: '改了 storage 层', refs: [{ filePath: 'src/db.ts' }] },
    ]);
  });

  it('JSON 损坏时只丢事实、不丢摘要', () => {
    const r = parsePreservedFacts('摘要正文\nFACTS: [{"kind":"decision",');
    expect(r.summary).toBe('摘要正文');
    expect(r.facts).toEqual([]);
  });

  it('过滤未知 kind / 空文本 / 非对象元素', () => {
    const r = parsePreservedFacts(
      'S\nFACTS: [{"kind":"made_up","text":"x"},{"kind":"decision","text":"   "},"str",null]',
    );
    expect(r.facts).toEqual([]);
  });

  it('超长文本按上限截断', () => {
    const long = 'a'.repeat(MAX_PRESERVED_FACT_CHARS + 50);
    const r = parsePreservedFacts(`S\nFACTS: [{"kind":"constraint","text":"${long}"}]`);
    expect(r.facts[0]?.text).toHaveLength(MAX_PRESERVED_FACT_CHARS);
  });

  it('事实条数按上限截断', () => {
    const items = Array.from({ length: MAX_PRESERVED_FACTS + 5 }, (_, i) => ({
      kind: 'decision',
      text: `d${i}`,
    }));
    const r = parsePreservedFacts(`S\nFACTS: ${JSON.stringify(items)}`);
    expect(r.facts).toHaveLength(MAX_PRESERVED_FACTS);
  });

  it('refs 只保留白名单字段', () => {
    const r = parsePreservedFacts(
      'S\nFACTS: [{"kind":"file_changed","text":"x","refs":[{"filePath":"a.ts","line":42,"symbol":"fn"}]}]',
    );
    const refs = (r.facts[0] as PreservedFact).refs;
    expect(refs).toEqual([{ filePath: 'a.ts', symbol: 'fn' }]);
  });
});
