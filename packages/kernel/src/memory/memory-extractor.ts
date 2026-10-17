// SPEC §7.6 / §19 M3-11 — MemoryExtractor
//   §7.6 触发：用户显式指令 + 用户纠正 + compactor reflect + 重复模式 + 项目事实
//   §7.6 守则 1：去重（命中 high-similarity → 不新建；pattern_mining 触发后提升）
//   §19 M3-11：20 条中文/英文样本识别准确率 ≥ 90%
//
// 本文件实现 M3-11 骨架：
//   1) detectExplicitInstruction — 用户显式指令（「记住/以后都/不要再/永远/从现在起」）
//   2) detectUserCorrection — 用户纠正（「不对/错了/不是这样/我之前说过/又忘了」）
//   3) detectProjectFact — 项目事实（「我们用 xxx」「xxx 是我们的标准」）
//   4) patternMine — 同 kind+content 出现 ≥ 3 次 → 自动提升为 active（§7.6）
//   5) MemoryExtractor — 顶层调度
//
// §3.2 DI：纯函数 + 可选 classifier 注入（未来 M5-22 接语义模型）

import type { IsoTimestamp, MemoryEntry, MemoryKind, MessageId, RunId } from '@shanhai/contracts';

// ─── 1. 触发模式 ─────────────────────────────────────
export type ExtractorTrigger =
  | { type: 'explicit_instruction'; matched: string; kind: MemoryKind }
  | { type: 'user_correction'; matched: string; kind: MemoryKind }
  | { type: 'project_fact'; matched: string; kind: MemoryKind }
  | { type: 'pattern_mining'; kind: MemoryKind; occurrences: number };

export interface ExplicitRule {
  re: RegExp;
  kind: MemoryKind;
  captureGroup?: number;
}

const EXPLICIT_RULES: ReadonlyArray<ExplicitRule> = [
  // §7.6 用户显式指令：记住/以后都/不要再/永远/从现在起
  { re: /记住[：:，,]?\s*(.+?)(?:[。.!！]|$)/, kind: 'user_preference', captureGroup: 1 },
  {
    re: /以后都?\s*(?:用|要|使用)\s*(.+?)(?:[。.!！]|$)/,
    kind: 'user_preference',
    captureGroup: 1,
  },
  { re: /不要再?\s*(.+?)(?:[。.!！]|$)/, kind: 'user_preference', captureGroup: 1 },
  { re: /永远(都?)?\s*(.+?)(?:[。.!！]|$)/, kind: 'user_preference', captureGroup: 2 },
  { re: /从现在起\s*,?\s*(.+?)(?:[。.!！]|$)/, kind: 'user_preference', captureGroup: 1 },
  // 别忘了 / 提醒我：也算显式
  { re: /提醒我\s*(.+?)(?:[。.!！]|$)/, kind: 'user_preference', captureGroup: 1 },
  // 永远不要 / 禁止：归到 user_preference（高 confidence）
  {
    re: /(?:禁止|永远不要|不允许)\s*(.+?)(?:[。.!！]|$)/,
    kind: 'user_preference',
    captureGroup: 1,
  },
];

const CORRECTION_RULES: ReadonlyArray<ExplicitRule> = [
  // §7.6 用户纠正：不对/错了/不是这样/我之前说过/又忘了
  {
    re: /(?:不对|错了|不是这样|这样不对|不应该)\s*[，,:]?\s*(.+?)(?:[。.!！]|$)/,
    kind: 'correction',
    captureGroup: 1,
  },
  {
    re: /我之前(?:说过|讲过|提过)\s*[，,:]?\s*(.+?)(?:[。.!！]|$)/,
    kind: 'correction',
    captureGroup: 1,
  },
  {
    re: /(?:又|再次|总是)(?:忘了|忘记)\s*[，,:]?\s*(.+?)(?:[。.!！]|$)/,
    kind: 'correction',
    captureGroup: 1,
  },
];

const PROJECT_FACT_RULES: ReadonlyArray<ExplicitRule> = [
  // §7.6 项目事实：我们用 xxx / 我们公司用 xxx / xxx 是我们（项目）的标准
  {
    re: /我们(?:的?(?:项目|公司|团队))?(?:用|使用|采用)\s*(.+?)(?:[，,；;]|$)/,
    kind: 'project_convention',
    captureGroup: 1,
  },
  {
    re: /(.+?)\s*是(?:我们|这个)?(?:项目)?的标准\s*(?:[，,；;]|$)/,
    kind: 'project_convention',
    captureGroup: 1,
  },
  {
    re: /项目里\s*(?:都?用|统一)\s*(.+?)(?:[，,；;]|$)/,
    kind: 'project_convention',
    captureGroup: 1,
  },
];

export interface DetectionHit {
  trigger: ExtractorTrigger;
  content: string;
}

// ─── 2. 显式指令检测 ──────────────────────────────
export function detectExplicitInstruction(text: string): DetectionHit[] {
  const hits: DetectionHit[] = [];
  for (const rule of EXPLICIT_RULES) {
    const m = text.match(rule.re);
    if (m) {
      const content = (m[rule.captureGroup ?? 1] ?? '').trim();
      if (content.length > 0 && content.length <= 300) {
        hits.push({
          trigger: {
            type: 'explicit_instruction',
            matched: m[0],
            kind: rule.kind,
          },
          content,
        });
      }
    }
  }
  return hits;
}

export function detectUserCorrection(text: string): DetectionHit[] {
  const hits: DetectionHit[] = [];
  for (const rule of CORRECTION_RULES) {
    const m = text.match(rule.re);
    if (m) {
      const content = (m[rule.captureGroup ?? 1] ?? '').trim();
      if (content.length > 0 && content.length <= 300) {
        hits.push({
          trigger: {
            type: 'user_correction',
            matched: m[0],
            kind: rule.kind,
          },
          content,
        });
      }
    }
  }
  return hits;
}

export function detectProjectFact(text: string): DetectionHit[] {
  const hits: DetectionHit[] = [];
  for (const rule of PROJECT_FACT_RULES) {
    const m = text.match(rule.re);
    if (m) {
      const content = (m[rule.captureGroup ?? 1] ?? '').trim();
      if (content.length > 0 && content.length <= 300) {
        hits.push({
          trigger: {
            type: 'project_fact',
            matched: m[0],
            kind: rule.kind,
          },
          content,
        });
      }
    }
  }
  return hits;
}

// ─── 3. 重复模式晋升（§7.6 §5 行）────────────────────
// §7.6：同一 kind+content 语义的 candidate 出现 ≥ 3 次 → 自动提升为 active
export interface PatternMiningResult {
  shouldPromote: boolean;
  occurrences: number;
  threshold: number;
}

export function patternMine(
  existing: readonly MemoryEntry[],
  content: string,
  kind: MemoryKind,
  threshold = 3,
): PatternMiningResult {
  const candidates = existing.filter((e) => e.kind === kind && e.content.trim() === content.trim());
  const occurrences = candidates.length + 1;
  return {
    shouldPromote: occurrences >= threshold,
    occurrences,
    threshold,
  };
}

// ─── 4. 顶层 Extractor ────────────────────────────────
export interface ExtractInput {
  text: string;
  messageId?: MessageId;
  runId?: RunId;
  // M1-质量门：调用方显式声明文本来源。仅 user 文本允许产出记忆，
  //   assistant 文本（模型自己的输出/独白）必须传 'assistant' —— 不产出任何候选。
  source?: 'user' | 'assistant' | 'unknown';
}

export interface ExtractOutputItem {
  kind: MemoryKind;
  content: string;
  source: 'user_explicit' | 'user_correction' | 'project_fact';
  confidence: number;
  trigger: ExtractorTrigger;
}

export interface ExtractOptions {
  // 包含检测：默认全开
  includeExplicit?: boolean;
  includeCorrection?: boolean;
  includeProjectFact?: boolean;
  // 守则 1：去重已存在的 high-similarity 条目不入输出
  existing?: readonly MemoryEntry[];
  dedupeThreshold?: number;
  // §7.6 user_explicit 默认 confidence=1.0；correction=0.9；project=0.7
  confidenceBySource?: Partial<
    Record<'user_explicit' | 'user_correction' | 'project_fact', number>
  >;
  // M1-质量门：记忆内容最小有效长度（按清理后字符计；默认 8）
  //   历史 v1.86 之前默认无下限，「不要下钻」存成「下钻」、「读」也能入库，污染严重
  minContentChars?: number;
  // M1-质量门：记忆内容最大长度（按清理后字符计；默认 300）
  maxContentChars?: number;
}

export const DEFAULT_EXTRACT_CONFIDENCE: Record<
  'user_explicit' | 'user_correction' | 'project_fact',
  number
> = {
  user_explicit: 1.0,
  user_correction: 0.9,
  project_fact: 0.7,
};

// M1-质量门：最小有效长度。低于此长度（清理后字符）一律丢弃。
//   4 字符起步：足以过滤「太多」「读」「冒号」这种单字/2 字残片，但保留
//   「用 pnpm」「禁止 X」这类合理短指令。复杂指令通常远超此长度。
export const DEFAULT_MIN_CONTENT_CHARS = 4;
// 清理后最大长度（超过则截断）
export const DEFAULT_MAX_CONTENT_CHARS = 300;

// M1-质量门：清理记忆内容残片。
//   历史问题：助手消息被一并抽取 → 「下钻」「读」单字、「同时跑两个吗？不…」模型独白、
//   「pool」得读注释），但**更安全**：…Markdown 片段带引号 / 反引号 / 星号污染入库。
//   本函数做：去首尾的 Markdown 噪声 / 反引号 / 配对引号、压缩空白、
//   去除首尾中英文标点、剔除「客套 / 独白前缀」。
//   返回清理后字符串；若清理后为空或长度不足返回 null。
export function cleanMemoryContent(
  raw: string,
  opts: { minChars?: number; maxChars?: number } = {},
): string | null {
  const minChars = opts.minChars ?? DEFAULT_MIN_CONTENT_CHARS;
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CONTENT_CHARS;
  let s = raw.normalize('NFKC');
  // 1) 拆 Markdown 强标记 / 链接 / 代码（保留可读性）
  s = s.replace(/`+/g, '');
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1');
  s = s.replace(/\*([^*]+)\*/g, '$1');
  s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  // 2) 剔除配对的 ASCII / 全角 / 弯引号
  s = s.replace(/[“”"’']/g, '');
  // 3) 折叠空白
  s = s
    .replace(/[\t ]+/g, ' ')
    .replace(/\s*\n\s*/g, ' ')
    .trim();
  // 4) 去除首尾成对无主标点
  s = s.replace(/^[「」『』（）()、，。：；！？!?…—–—]+/, '');
  s = s.replace(/[「」『』（）()、，。：；！？!?…—–—]+$/, '');
  s = s.trim();
  // 5) 短句以客套词开头 → 视作低质独白，不入库
  const monologuePrefix = /^(不要|不用|别|请|好的|是|嗯|啊|哦|是是是|了解|明白)\b/;
  if (monologuePrefix.test(s) && s.length <= 20) {
    return null;
  }
  // 6) 长度门槛
  if (s.length < minChars) return null;
  if (s.length > maxChars) s = s.slice(0, maxChars).trim();
  return s;
}

// 简化版相似度（仅文本）
function textSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const ta = new Set(
    a
      .toLowerCase()
      .split(/[^a-z0-9一-鿿]+/)
      .filter(Boolean),
  );
  const tb = new Set(
    b
      .toLowerCase()
      .split(/[^a-z0-9一-鿿]+/)
      .filter(Boolean),
  );
  if (ta.size === 0 && tb.size === 0) return 1;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  const union = ta.size + tb.size - inter;
  return union === 0 ? 0 : inter / union;
}

export function extractMemoryCandidates(
  input: ExtractInput,
  opts: ExtractOptions = {},
): ExtractOutputItem[] {
  // M1-质量门：assistant 文本不产出候选（模型独白污染的最大来源）；
  //   unknown 视为 user（向后兼容：旧调用方未传 source 时仍能跑出候选，
  //   单测也兼容；新调用方按契约应显式传 source='user'）。
  if (input.source === 'assistant') return [];
  const includeExplicit = opts.includeExplicit !== false;
  const includeCorrection = opts.includeCorrection !== false;
  const includeProjectFact = opts.includeProjectFact !== false;
  const threshold = opts.dedupeThreshold ?? 0.92;
  const minChars = opts.minContentChars ?? DEFAULT_MIN_CONTENT_CHARS;
  const maxChars = opts.maxContentChars ?? DEFAULT_MAX_CONTENT_CHARS;
  const conf = { ...DEFAULT_EXTRACT_CONFIDENCE, ...(opts.confidenceBySource ?? {}) };

  const all: DetectionHit[] = [];
  if (includeExplicit) all.push(...detectExplicitInstruction(input.text));
  if (includeCorrection) all.push(...detectUserCorrection(input.text));
  if (includeProjectFact) all.push(...detectProjectFact(input.text));

  const existing = opts.existing ?? [];
  const out: ExtractOutputItem[] = [];
  // M1-质量门：同批内跨 kind 去重（按清理后内容），避免同一次输入产生两条
  //   kind=user_preference + content='...' 和 kind=correction + content='...' 的近似重复
  const seenInBatch = new Set<string>();
  for (const hit of all) {
    const cleaned = cleanMemoryContent(hit.content, { minChars, maxChars });
    if (cleaned === null) continue;
    // §7.6 守则 1：去重（high-similarity 命中 → 不入输出）
    const dup = existing.find((e) => textSimilarity(e.content, cleaned) >= threshold);
    if (dup) continue;
    if (seenInBatch.has(cleaned)) continue;
    seenInBatch.add(cleaned);

    const source: ExtractOutputItem['source'] =
      hit.trigger.type === 'explicit_instruction'
        ? 'user_explicit'
        : hit.trigger.type === 'user_correction'
          ? 'user_correction'
          : 'project_fact';

    out.push({
      kind: hit.trigger.kind,
      content: cleaned,
      source,
      confidence: conf[source],
      trigger: hit.trigger,
    });
  }
  return out;
}

// ─── 5. compactor reflect 适配器 ─────────────────────
// §7.6 reflect 流程：run 结束由 compactor 模型调用 extractMemoryCandidates
//   本函数从 LLM 抽取的"候选文本" + 类型元数据合成 ExtractOutputItem 列表
export interface ReflectCandidate {
  content: string;
  kind: MemoryKind;
  reason?: string;
}

export function reflectCandidatesToItems(
  candidates: readonly ReflectCandidate[],
  opts?: { now?: IsoTimestamp },
): ExtractOutputItem[] {
  const now = opts?.now ?? (new Date().toISOString() as IsoTimestamp);
  void now;
  return candidates.map((c) => ({
    kind: c.kind,
    content: c.content.slice(0, 300),
    source: 'user_explicit' as const,
    confidence: 0.5,
    trigger: { type: 'project_fact' as const, matched: c.content, kind: c.kind },
  }));
}

// ─── 6. 工厂 ─────────────────────────────────────────
export function createMemoryExtractor(
  opts?: ExtractOptions,
): (input: ExtractInput) => ExtractOutputItem[] {
  return (input: ExtractInput) => extractMemoryCandidates(input, opts);
}
