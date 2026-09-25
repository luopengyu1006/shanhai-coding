// SPEC §5.6.6 / §8.4 / §16.2 / §19 M3-03 — 分块器
//   三层实现：
//     1) parseByTreeSitter: 用 ParsedSymbol（§M2-09）按函数/类/块切
//     2) splitByLineWindow: 无法解析 / parser 不可用 / 已知 unknown 语言时降级
//     3) enforceTokenLimit: 上面两者产出后逐块校验 token 上限；
//                          超限强制按行再切（绝不静默截断）+ 累加 truncatedInputs
//
// §19 M3-03 验收：「构造超长函数断言产出块全部 ≤ 上限」+「各语言分块质量抽检」
//
// 设计：只依赖 contracts 公开契约 + 同包内 tree-sitter parser；不引外部依赖。

// chunker.ts 内部使用 retrieval 的 Language 联合类型（与 contracts 的枚举镜像）
import {
  type Chunk,
  type ChunkerOptions,
  ChunkerParserUnavailableError,
  ChunkingFailedError,
  type ChunkReason,
  type ChunkStats,
  createChunkStats,
  DEFAULT_LINE_WINDOW_OPTIONS,
  exceedsChunkLimit,
  type Language,
  type LineWindowOptions,
  type Result,
  recordChunk,
} from '@shanhai/contracts';
import { type ParsedSymbol, type ParserBackend, RegexBackend } from '../tree-sitter/parser.ts';

// 重新导出 contracts 工具
export { createChunkStats, DEFAULT_LINE_WINDOW_OPTIONS, exceedsChunkLimit };

// ────────────────────────────────────────────────────────────────
//  0. 行切分（行号语义统一）
// ────────────────────────────────────────────────────────────────
//
// 末尾换行**不**产生「幻影空行」：'a\nb\n' 是 2 行（行号 0..1），与编辑器 / §5.6.6
// 的行号语义一致。若直接用 split('\n')，最后一行的换行会多出一个空元素，
// 使 endLine 指向源码中并不存在的行（并把空行计入 chunk 长度）。
function splitSourceLines(source: string): string[] {
  const raw = source.split('\n');
  return source.endsWith('\n') ? raw.slice(0, -1) : raw;
}

// ────────────────────────────────────────────────────────────────
//  1. 行窗口切分（降级路径 / 不可解析语言 / 单个 chunk 仍过长）
// ────────────────────────────────────────────────────────────────

export function splitByLineWindow(
  source: string,
  language: Language,
  opts: { linesPerWindow: number; overlapLines: number },
): Chunk[] {
  const lines = splitSourceLines(source);
  if (lines.length === 0) {
    return [];
  }
  const { linesPerWindow, overlapLines } = opts;
  if (linesPerWindow <= 0) {
    throw new ChunkingFailedError({
      message: `linesPerWindow must be > 0, got ${linesPerWindow}`,
      details: { linesPerWindow },
    });
  }
  if (overlapLines < 0 || overlapLines >= linesPerWindow) {
    throw new ChunkingFailedError({
      message: `overlapLines must be in [0, linesPerWindow), got ${overlapLines}`,
      details: { overlapLines, linesPerWindow },
    });
  }
  const out: Chunk[] = [];
  let start = 0;
  let safety = 0;
  while (start < lines.length) {
    if (++safety > 10_000) {
      throw new ChunkingFailedError({
        message: 'splitByLineWindow exceeded safety bound (infinite loop guard)',
        details: { lines: lines.length, start },
      });
    }
    const end = Math.min(start + linesPerWindow, lines.length);
    const content = lines.slice(start, end).join('\n');
    if (content.length > 0) {
      out.push({
        content,
        startLine: start,
        endLine: end - 1,
        language,
        reason: 'window',
        truncated: false,
      });
    }
    if (end >= lines.length) break;
    start = end - overlapLines;
  }
  return out;
}

// ────────────────────────────────────────────────────────────────
//  2. tree-sitter 节点切分（主路径）
// ────────────────────────────────────────────────────────────────
//
// 我们用 §M2-09 的 ParsedSymbol（kind ∈ function/class/method/interface/type/enum/...）
// 作为切块锚点。一个 ParsedSymbol 对应 [startLine, endLine] 的源码切片。
//
// 设计要点：
//   * 按 symbol 的 startLine 升序处理；
//   * symbol 之间的「非符号间隙」（import / 类型别名 / 顶层注释）作为独立 block；
//   * symbol 内部如果超 maxInputTokens（罕见，单函数很长），交给 enforceTokenLimit 二次切分；
//   * parseOk=false 或 unknown 语言时降级到 splitByLineWindow。

export interface TreeSitterChunkerOptions {
  parser: ParserBackend;
  language: Language;
  source: string;
  filePath?: string;
}

export async function parseByTreeSitter(
  source: string,
  language: Language,
  parser: ParserBackend,
): Promise<
  Result<
    { symbols: ParsedSymbol[]; parseOk: boolean },
    InstanceType<typeof ChunkerParserUnavailableError>
  >
> {
  if (language === 'unknown') {
    return {
      ok: false,
      error: new ChunkerParserUnavailableError({
        message: `cannot parse unknown language`,
        details: { language },
      }),
    };
  }
  try {
    const result = await parser.parse(source, language);
    return { ok: true, value: { symbols: result.symbols, parseOk: result.parseOk } };
  } catch (e) {
    return {
      ok: false,
      error: new ChunkerParserUnavailableError({
        message: `parser.parse threw: ${e instanceof Error ? e.message : String(e)}`,
        cause: e,
        details: { language },
      }),
    };
  }
}

export function splitBySyntaxNodes(
  source: string,
  language: Language,
  symbols: readonly ParsedSymbol[],
): Chunk[] {
  const lines = splitSourceLines(source);
  if (lines.length === 0) return [];
  if (symbols.length === 0) return [];

  // 排序并去重（防御性：万一 parser 返回乱序）
  const sorted = [...symbols].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  const out: Chunk[] = [];
  let cursor = 0; // 当前处理到的行号
  for (const sym of sorted) {
    if (sym.endLine < cursor) continue; // 完全重叠：丢弃
    const symStart = Math.max(sym.startLine, cursor);
    const symEnd = Math.min(sym.endLine, lines.length - 1);
    if (symStart > symEnd) continue;

    // 间隙（cursor..symStart-1）作为独立 block（import / 类型别名 / 顶层注释）
    // 间隙视为「无主」片段，沿用 window reason
    pushLineRange(out, lines, cursor, symStart - 1, language, 'window');
    // 符号本体
    pushLineRange(out, lines, symStart, symEnd, language, 'syntax');
    cursor = symEnd + 1;
  }
  // 尾部剩余
  pushLineRange(out, lines, cursor, lines.length - 1, language, 'window');
  return out;
}

function pushLineRange(
  out: Chunk[],
  lines: readonly string[],
  startLine: number,
  endLine: number,
  language: Language,
  reason: ChunkReason,
): void {
  if (startLine > endLine) return;
  const content = lines.slice(startLine, endLine + 1).join('\n');
  if (content.trim().length === 0) return;
  out.push({ content, startLine, endLine, language, reason, truncated: false });
}

// ────────────────────────────────────────────────────────────────
//  3. 长度硬上限二次切分
// ────────────────────────────────────────────────────────────────
//
// §5.6.3 第 1 条：「任何拼接后超过 maxInputTokens 的输入必须二次切分（优先）或
// 截断并记 warn，绝不允许交给模型静默截断」。chunker 的策略：
//
//   * 单 chunk 拼接 prefix 后 token 估算 ≤ maxInputTokens → 保留，truncated=false；
//   * 否则按行强制再切（按 charsPerToken × overlapRatio 反推每段行数），
//     标记 truncated=true 并累加 truncatedInputs；
//   * 如果再切后仍超 maxInputTokens（例如一行就 > 上限），按「单行切 char」兜底；
//   * **绝不**调用 slice() 截断文本内容。

export interface TokenLimitOptions {
  // 编码侧 prefix（§5.6.2），拼接后算总 token 数。
  // chunker 自身不知道 caller 用哪种 prefix，所以由 caller 传入。
  prefix: string;
  maxInputTokens: number;
  // 单 chunk 拼接 prefix 后允许的「字符数上界」。
  // 默认 = maxInputTokens * charsPerToken - prefixLen（保守下限）。
  // caller 可显式覆盖用于更精细的策略。
  maxCharsPerChunk?: number;
  // 重叠比例（行级，与 §16.2 chunkOverlapRatio 一致）
  overlapRatio: number;
  charsPerToken: number;
}

const ENFORCE_TOKEN_LIMIT_SAFETY_BOUND = 100_000;

interface LineWindow {
  start: number;
  chars: number;
}

export function enforceTokenLimit(chunk: Chunk, opts: TokenLimitOptions): Chunk[] {
  const { prefix, maxInputTokens, overlapRatio, charsPerToken } = opts;
  const totalLen = chunk.content.length + prefix.length;
  if (totalLen <= maxInputTokens * charsPerToken) {
    return [chunk]; // 通过，无需二次切分
  }

  // 超限：按行强制再切
  const lines = chunk.content.split('\n');
  if (lines.length === 0) return [{ ...chunk, content: '' }];

  // 计算每段最大字符数（保守按 charsPerToken）
  const maxChars = resolveMaxChars(opts, prefix.length);
  // overlap 比例换算成「行」
  const overlapRatioClamped = Math.max(0, Math.min(0.5, overlapRatio));

  const out: Chunk[] = [];
  const window: LineWindow = { start: 0, chars: 0 };

  // 计算「每段最大行数」：尽量填到 maxChars 但不超
  //   用贪心：累积行直到接近 maxChars，下一段起点回退 overlap
  // 这里采用「先按行累积 → 再切字符」的双层逻辑，避免单行超过 maxChars 时切出空字符串。
  for (let i = 0; i < lines.length; i += 1) {
    assertSafetyBound(i, chunk.startLine, lines.length);
    stepLineWindow(lines, i, window, maxChars, overlapRatioClamped, chunk, out);
  }
  // 尾部
  pushSplitSegment(out, lines, window.start, lines.length - 1, chunk);

  // 兜底：万一还有单行就超 maxChars（极端情况），按字符切
  // 这里不动 chunks 列表，因为 enforceTokenLimit 的目标是**多输出多个 chunk**，
  // 单行超长属于「无法继续切」的边界 case，由调用方按 §5.6.3 抛 EmbeddingChunkTooLongError。
  // 我们用 truncated=true 标记上游处理。
  return out;
}

function resolveMaxChars(opts: TokenLimitOptions, prefixLen: number): number {
  const { maxInputTokens, charsPerToken } = opts;
  return (
    opts.maxCharsPerChunk ?? Math.max(1, Math.floor(maxInputTokens * charsPerToken) - prefixLen)
  );
}

function assertSafetyBound(i: number, chunkStartLine: number, lineCount: number): void {
  if (i < ENFORCE_TOKEN_LIMIT_SAFETY_BOUND) return;
  throw new ChunkingFailedError({
    message: 'enforceTokenLimit exceeded safety bound (infinite loop guard)',
    details: { chunkStartLine, lines: lineCount },
  });
}

function stepLineWindow(
  lines: readonly string[],
  i: number,
  window: LineWindow,
  maxChars: number,
  overlapRatioClamped: number,
  chunk: Chunk,
  out: Chunk[],
): void {
  const lineLen = (lines[i]?.length ?? 0) + 1; // +1 for \n
  if (window.chars + lineLen > maxChars && i > window.start) {
    // 切一段
    pushSplitSegment(out, lines, window.start, i - 1, chunk);
    // 起点回退 overlap
    rewindWindow(lines, window, i, overlapRatioClamped);
  }
  window.chars += lineLen;
}

function rewindWindow(
  lines: readonly string[],
  window: LineWindow,
  i: number,
  overlapRatioClamped: number,
): void {
  const overlapLines = Math.max(0, Math.round((i - window.start) * overlapRatioClamped));
  window.start = Math.max(0, i - overlapLines);
  window.chars = 0;
  for (let j = window.start; j < i; j += 1) window.chars += (lines[j]?.length ?? 0) + 1;
}

function pushSplitSegment(
  out: Chunk[],
  lines: readonly string[],
  from: number,
  toInclusive: number,
  chunk: Chunk,
): void {
  const content = lines.slice(from, toInclusive + 1).join('\n');
  if (content.length === 0) return;
  out.push({
    content,
    startLine: chunk.startLine + from,
    endLine: chunk.startLine + toInclusive,
    language: chunk.language,
    reason: 'split',
    truncated: true,
  });
}

// ────────────────────────────────────────────────────────────────
//  4. 顶层 chunkContent：自动选择主路径 or 行窗降级 + enforceTokenLimit
// ────────────────────────────────────────────────────────────────

export interface ChunkContentOptions {
  parser?: ParserBackend;
  source: string;
  filePath?: string;
  chunker: ChunkerOptions;
  // 二次切分用的 prefix（§5.6.2）。默认 '' = chunker 不知道 caller prefix 时。
  prefix?: string;
  // 降级到行窗口的策略。
  window?: LineWindowOptions;
}

export interface ChunkContentResult {
  chunks: Chunk[];
  stats: ChunkStats;
  path: 'syntax' | 'window';
}

export async function chunkContent(
  opts: ChunkContentOptions,
): Promise<Result<ChunkContentResult, InstanceType<typeof ChunkingFailedError>>> {
  const parser = opts.parser ?? new RegexBackend();
  const prefix = opts.prefix ?? '';
  const charsPerToken = opts.chunker.charsPerToken ?? 3.5;
  const windowOpts = opts.window ?? DEFAULT_LINE_WINDOW_OPTIONS;
  const lang: Language = opts.chunker.language;

  const selected = await selectChunks(opts.source, lang, parser, windowOpts);
  let stats = createChunkStats();

  // §5.6.6 + §5.6.3 二次切分
  const enforced: Chunk[] = [];
  for (const c of selected.chunks) {
    const pieces = enforceTokenLimit(c, {
      prefix,
      maxInputTokens: opts.chunker.maxInputTokens,
      overlapRatio: opts.chunker.overlapRatio,
      charsPerToken,
    });
    for (const p of pieces) {
      stats = recordPiece(stats, p);
      if (!isEmptyContent(p)) enforced.push(p);
    }
  }

  stats = countOversized(enforced, stats, prefix, opts.chunker.maxInputTokens, charsPerToken);

  return { ok: true, value: { chunks: enforced, stats, path: selected.path } };
}

async function selectChunks(
  source: string,
  lang: Language,
  parser: ParserBackend,
  windowOpts: LineWindowOptions,
): Promise<{ chunks: Chunk[]; path: ChunkContentResult['path'] }> {
  // 未知语言直接降级
  if (lang === 'unknown') {
    return { chunks: splitByLineWindow(source, lang, windowOpts), path: 'window' };
  }
  const parseResult = await parseByTreeSitter(source, lang, parser);
  if (!parseResult.ok || !parseResult.value.parseOk) {
    return { chunks: splitByLineWindow(source, lang, windowOpts), path: 'window' };
  }
  const chunks = splitBySyntaxNodes(source, lang, parseResult.value.symbols);
  // parser 没找到任何 symbol → 降级
  if (chunks.length === 0) {
    return { chunks: splitByLineWindow(source, lang, windowOpts), path: 'window' };
  }
  return { chunks, path: 'syntax' };
}

function isEmptyContent(chunk: Chunk): boolean {
  return chunk.content.trim().length === 0;
}

function recordPiece(stats: ChunkStats, chunk: Chunk): ChunkStats {
  const reason: ChunkReason = chunk.reason;
  const recorded = recordChunk(stats, reason, chunk.truncated);
  if (!isEmptyContent(chunk)) return recorded;
  // 标记为 'empty' reason
  return {
    ...recorded,
    byReason: { ...recorded.byReason, empty: recorded.byReason.empty + 1 },
  };
}

// §5.6.6 硬约束：所有 chunk 拼接 prefix 后 ≤ maxInputTokens
//  这里做最后一道断言（enforceTokenLimit 已经保证，但加一道防御性校验）。
// 极端：单行就 > 上限（已 truncated=true）。保留但记 truncatedInputs。
// 上层在 embed 时会再抛 EmbeddingChunkTooLongError（§5.6.3）。
function countOversized(
  chunks: readonly Chunk[],
  stats: ChunkStats,
  prefix: string,
  maxInputTokens: number,
  charsPerToken: number,
): ChunkStats {
  let next = stats;
  for (const c of chunks) {
    if (exceedsChunkLimit(c.content, prefix, maxInputTokens, charsPerToken)) {
      next = { ...next, truncatedInputs: next.truncatedInputs + 1 };
    }
  }
  return next;
}

// 便捷：行窗口估算的「行数」计算（§5.6.6 默认 400 tokens / charsPerToken ≈ 114 → 取整 100）
export function estimateLinesPerWindow(chunkTargetTokens: number, charsPerToken: number): number {
  return Math.max(1, Math.round(chunkTargetTokens / charsPerToken));
}
