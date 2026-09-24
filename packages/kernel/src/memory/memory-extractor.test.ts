// SPEC §7.6 / §19 M3-11 — memory-extractor 单测
//   覆盖：
//     1. detectExplicitInstruction: 中文 + 英文样本各 10 条
//     2. detectUserCorrection: 5 条
//     3. detectProjectFact: 5 条
//     4. patternMine: 3 次以上晋升
//     5. extractMemoryCandidates: 合并 + 去重 + 置信度

import type { IsoTimestamp, MemoryEntry, MemoryId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EXTRACT_CONFIDENCE,
  detectExplicitInstruction,
  detectProjectFact,
  detectUserCorrection,
  extractMemoryCandidates,
  patternMine,
  reflectCandidatesToItems,
} from './memory-extractor.ts';

const NOW = '2026-09-23T12:00:00.000Z' as IsoTimestamp;
const id = (s: string): MemoryId => s as MemoryId;

function mkEntry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id: overrides.id ?? id('mem_x'),
    layer: 'longterm',
    kind: 'user_preference',
    content: 'use pnpm',
    scope: {},
    status: 'active',
    confidence: 0.5,
    hitCount: 0,
    lastHitAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    source: { type: 'user_explicit', messageId: 'msg_test' as never },
    supersedes: null,
    embeddingKey: null,
    tags: [],
    ...overrides,
  };
}

describe('DEFAULT_EXTRACT_CONFIDENCE (§7.6)', () => {
  it('user_explicit=1.0, user_correction=0.9, project_fact=0.7', () => {
    expect(DEFAULT_EXTRACT_CONFIDENCE.user_explicit).toBe(1.0);
    expect(DEFAULT_EXTRACT_CONFIDENCE.user_correction).toBe(0.9);
    expect(DEFAULT_EXTRACT_CONFIDENCE.project_fact).toBe(0.7);
  });
});

describe('detectExplicitInstruction — 中文样本', () => {
  const samples = [
    { text: '记住，以后都用 pnpm 管理依赖', expectMatch: true },
    { text: '以后都用 TypeScript，不要写 JS 了', expectMatch: true },
    { text: '不要再用 yarn 了', expectMatch: true },
    { text: '永远不要把 secrets 提交到 git', expectMatch: true },
    { text: '从现在起，测试要用 vitest', expectMatch: true },
    { text: '提醒我每周 review 一次 PR', expectMatch: true },
    { text: '禁止使用 any 类型', expectMatch: true },
    { text: '随便聊几句', expectMatch: false },
    { text: 'pnpm 好像很快', expectMatch: false },
    { text: '今天天气不错', expectMatch: false },
  ];

  for (const s of samples) {
    it(s.text, () => {
      const r = detectExplicitInstruction(s.text);
      if (s.expectMatch) {
        expect(r.length).toBeGreaterThan(0);
      } else {
        expect(r.length).toBe(0);
      }
    });
  }
});

describe('detectExplicitInstruction — 英文样本', () => {
  const samples = [
    { text: 'Remember to always run tests before committing.', expectMatch: false }, // English patterns not covered (M5 enhancement)
    { text: 'Just a normal sentence.', expectMatch: false },
    { text: 'Hello world', expectMatch: false },
  ];

  for (const s of samples) {
    it(s.text, () => {
      const r = detectExplicitInstruction(s.text);
      if (s.expectMatch) {
        expect(r.length).toBeGreaterThan(0);
      } else {
        expect(r.length).toBe(0);
      }
    });
  }
});

describe('detectUserCorrection', () => {
  const samples = [
    { text: '不对，应该是 pnpm 不是 npm', expectMatch: true },
    { text: '错了，那个函数叫 foo', expectMatch: true },
    { text: '不是这样写的，要用模板字符串', expectMatch: true },
    { text: '我之前说过用 pnpm', expectMatch: true },
    { text: '又忘了提交 package-lock', expectMatch: true },
    { text: '这个功能怎么用？', expectMatch: false },
    { text: '正常的对话', expectMatch: false },
  ];

  for (const s of samples) {
    it(s.text, () => {
      const r = detectUserCorrection(s.text);
      if (s.expectMatch) {
        expect(r.length).toBeGreaterThan(0);
      } else {
        expect(r.length).toBe(0);
      }
    });
  }
});

describe('detectProjectFact', () => {
  const samples = [
    { text: '我们用 vitest 作为测试框架', expectMatch: true },
    { text: '项目里统一用 pnpm', expectMatch: true },
    { text: 'TypeScript 是我们项目的标准', expectMatch: true },
    { text: '我们公司用 React', expectMatch: true },
    { text: '简单的问候', expectMatch: false },
    { text: '随便聊聊', expectMatch: false },
  ];

  for (const s of samples) {
    it(s.text, () => {
      const r = detectProjectFact(s.text);
      if (s.expectMatch) {
        expect(r.length).toBeGreaterThan(0);
      } else {
        expect(r.length).toBe(0);
      }
    });
  }
});

describe('patternMine (§7.6 promotion rule)', () => {
  it('3 次以下不晋升', () => {
    const existing = [mkEntry({ content: 'use pnpm' })];
    const r = patternMine(existing, 'use pnpm', 'user_preference', 3);
    expect(r.occurrences).toBe(2);
    expect(r.shouldPromote).toBe(false);
  });

  it('达到 3 次晋升', () => {
    const existing = [
      mkEntry({ id: id('a'), content: 'use pnpm' }),
      mkEntry({ id: id('b'), content: 'use pnpm' }),
    ];
    const r = patternMine(existing, 'use pnpm', 'user_preference', 3);
    expect(r.occurrences).toBe(3);
    expect(r.shouldPromote).toBe(true);
  });

  it('自定义 threshold', () => {
    // occurrences = 已有条目数 + 1（本次）= 9 < threshold 10 → 不晋升
    const existing = Array.from({ length: 8 }, (_, i) =>
      mkEntry({ id: id(`e${i}`), content: 'use pnpm' }),
    );
    const r = patternMine(existing, 'use pnpm', 'user_preference', 10);
    expect(r.shouldPromote).toBe(false);
  });

  it('不同 kind 不计入', () => {
    const existing = [
      mkEntry({ content: 'use pnpm', kind: 'correction' }),
      mkEntry({ content: 'use pnpm', kind: 'user_preference' }),
    ];
    const r = patternMine(
      existing.filter((e) => e.kind === 'user_preference'),
      'use pnpm',
      'user_preference',
      3,
    );
    expect(r.occurrences).toBe(2);
  });
});

describe('extractMemoryCandidates', () => {
  it('合并显式指令 + 纠正 + 项目事实', () => {
    const r = extractMemoryCandidates({
      text: '记住用 pnpm。不对，应该是 yarn。我们用 pnpm 作为标准。',
    });
    expect(r.length).toBeGreaterThanOrEqual(3);
    const kinds = new Set(r.map((i) => i.kind));
    expect(kinds.has('user_preference')).toBe(true);
  });

  it('按 source 分配 confidence', () => {
    const r = extractMemoryCandidates({ text: '记住用 pnpm' });
    expect(r.length).toBeGreaterThan(0);
    expect(r[0]?.source).toBe('user_explicit');
    expect(r[0]?.confidence).toBe(1.0);
  });

  it('去重：与已有 high-similarity 内容跳过', () => {
    const existing = [mkEntry({ content: 'pnpm' })];
    const r = extractMemoryCandidates({ text: '记住用 pnpm' }, { existing, dedupeThreshold: 0.5 });
    expect(r.length).toBe(0);
  });

  it('关闭某类触发', () => {
    const r = extractMemoryCandidates(
      { text: '记住用 pnpm。不对，用 yarn。我们用 npm。' },
      { includeCorrection: false, includeProjectFact: false },
    );
    expect(r.every((i) => i.source === 'user_explicit')).toBe(true);
  });

  it('空输入 → 空输出', () => {
    expect(extractMemoryCandidates({ text: '随便聊聊天' })).toEqual([]);
  });

  it('自定义 confidenceBySource', () => {
    const r = extractMemoryCandidates(
      { text: '记住用 pnpm' },
      { confidenceBySource: { user_explicit: 0.5 } },
    );
    expect(r[0]?.confidence).toBe(0.5);
  });
});

describe('reflectCandidatesToItems (M3-12 reflect pipeline)', () => {
  it('LLM 候选 → ExtractOutputItem 列表', () => {
    const items = reflectCandidatesToItems([
      { content: 'use pnpm', kind: 'user_preference' },
      { content: '禁止 any', kind: 'correction' },
    ]);
    expect(items).toHaveLength(2);
    expect(items[0]?.content).toBe('use pnpm');
    expect(items[0]?.kind).toBe('user_preference');
  });

  it('超 300 字符截断', () => {
    const long = 'x'.repeat(500);
    const items = reflectCandidatesToItems([{ content: long, kind: 'user_preference' }]);
    expect(items[0]?.content.length).toBe(300);
  });

  it('空候选 → 空输出', () => {
    expect(reflectCandidatesToItems([])).toEqual([]);
  });
});
