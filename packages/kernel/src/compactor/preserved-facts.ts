// SPEC §6.2 / §7.3 — 压缩摘要里的「不可遗忘事实」（PreservedFact）解析
//
// 与压缩器约定：摘要正文之后可选追加一段结构化事实清单：
//
//   摘要正文……
//   FACTS: [{"kind":"decision","text":"用 pnpm 管理依赖","refs":[]}]
//
// 设计取舍：
//   1) 解析失败绝不连累摘要 —— facts=[] 即可，正文照常使用（§0.1 硬规则 10：失败不阻断主链路）；
//   2) 只接受白名单 kind 与有限长度文本，避免把模型幻觉整段塞进工作记忆；
//   3) refs 只保留约定字段（filePath / symbol / toolCallId），其余丢弃。

import type { PreservedFact, ToolCallId } from '@shanhai/contracts';

export const PRESERVED_FACTS_MARKER = 'FACTS:';

/** 单次压缩最多回填多少条事实（防止摘要里塞爆工作记忆）。 */
export const MAX_PRESERVED_FACTS = 20;
/** 单条事实文本上限（与 scratchpad / todo 的 300 字上限一致）。 */
export const MAX_PRESERVED_FACT_CHARS = 300;

const ALLOWED_KINDS: ReadonlySet<PreservedFact['kind']> = new Set([
  'decision',
  'file_changed',
  'constraint',
  'todo',
  'error_resolved',
  'api_contract',
  'user_preference',
]);

export interface ParsedCompactionSummary {
  /** 去掉 FACTS 段后的摘要正文（可能为空串，由调用方决定是否回退） */
  summary: string;
  facts: PreservedFact[];
}

/** 解析「摘要 + FACTS: [...]」约定格式；无标记时 summary=原文、facts=[]。 */
export function parsePreservedFacts(text: string): ParsedCompactionSummary {
  const idx = text.lastIndexOf(PRESERVED_FACTS_MARKER);
  if (idx < 0) return { summary: text.trim(), facts: [] };
  return {
    summary: text.slice(0, idx).trim(),
    facts: parseFactsJson(text.slice(idx + PRESERVED_FACTS_MARKER.length)),
  };
}

function parseFactsJson(raw: string): PreservedFact[] {
  const start = raw.indexOf('[');
  const end = raw.lastIndexOf(']');
  if (start < 0 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const facts: PreservedFact[] = [];
  for (const item of parsed) {
    const fact = toPreservedFact(item);
    if (!fact) continue;
    facts.push(fact);
    if (facts.length >= MAX_PRESERVED_FACTS) break;
  }
  return facts;
}

function toPreservedFact(raw: unknown): PreservedFact | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const kind = obj['kind'];
  if (typeof kind !== 'string' || !ALLOWED_KINDS.has(kind as PreservedFact['kind'])) return null;
  const text = typeof obj['text'] === 'string' ? obj['text'].trim() : '';
  if (text.length === 0) return null;
  return {
    kind: kind as PreservedFact['kind'],
    text: text.length > MAX_PRESERVED_FACT_CHARS ? text.slice(0, MAX_PRESERVED_FACT_CHARS) : text,
    refs: toRefs(obj['refs']),
  };
}

function toRefs(raw: unknown): PreservedFact['refs'] {
  if (!Array.isArray(raw)) return [];
  const refs: PreservedFact['refs'] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const ref: PreservedFact['refs'][number] = {};
    if (typeof r['filePath'] === 'string' && r['filePath'].length > 0) ref.filePath = r['filePath'];
    if (typeof r['symbol'] === 'string' && r['symbol'].length > 0) ref.symbol = r['symbol'];
    if (typeof r['toolCallId'] === 'string' && r['toolCallId'].length > 0) {
      ref.toolCallId = r['toolCallId'] as ToolCallId;
    }
    if (Object.keys(ref).length > 0) refs.push(ref);
  }
  return refs;
}
