// SPEC §5.6.6 / §8.4 / §16.2 — Chunker 契约
//   M3-03 落地：tree-sitter 节点切分（函数/类/块级）+ 行窗口降级 + 重叠 15%
//   + maxInputTokens 硬上限二次切分（不静默截断）+ truncated_input 计数
//
// §19 M3-03 验收点：「构造超长函数断言产出块全部 ≤ 上限」+「各语言分块质量抽检」
// 设计：Chunk 类型与 stats 计数器放 contracts；retrieval/chunker.ts 提供具体实现。
//
// 注：Language 枚举当前由 @shanhai/retrieval/src/tree-sitter/parser.ts 定义
//   （§M2-09，14 种语言）。chunk.ts 不重复定义，使用 string 占位即可。
//   实际 chunker 实现将 Language 透传给 tree-sitter parser。

export type ChunkReason = 'syntax' | 'window' | 'split' | 'empty';

// §M2-09 Language 联合（14 种 + 'unknown'）。与 retrieval/src/tree-sitter/parser.ts
//   的 Language 枚举一一对应。这里直接镜像枚举字面量，避免 chunker.ts
//   在 contracts 的「宽 string」与 retrieval 的「窄联合」之间做 cast。
//   M2-09 若新增语言，需要同步修改两处（重复定义的已知代价，已记入 SPEC §3.5）。
export type Language =
  | 'typescript'
  | 'tsx'
  | 'javascript'
  | 'jsx'
  | 'python'
  | 'go'
  | 'rust'
  | 'java'
  | 'json'
  | 'yaml'
  | 'markdown'
  | 'shell'
  | 'css'
  | 'html'
  | 'unknown';

export interface Chunk {
  content: string;
  startLine: number; // 0-based, 与 tree-sitter 一致
  endLine: number; // 0-based, 含本行
  language: Language;
  reason: ChunkReason;
  // 该 chunk 是否经过强制二次切分（chunking-truncated-input 计数）
  truncated: boolean;
}

export interface ChunkStats {
  total: number;
  byReason: Record<ChunkReason, number>;
  // §16.2 embedding.truncated_input: 超 maxInputTokens 被二次切分 / 截断的输入数
  truncatedInputs: number;
}

export interface ChunkerOptions {
  language: Language;
  // §16.2 配置项：chunkTargetTokens 必须 < 模型 maxInputTokens - 前缀余量
  // chunker 在生成块时把每块的 token 估算值 ≤ maxInputTokens；超出强制再切。
  chunkTargetTokens: number;
  // 重叠比例（0.0 - 0.5）。§16.2 默认 0.15。
  // 重叠只在「行窗口降级」与「二次切分」路径下生效——语法节点切分天然按节点边界，
  //   不需要强制重叠（避免破坏函数/类结构）。
  overlapRatio: number;
  // §5.6.6 maxInputTokens 上限：拼接前缀后总 token 数 ≤ 此值。
  maxInputTokens: number;
  // 估算每行（chars）的 token 数（§5.6.6 中文/英文混合默认 3.5 chars/token 保守值）。
  // 该函数被 §5.6.3 「拼接后文本」长度校验与 chunker 共同使用；
  // 当 caller 提供真 tokenizer 估算时优先使用。
  charsPerToken?: number;
}

// §5.6.6 默认值（§16.2 / ADR-0005）
export const DEFAULT_CHUNKER_OPTIONS: Omit<ChunkerOptions, 'language' | 'maxInputTokens'> = {
  chunkTargetTokens: 400, // §16.2 默认；< multilingual-e5-small 的 512 - 前缀 7
  overlapRatio: 0.15, // §16.2 默认
  charsPerToken: 3.5, // §5.6.6 保守值（CJK 1.6 + 英文 3.6 中和）
};

// §5.6.3 长度校验：拼接前缀后总 token 数 ≤ maxInputTokens 才允许编码。
//   chunker 用它来：(1) 切块后单块 token 估算；(2) 拼接 prefix 后判定是否要二次切分。
export function exceedsChunkLimit(
  text: string,
  prefix: string,
  maxInputTokens: number,
  charsPerToken: number,
): boolean {
  const est = Math.ceil((text.length + prefix.length) / charsPerToken);
  return est > maxInputTokens;
}

// §5.6.4：同一向量空间 backend+model+dims 三向必须一致。
//   Chunk 不参与该校验（chunk 是源文本片段，编码后才进入向量空间），
//   但 chunker 输出后接 embedding 通道时按 ADR-0005 决策 4 校验。
export interface ChunkEmbeddingConstraint {
  specBackend: 'api' | 'local';
  specModel: string;
  specDims: number;
  storedBackend: string | null;
  storedModel: string | null;
  storedDims: number | null;
  vec0TableDims: number | null;
}

// §5.6.6 行窗口降级：当 parser 不可用 / 无法解析（unknown 语言 / parseOk=false），
//   调用方切到行窗口切分。
export interface LineWindowOptions {
  // 单窗口行数。目标 token 数 / charsPerToken ≈ 行数。
  linesPerWindow: number;
  // 重叠行数（按 overlapRatio 折算）。重叠只在 window / split 路径生效。
  overlapLines: number;
}

export const DEFAULT_LINE_WINDOW_OPTIONS: LineWindowOptions = {
  // chunkTargetTokens / charsPerToken 的近似行数（400/3.5 ≈ 114 行 → 取整 100）
  linesPerWindow: 100,
  // 100 × 0.15 = 15 行重叠
  overlapLines: 15,
};

// 计数器工厂
export function createChunkStats(): ChunkStats {
  return {
    total: 0,
    byReason: { syntax: 0, window: 0, split: 0, empty: 0 },
    truncatedInputs: 0,
  };
}

export function recordChunk(
  stats: ChunkStats,
  reason: ChunkReason,
  truncated: boolean,
): ChunkStats {
  return {
    total: stats.total + 1,
    byReason: { ...stats.byReason, [reason]: stats.byReason[reason] + 1 },
    truncatedInputs: stats.truncatedInputs + (truncated ? 1 : 0),
  };
}

// §5.6.6 「块必须 ≤ maxInputTokens」硬约束的 helper：
//   单块 token 估算 = chars / charsPerToken（粗估）；超过返回 true。
//   caller 据此决定二次切分 / 记 warn / 拒绝编码。
export function chunkExceedsLimit(
  chunk: Chunk,
  maxInputTokens: number,
  charsPerToken: number,
): boolean {
  return exceedsChunkLimit(chunk.content, '', maxInputTokens, charsPerToken);
}
