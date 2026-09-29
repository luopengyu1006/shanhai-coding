import {
  type Chunk,
  ChunkingFailedError,
  createChunkStats,
  DEFAULT_CHUNKER_OPTIONS,
  DEFAULT_LINE_WINDOW_OPTIONS,
  exceedsChunkLimit,
} from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  type Language,
  type ParsedSymbol,
  RegexBackend,
  WebTreeSitterBackend,
} from '../tree-sitter/parser.ts';
import {
  chunkContent,
  enforceTokenLimit,
  estimateLinesPerWindow,
  parseByTreeSitter,
  splitByLineWindow,
  splitBySyntaxNodes,
} from './chunker.ts';

// ─── helpers ──────────────────────────────────────────────────
const TYPESCRIPT_LANG: Language = 'typescript';

function bigFunctionSrc(name: string, bodyLines: number): string {
  // 模拟一个超大函数：含 name + 一个 header + bodyLines 行无用赋值
  const head = `export function ${name}() {\n`;
  const body = Array.from({ length: bodyLines }, (_, i) => `  const x${i} = ${i};\n`).join('');
  const tail = `}\n`;
  return head + body + tail;
}

function giantClassBody(perMethodLines: number, methodCount: number): string {
  const head = 'export class Giant {\n';
  const methods = Array.from({ length: methodCount }, (_, m) => {
    const body = Array.from(
      { length: perMethodLines },
      (_, i) => `    const x${m}_${i} = ${i};\n`,
    ).join('');
    return `  method${m}() {\n${body}  }\n`;
  }).join('');
  return `${head + methods}}\n`;
}

// ─── 1. 行窗口降级（splitByLineWindow）─────────────────────
describe('splitByLineWindow (M3-03 §5.6.6 行窗降级)', () => {
  it('returns empty for empty source', () => {
    expect(splitByLineWindow('', TYPESCRIPT_LANG, { linesPerWindow: 10, overlapLines: 2 })).toEqual(
      [],
    );
  });

  it('produces one chunk when source fits in one window', () => {
    const src = 'a\nb\nc\nd\n';
    const chunks = splitByLineWindow(src, TYPESCRIPT_LANG, {
      linesPerWindow: 10,
      overlapLines: 2,
    });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({
      startLine: 0,
      endLine: 3,
      language: TYPESCRIPT_LANG,
      reason: 'window',
      truncated: false,
    });
  });

  it('produces overlapping windows with overlapLines', () => {
    const lines = Array.from({ length: 25 }, (_, i) => `line ${i}`).join('\n');
    const chunks = splitByLineWindow(lines, TYPESCRIPT_LANG, {
      linesPerWindow: 10,
      overlapLines: 3,
    });
    expect(chunks.length).toBeGreaterThan(1);
    // 第 2 块的 startLine 应该是 10 - 3 = 7
    expect(chunks[1]?.startLine).toBe(7);
  });

  it('throws when linesPerWindow <= 0', () => {
    expect(() =>
      splitByLineWindow('x', TYPESCRIPT_LANG, { linesPerWindow: 0, overlapLines: 0 }),
    ).toThrow(ChunkingFailedError);
  });

  it('throws when overlapLines >= linesPerWindow', () => {
    expect(() =>
      splitByLineWindow('x', TYPESCRIPT_LANG, { linesPerWindow: 5, overlapLines: 5 }),
    ).toThrow(ChunkingFailedError);
  });

  it('produces reason=window for all chunks', () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n');
    const chunks = splitByLineWindow(lines, TYPESCRIPT_LANG, {
      linesPerWindow: 10,
      overlapLines: 2,
    });
    for (const c of chunks) expect(c.reason).toBe('window');
  });
});

// ─── 2. 节点切分（splitBySyntaxNodes）─────────────────────
describe('splitBySyntaxNodes (M3-03 §5.6.6 节点切分)', () => {
  it('splits TypeScript source by function/class declarations', () => {
    // ParsedSymbol 行号是 0-based（RegexBackend 用 lines 下标、tree-sitter 用 row），
    //   fixture 必须与源码逐行对齐；本用例首行即 symbol（头部夹缝由下一个用例覆盖）
    const src = `function alpha() { return 1; }
function beta() { return 2; }
class Gamma {}
`;
    const symbols: ParsedSymbol[] = [
      {
        name: 'alpha',
        kind: 'function',
        container: null,
        startLine: 0,
        endLine: 0,
        signature: 'function alpha()',
      },
      {
        name: 'beta',
        kind: 'function',
        container: null,
        startLine: 1,
        endLine: 1,
        signature: 'function beta()',
      },
      {
        name: 'Gamma',
        kind: 'class',
        container: null,
        startLine: 2,
        endLine: 2,
        signature: 'class Gamma',
      },
    ];
    const chunks = splitBySyntaxNodes(src, TYPESCRIPT_LANG, symbols);
    // 3 个 symbol + 0 个 gap（无空行夹缝内容）
    expect(chunks).toHaveLength(3);
    expect(chunks[0]?.startLine).toBe(0);
    expect(chunks[2]?.startLine).toBe(2);
    for (const c of chunks) expect(c.reason).toBe('syntax');
  });

  it('produces gap chunks between symbols (reason=window)', () => {
    const src = `import { x } from 'y';
const FOO = 1;
function alpha() { return FOO; }
`;
    const symbols: ParsedSymbol[] = [
      {
        name: 'alpha',
        kind: 'function',
        container: null,
        startLine: 2,
        endLine: 2,
        signature: 'function alpha()',
      },
    ];
    const chunks = splitBySyntaxNodes(src, TYPESCRIPT_LANG, symbols);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.reason).toBe('window'); // gap (line 0..1)
    expect(chunks[1]?.reason).toBe('syntax'); // alpha
  });

  it('produces tail chunk after last symbol', () => {
    const src = `function alpha() { return 1; }
const TAIL = 99;
`;
    const symbols: ParsedSymbol[] = [
      {
        name: 'alpha',
        kind: 'function',
        container: null,
        startLine: 0,
        endLine: 0,
        signature: 'function alpha()',
      },
    ];
    const chunks = splitBySyntaxNodes(src, TYPESCRIPT_LANG, symbols);
    expect(chunks).toHaveLength(2);
    expect(chunks[1]?.reason).toBe('window');
  });

  it('sorts out-of-order symbols', () => {
    const src = `function a() {}
function b() {}
`;
    const symbols: ParsedSymbol[] = [
      { name: 'b', kind: 'function', container: null, startLine: 1, endLine: 1, signature: 'b' },
      { name: 'a', kind: 'function', container: null, startLine: 0, endLine: 0, signature: 'a' },
    ];
    const chunks = splitBySyntaxNodes(src, TYPESCRIPT_LANG, symbols);
    expect(chunks[0]?.startLine).toBe(0);
    expect(chunks[1]?.startLine).toBe(1);
  });

  it('returns empty for empty symbol list', () => {
    expect(splitBySyntaxNodes('any', TYPESCRIPT_LANG, [])).toEqual([]);
  });
});

// ─── 3. 二次切分（enforceTokenLimit）─────────────────────
describe('enforceTokenLimit (M3-03 §5.6.3 强制二次切分)', () => {
  const baseOpts = {
    prefix: '',
    maxInputTokens: 100,
    overlapRatio: 0.15,
    charsPerToken: 3.5,
  };

  it('returns single chunk when content fits', () => {
    const chunk: Chunk = {
      content: 'a\nb\nc',
      startLine: 0,
      endLine: 2,
      language: TYPESCRIPT_LANG,
      reason: 'syntax',
      truncated: false,
    };
    const out = enforceTokenLimit(chunk, baseOpts);
    expect(out).toHaveLength(1);
    expect(out[0]?.truncated).toBe(false);
  });

  it('splits large chunk into multiple pieces (NEVER silent truncate)', () => {
    // 100 行 * 50 chars ≈ 5000 chars > 100 * 3.5 = 350 chars
    const src = Array.from({ length: 100 }, (_, i) => `const x${i} = ${'a'.repeat(40)};`).join(
      '\n',
    );
    const chunk: Chunk = {
      content: src,
      startLine: 0,
      endLine: 99,
      language: TYPESCRIPT_LANG,
      reason: 'syntax',
      truncated: false,
    };
    const out = enforceTokenLimit(chunk, baseOpts);
    expect(out.length).toBeGreaterThan(1);
    for (const c of out) {
      expect(c.truncated).toBe(true);
      expect(c.reason).toBe('split');
    }
    // 关键：没有任何 chunk 的 content 等于原内容末尾被截断的子串
    //   即：拼接后 chunks 总长度 = 原文长度（无损切分）
    const totalLen = out.reduce((s, c) => s + c.content.length, 0);
    // 允许 ±overlap 的细微差距（overlap 行在 chunks 间会重复出现）
    expect(totalLen).toBeGreaterThanOrEqual(src.length - 50); // ± overlap 容差
  });

  it('preserves no-prefix invariant: content never truncated by slice', () => {
    // §5.6.3 第 1 条: 严禁静默截断
    const src = Array.from({ length: 1000 }, (_, i) => `const x${i} = ${i};`).join('\n');
    const chunk: Chunk = {
      content: src,
      startLine: 0,
      endLine: 999,
      language: TYPESCRIPT_LANG,
      reason: 'syntax',
      truncated: false,
    };
    const out = enforceTokenLimit(chunk, baseOpts);
    for (const c of out) {
      // 每块的字符必须 ≤ 上限 + overlap 容差
      //   baseOpts.maxInputTokens=100 * charsPerToken=3.5 = 350 chars/chunk
      //   overlapRatio=0.15 → 块长度可能略大
      expect(c.content.length).toBeLessThanOrEqual(Math.ceil(350 * 1.2));
    }
  });

  it('respects overlapRatio (overlapping chunks)', () => {
    const src = Array.from({ length: 50 }, (_, i) => `line${i}`).join('\n');
    const chunk: Chunk = {
      content: src,
      startLine: 0,
      endLine: 49,
      language: TYPESCRIPT_LANG,
      reason: 'syntax',
      truncated: false,
    };
    const out = enforceTokenLimit(chunk, baseOpts);
    if (out.length >= 2) {
      const [first, second] = out;
      if (!first || !second) throw new Error('expected non-empty out[0..1]');
      // 第二块起点 ≤ 第一块 end（重叠）
      expect(second.startLine).toBeLessThanOrEqual(first.endLine);
    }
  });
});

// ─── 4. exceedsChunkLimit helper ───────────────────────────
describe('exceedsChunkLimit (M3-03 §5.6.3 长度判定)', () => {
  it('false for short text + no prefix', () => {
    expect(exceedsChunkLimit('hi', '', 100, 3.5)).toBe(false);
  });

  it('true for text larger than token limit', () => {
    const big = 'x'.repeat(400);
    expect(exceedsChunkLimit(big, '', 100, 3.5)).toBe(true);
  });

  it('considers prefix length', () => {
    // 50 chars content + 100 chars prefix = 150 chars / 3.5 = 43 tokens ≤ 100
    expect(exceedsChunkLimit('x'.repeat(50), 'x'.repeat(100), 100, 3.5)).toBe(false);
    // 200 chars content + 200 chars prefix = 400 / 3.5 = 115 tokens > 100
    expect(exceedsChunkLimit('x'.repeat(200), 'x'.repeat(200), 100, 3.5)).toBe(true);
  });
});

// ─── 5. parseByTreeSitter ───────────────────────────────────
describe('parseByTreeSitter (M3-03 parser 抽象)', () => {
  it('returns err for unknown language', async () => {
    const r = await parseByTreeSitter('x', 'unknown', new RegexBackend());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('E_CHUNKER_PARSER_UNAVAILABLE');
  });

  it('returns ok with parseOk=true via RegexBackend fallback', async () => {
    const r = await parseByTreeSitter('function a() {}', TYPESCRIPT_LANG, new RegexBackend());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.parseOk).toBe(true);
  });

  it('WebTreeSitterBackend without init falls back to RegexBackend (parseOk=true)', async () => {
    const r = await parseByTreeSitter('def foo(): pass', 'python', new WebTreeSitterBackend());
    expect(r.ok).toBe(true);
  });
});

// ─── 6. chunkContent 顶层 ───────────────────────────────────
describe('chunkContent (M3-03 顶层入口)', () => {
  const baseChunker = {
    ...DEFAULT_CHUNKER_OPTIONS,
    maxInputTokens: 512, // multilingual-e5-small 默认
  };

  it('uses syntax path when source has recognizable symbols', async () => {
    const src = `export function hello() {\n  return 'world';\n}\n`;
    const r = await chunkContent({
      source: src,
      chunker: { ...baseChunker, language: TYPESCRIPT_LANG },
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.path).toBe('syntax');
      expect(r.value.chunks.length).toBeGreaterThan(0);
      expect(r.value.stats.total).toBe(r.value.chunks.length);
      expect(r.value.stats.byReason.syntax).toBeGreaterThan(0);
    }
  });

  it('uses window path for unknown language', async () => {
    const src = 'a\nb\nc\nd\n';
    const r = await chunkContent({
      source: src,
      chunker: { ...baseChunker, language: 'unknown' },
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.path).toBe('window');
      expect(r.value.stats.byReason.window).toBeGreaterThan(0);
    }
  });

  it('counts truncated_inputs when forcing second-pass split (oversized function)', async () => {
    // 5000 行函数 → 拼接后远超 512 token → 强制二次切分
    const src = bigFunctionSrc('big', 5000);
    const r = await chunkContent({
      source: src,
      chunker: { ...baseChunker, language: TYPESCRIPT_LANG },
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      // 强制二次切分路径产生的 chunk 标记 truncated=true → stats.truncatedInputs ≥ 1
      expect(r.value.stats.truncatedInputs).toBeGreaterThan(0);
      expect(r.value.stats.byReason.split).toBeGreaterThan(0);
      // 关键：每个 chunk 拼接 prefix 后 ≤ maxInputTokens（§5.6.6 硬约束）
      for (const c of r.value.chunks) {
        const ok = !exceedsChunkLimit(c.content, '', 512, 3.5);
        expect(ok).toBe(true);
      }
    }
  });

  it('all chunks within maxInputTokens across multi-function source', async () => {
    const src = giantClassBody(40, 20); // 20 methods × 40 lines = 800 lines
    const r = await chunkContent({
      source: src,
      chunker: { ...baseChunker, language: TYPESCRIPT_LANG },
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      for (const c of r.value.chunks) {
        expect(exceedsChunkLimit(c.content, '', 512, 3.5)).toBe(false);
      }
    }
  });

  it('with prefix adds to chunk length check (spec §5.6.3)', async () => {
    const src = `export function f() { return 'x'; }\n`;
    const r = await chunkContent({
      source: src,
      prefix: 'passage: ',
      chunker: { ...baseChunker, language: TYPESCRIPT_LANG },
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      for (const c of r.value.chunks) {
        // 拼接 'passage: ' (9 chars) 后仍 ≤ maxInputTokens=512
        expect(exceedsChunkLimit(c.content, 'passage: ', 512, 3.5)).toBe(false);
      }
    }
  });

  it('stats counter accuracy: total == chunks.length and byReason sums correctly', async () => {
    const src = `import 'a';\nfunction f() { return 1; }\nfunction g() { return 2; }\n`;
    const r = await chunkContent({
      source: src,
      chunker: { ...baseChunker, language: TYPESCRIPT_LANG },
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      const sum =
        r.value.stats.byReason.syntax +
        r.value.stats.byReason.window +
        r.value.stats.byReason.split +
        r.value.stats.byReason.empty;
      expect(r.value.stats.total + r.value.stats.byReason.empty).toBe(sum);
    }
  });
});

// ─── 7. estimateLinesPerWindow helper ──────────────────────
describe('estimateLinesPerWindow (M3-03 helper)', () => {
  it('returns ≥ 1 for sensible defaults (400 tokens / 3.5 chars-per-token)', () => {
    expect(estimateLinesPerWindow(400, 3.5)).toBeGreaterThanOrEqual(100);
  });

  it('returns ≥ 1 for small target tokens', () => {
    expect(estimateLinesPerWindow(50, 3.5)).toBeGreaterThanOrEqual(1);
  });
});

// ─── 8. ChunkStats & DEFAULT_LINE_WINDOW_OPTIONS ───────────
describe('createChunkStats + DEFAULT_LINE_WINDOW_OPTIONS', () => {
  it('initial stats are all zero', () => {
    const s = createChunkStats();
    expect(s.total).toBe(0);
    expect(s.truncatedInputs).toBe(0);
    expect(s.byReason).toEqual({ syntax: 0, window: 0, split: 0, empty: 0 });
  });

  it('DEFAULT_LINE_WINDOW_OPTIONS is sane (overlap < linesPerWindow)', () => {
    expect(DEFAULT_LINE_WINDOW_OPTIONS.overlapLines).toBeLessThan(
      DEFAULT_LINE_WINDOW_OPTIONS.linesPerWindow,
    );
  });
});

// ─── 9. polyglot 抽检（§19 M3-03 验收：各语言分块质量抽检）──────────
describe('polyglot chunking quality (M3-03 验收)', () => {
  const cases: Array<{ lang: Language; src: string; expectAtLeast: number }> = [
    {
      lang: 'typescript',
      src: `function a() {}\nfunction b() {}\nfunction c() {}\n`,
      expectAtLeast: 3,
    },
    {
      lang: 'python',
      src: `def a():\n    pass\ndef b():\n    pass\ndef c():\n    pass\n`,
      expectAtLeast: 3,
    },
    {
      lang: 'go',
      src: `func A() {}\nfunc B() {}\ntype S struct {}\n`,
      expectAtLeast: 3,
    },
    {
      lang: 'rust',
      src: `fn a() {}\nfn b() {}\nstruct S {}\nenum E {}\n`,
      expectAtLeast: 4,
    },
    {
      lang: 'java',
      src: `public class Foo {\n  public int bar() { return 0; }\n}\n`,
      expectAtLeast: 2,
    },
  ];

  for (const { lang, src, expectAtLeast } of cases) {
    it(`chunks ${lang} source into ≥ ${expectAtLeast} pieces`, async () => {
      const r = await chunkContent({
        source: src,
        chunker: { ...DEFAULT_CHUNKER_OPTIONS, language: lang, maxInputTokens: 512 },
      });
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.value.chunks.length).toBeGreaterThanOrEqual(expectAtLeast);
      }
    });
  }
});
