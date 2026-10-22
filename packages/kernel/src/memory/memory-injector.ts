// SPEC §7.7 / §19 M3-10 — MemoryInjector
//   渲染进 system prompt 的格式 + 预算裁剪 + 省略计数
//   关键不变量：
//     1) 确定性排序（pinned → layer 优先级 project > longterm → id 升序）
//     2) 同输入两次渲染字节完全相同 → cachePrefixHash 稳定（§10.5）
//     3) 超预算时按 score 裁剪尾部，被裁条目进入 omittedCount
//     4) pinned 条目无条件注入（受预算硬约束外）
//
// 注入预算：cfg.memory.injectionCap（默认 0.05 × window）
// score 公式（§7.7 规范性）：confidence*0.4 + relevance*0.45 + recency*0.15

import type {
  IsoTimestamp,
  MemoryEntry,
  MemoryInjection,
  MemoryKind,
  MemoryLayer,
  TokenCount,
} from '@shanhai/contracts';
import { estimateCharsToTokens } from '@shanhai/providers';

export interface MemoryInjectionBudget {
  // 上下文窗口总 token 数（来自 cfg.memory.injectionCapRatio = 0.05）
  contextWindowTokens: TokenCount;
  // 本次注入允许的最大 token 数（默认 = contextWindowTokens * 0.05）
  capTokens: TokenCount;
}

export interface MemoryRelevance {
  entryId: string;
  relevance: number; // 0..1
}

export interface InjectorInput {
  // 候选条目（已按 MemoryService.recall 拉取，但未排序未裁剪）
  candidates: MemoryEntry[];
  // 相关性分数（来自 hybrid recall 向量/BM25 通道；M3-09 接）
  relevance?: MemoryRelevance[];
  // 当前意图文本（用于解释 omission 原因；纯辅助，不影响排序）
  intentText?: string;
}

export interface InjectorOptions {
  budget: MemoryInjectionBudget;
  // 同 §16.2 cap 配置；显式 override 用于单测
  capTokens?: TokenCount;
  capRatio?: number;
}

export const MEMORY_INJECTION_CAP_RATIO_DEFAULT = 0.05;
export const PROJECT_KNOWLEDGE_CAP_RATIO_DEFAULT = 0.08;

// ─── 1. 排序 ─────────────────────────────────────────
// §7.7 确定性排序：pinned 最先（组内按 id 升序，保证缓存前缀字节稳定），
//   非 pinned 再按 layer 优先级 project > longterm，同层按 id 升序
export function sortForInjection(entries: readonly MemoryEntry[]): MemoryEntry[] {
  return [...entries].sort(compareForInjection);
}

function compareForInjection(a: MemoryEntry, b: MemoryEntry): number {
  const pa = a.status === 'pinned' ? 0 : 1;
  const pb = b.status === 'pinned' ? 0 : 1;
  if (pa !== pb) return pa - pb;
  if (pa === 0) return compareIdAsc(a, b);
  return compareLayerThenId(a, b);
}

function compareLayerThenId(a: MemoryEntry, b: MemoryEntry): number {
  const la = layerPriority(a.layer);
  const lb = layerPriority(b.layer);
  if (la !== lb) return la - lb;
  return compareIdAsc(a, b);
}

function compareIdAsc(a: MemoryEntry, b: MemoryEntry): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function layerPriority(layer: MemoryLayer): number {
  if (layer === 'project') return 0;
  if (layer === 'longterm') return 1;
  return 2;
}

// ─── 2. score 公式（§7.7 / P3）───────────────────────
// confidence*0.3 + relevance*0.4 + utility*0.2 + recency*0.1
//   P3：utility = 归因得到的「是否真的有用」，与 confidence（可信度）分离
function computeScore(entry: MemoryEntry, relevance: number, now: number): number {
  const confidence = clamp01(entry.confidence);
  const utility = clamp01(entry.utility ?? 0.5);
  const rel = clamp01(relevance);
  const recency = entry.lastHitAt
    ? 1 / (1 + (now - Date.parse(entry.lastHitAt)) / 86_400_000)
    : entry.createdAt
      ? 1 / (1 + (now - Date.parse(entry.createdAt)) / 86_400_000)
      : 0.3;
  const rec = clamp01(recency);
  return confidence * 0.3 + rel * 0.4 + utility * 0.2 + rec * 0.1;
}

function clamp01(v: number): number {
  if (Number.isNaN(v)) return 0;
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}

// ─── 3. 渲染为 system 注入块 ────────────────────────
// §7.7 规范性格式：
//   <memory>
//   <!-- 项目约定 -->
//   - [project/强制] ...
//   <!-- 用户偏好 -->
//   - [longterm/风格] ...
//   </memory>
// 确定性字符串构造；不允许随机或时间戳进入 block
function pushMemorySection(
  buf: string[],
  comment: string,
  entries: readonly MemoryEntry[],
  tagFor: (e: MemoryEntry) => string,
  trailingBlank: boolean,
): void {
  if (entries.length === 0) return;
  buf.push(comment);
  for (const e of entries) buf.push(formatLine(e, tagFor(e)));
  if (trailingBlank) buf.push('');
}

export function renderMemoryBlock(entries: readonly MemoryEntry[]): string {
  if (entries.length === 0) return '<memory></memory>';

  const pinned: MemoryEntry[] = [];
  const projects: MemoryEntry[] = [];
  const longterm: MemoryEntry[] = [];
  for (const e of entries) {
    if (e.status === 'pinned') {
      pinned.push(e);
    } else if (e.layer === 'project') {
      projects.push(e);
    } else if (e.layer === 'longterm') {
      longterm.push(e);
    }
  }

  const buf: string[] = ['<memory>'];

  // pinned 段：单独标签，便于 UI 高亮
  pushMemorySection(buf, '<!-- 永久保留 -->', pinned, (e) => `pinned/${labelFor(e.kind)}`, true);
  pushMemorySection(buf, '<!-- 项目约定 -->', projects, () => 'project/强制', true);
  pushMemorySection(
    buf,
    '<!-- 用户偏好 -->',
    longterm,
    (e) => `longterm/${labelFor(e.kind)}`,
    false,
  );

  buf.push('</memory>');
  return buf.join('\n');
}

function formatLine(e: MemoryEntry, tag: string): string {
  return `- [${tag}] ${escapePromptText(e.content)}`;
}

/**
 * 记忆正文来自用户 / 模型 / 外部工具，必须当成纯数据渲染：
 *   - `<` / `>` / `&` 转义，防止 `</memory>` / `</memory_pack>` 提前闭合标签
 *   - 换行压平成空格，保证一条记忆只占一行（确定性 & 不可插入伪指令行）
 */
export function escapePromptText(text: string): string {
  return text
    .replace(/\r?\n/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function labelFor(kind: MemoryKind): string {
  const map: Record<MemoryKind, string> = {
    user_preference: '偏好',
    correction: '纠正',
    code_style: '风格',
    project_convention: '约定',
    architecture_fact: '架构',
    api_contract: '接口',
    workflow: '流程',
    pitfall: '坑',
    decision: '决策',
    environment: '环境',
  };
  return map[kind];
}

// ─── 4. 预算裁剪 ─────────────────────────────────────
// §7.7 注入预算裁剪：
//   1) pinned 条目无条件保留（除非超过硬上限 capTokens * 2）
//   2) 其余按 score 排序取 top（score 相同则按 layer 优先级 + id 升序保证确定性），
//      累加 token 数，超 cap 即停；kept 保持 score 序（高 relevance 在前）
//   3) 被裁条目计入 omittedCount + omittedIds（用于 trace / 调优）
export interface PruneResult {
  kept: MemoryEntry[];
  omitted: MemoryEntry[];
  omittedIds: string[];
}

export function pruneByBudget(
  entries: readonly MemoryEntry[],
  capTokens: TokenCount,
  opts: { relevance?: MemoryRelevance[]; now?: () => IsoTimestamp } = {},
): PruneResult {
  const now = opts.now ?? (() => new Date().toISOString() as IsoTimestamp);
  const nowMs = Date.parse(now());

  // 1. 分组 pinned / others
  const pinned: MemoryEntry[] = [];
  const others: MemoryEntry[] = [];
  for (const e of entries) {
    if (e.status === 'pinned') pinned.push(e);
    else others.push(e);
  }

  // 2. 计算 score（others）；同分用 layer + id 兜底，保证同输入两次结果一致
  const relMap = new Map<string, number>();
  for (const r of opts.relevance ?? []) relMap.set(r.entryId, r.relevance);
  const scored = others
    .map((e) => ({ entry: e, score: computeScore(e, relMap.get(e.id) ?? 0, nowMs) }))
    .sort((a, b) => b.score - a.score || compareLayerThenId(a.entry, b.entry));

  // 3. pinned 先按确定性顺序入 kept（强约束：cap*2 硬上限以防 prompt cache 全炸）
  const hardCap = capTokens * 2;
  const keptPinned: MemoryEntry[] = [];
  const keptOthers: MemoryEntry[] = [];
  const omitted: MemoryEntry[] = [];
  let usedTokens = 0;
  for (const e of sortForInjection(pinned)) {
    const t = estimateEntryTokens(e);
    if (usedTokens + t > hardCap) {
      omitted.push(e);
      continue;
    }
    keptPinned.push(e);
    usedTokens += t;
  }

  // 4. 其余按 score 顺序取，累加 token，超 cap 即停
  for (const s of scored) {
    const t = estimateEntryTokens(s.entry);
    if (usedTokens + t > capTokens) {
      omitted.push(s.entry);
      continue;
    }
    keptOthers.push(s.entry);
    usedTokens += t;
  }

  return {
    kept: [...keptPinned, ...keptOthers],
    omitted,
    omittedIds: omitted.map((e) => e.id),
  };
}

// ─── 5. 单条 token 估算（粗）────────────────────────
// entry content + tag + 换行；不含 detail（detail 不入 block）
export function estimateEntryTokens(e: MemoryEntry): TokenCount {
  const text = `${e.content} (${labelFor(e.kind)})`;
  return estimateCharsToTokens(text);
}

// ─── 6. MemoryInjector 顶层 ─────────────────────────
export class MemoryInjector {
  private readonly capRatio: number;

  constructor(opts?: { capRatio?: number }) {
    this.capRatio = opts?.capRatio ?? MEMORY_INJECTION_CAP_RATIO_DEFAULT;
  }

  // §7.7 顶层入口：从候选 → 注入块
  inject(input: InjectorInput, opts: InjectorOptions): MemoryInjection {
    const cap = opts.capTokens ?? Math.floor(opts.budget.contextWindowTokens * this.capRatio);
    const { kept, omittedIds } = pruneByBudget(input.candidates, cap, {
      ...(input.relevance ? { relevance: input.relevance } : {}),
    });
    const block = renderMemoryBlock(kept);
    return {
      entries: kept,
      tokens: estimateCharsToTokens(block) as TokenCount,
      renderedBlock: block,
      omittedCount: omittedIds.length,
    };
  }

  // §7.7 纯函数版（便于单测 + 嵌套调用）
  render(input: InjectorInput, opts: InjectorOptions): MemoryInjection {
    return this.inject(input, opts);
  }
}

// ─── 7. 工厂 ─────────────────────────────────────────
export function createMemoryInjector(opts?: { capRatio?: number }): MemoryInjector {
  return new MemoryInjector(opts);
}

// ─── 8. helpers（暴露给 M3-17 UI 高亮）─────────────
export function deriveOmittedEntries(
  candidates: readonly MemoryEntry[],
  kept: readonly MemoryEntry[],
): MemoryEntry[] {
  const keptIds = new Set(kept.map((e) => e.id));
  return candidates.filter((e) => !keptIds.has(e.id));
}
