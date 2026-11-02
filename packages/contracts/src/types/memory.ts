import type { IsoTimestamp, MemoryId, MessageId, RunId, SessionId, TokenCount } from './ids.ts';

export type MemoryLayer = 'working' | 'longterm' | 'project';

export type MemoryKind =
  | 'user_preference'
  | 'correction'
  | 'code_style'
  | 'project_convention'
  | 'architecture_fact'
  | 'api_contract'
  | 'workflow'
  | 'pitfall'
  | 'decision'
  | 'environment';

export type MemoryStatus = 'candidate' | 'active' | 'pinned' | 'archived' | 'rejected';

// ─── P4 触发式记忆 ───────────────────────────────────
//   trigger 让记忆不依赖「语义相似」也能命中：
//     * command          用户输入 / 即将执行的命令前缀
//     * error_signature  工具失败输出的正则片段
//     * file_glob        即将读写的文件路径
export type MemoryTrigger =
  | { type: 'command'; command: string }
  | { type: 'error_signature'; pattern: string }
  | { type: 'file_glob'; glob: string };

export interface MemoryScope {
  userId?: string;
  projectKey?: string;
  sessionId?: SessionId;
  filePathGlob?: string;
}

export type MemorySource =
  | { type: 'user_explicit'; messageId: MessageId }
  | { type: 'user_correction'; messageId: MessageId }
  | { type: 'agent_reflection'; runId: RunId }
  | { type: 'file_import'; path: string }
  | { type: 'pattern_mining'; occurrences: number };

export interface MemoryEntry {
  id: MemoryId;
  layer: MemoryLayer;
  kind: MemoryKind;
  content: string;
  detail?: string;
  scope: MemoryScope;
  status: MemoryStatus;
  confidence: number;
  hitCount: number;
  lastHitAt: IsoTimestamp | null;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
  source: MemorySource;
  supersedes: MemoryId | null;
  embeddingKey: string | null;
  tags: string[];
  // P3 价值闭环：utility ∈ [0,1]；confirmations / contradictions 是 Beta 校准计数
  utility?: number;
  confirmations?: number;
  contradictions?: number;
  // P4 触发式记忆（缺省 = 纯语义召回）
  trigger?: MemoryTrigger;
}

export interface MemoryQuery {
  text: string;
  layer?: MemoryLayer[];
  kind?: MemoryKind[];
  scope: MemoryScope;
  filePath?: string;
  limit: number;
  minConfidence: number;
  strategy: 'semantic' | 'keyword' | 'hybrid';
}

// 召回通道贡献（用于曝光日志 / UI「为什么注入这条」）
export interface MemoryRecallChannelScores {
  fts: number;
  vector: number;
  prior: number;
}

export interface MemoryRecallHitMeta {
  entryId: MemoryId;
  rank: number;
  score: number;
  channels: MemoryRecallChannelScores;
}

export interface MemoryInjection {
  entries: MemoryEntry[];
  tokens: TokenCount;
  renderedBlock: string;
  omittedCount: number;
  // 召回命中明细（§7.7 hybrid recall）；缺省 = 未走 hybrid 通道
  hits?: MemoryRecallHitMeta[];
}

// ─── P3 价值闭环 ─────────────────────────────────────
export type MemoryFeedbackSignal = 'useful' | 'not_useful';

export interface MemoryFeedbackInput {
  id: MemoryId;
  signal: MemoryFeedbackSignal;
  note?: string;
  // 'user'（默认）= 用户在面板点赞/点踩（强信号）
  // 'model'      = 模型根据用户口头确认调用工具（弱信号，避免自激）
  source?: 'user' | 'model';
}

// 「为什么注入这条」：最近一次曝光的可解释视图
export interface MemoryExposureView {
  runId: string | null;
  sessionId: string;
  turnIndex: number;
  zone: string;
  rank: number;
  score: number;
  channels: MemoryRecallChannelScores;
  tokens: number;
  injected: boolean;
  createdAt: IsoTimestamp;
}

// ─── P4 固化 / 待确认队列 ───────────────────────────
export type MemoryReviewReason = 'conflict' | 'duplicate' | 'low_confidence' | 'consolidation';
export type MemoryReviewAction = 'keep_a' | 'keep_b' | 'merge' | 'discard';
export type MemoryReviewStatus = 'pending' | 'approved' | 'rejected' | 'auto_resolved';

export interface MemoryReviewItem {
  id: string;
  scopeKey: string;
  kind: MemoryKind;
  reason: MemoryReviewReason;
  entryIds: MemoryId[];
  suggestedAction: MemoryReviewAction;
  summary: string;
  status: MemoryReviewStatus;
  createdAt: IsoTimestamp;
  resolvedAt: IsoTimestamp | null;
}

// 固化记录：canonical 条目由哪些 source 合并而来；revertedAt 非空 = 已回滚
export interface MemoryConsolidationRecord {
  id: string;
  scopeKey: string;
  canonicalId: MemoryId;
  sourceIds: MemoryId[];
  // 回滚时恢复原状态（缺省 = candidate）
  sourceStatuses?: Record<string, MemoryStatus>;
  strategy: 'merge' | 'conflict_resolve';
  createdAt: IsoTimestamp;
  revertedAt: IsoTimestamp | null;
}

export interface MemoryConsolidationReport {
  scopeKey: string;
  dryRun: boolean;
  // true = 已有另一个固化任务在跑（进程内/跨进程锁未获取）
  skipped?: boolean;
  clusters: number;
  merged: number;
  conflicted: number;
  reviewQueued: number;
  archived: number;
  canonicalIds: MemoryId[];
  proposals: MemoryAgentsProposal[];
}

export interface MemoryAgentsProposal {
  kind: MemoryKind;
  content: string;
  support: number;
  markdown: string;
}

// 待确认队列 / 固化 / Pack 的 IPC 视图
export interface MemoryPackSummary {
  id: string;
  version: number;
  contentHash: string;
  tokens: number;
  entryCount: number;
  status: 'published' | 'retired';
  publishedAt: IsoTimestamp;
  renderedText: string;
  pinned: boolean;
}

// ─── 1. 写入输入（§7.6 / §19 M3-06）──────────────────────
// §7.6 写入触发 5 种源 + 4 种写入守则（去重/冲突消解/原子性/禁止）
export interface MemoryWriteInput {
  layer: MemoryLayer;
  kind: MemoryKind;
  content: string;
  detail?: string;
  scope: MemoryScope;
  status?: MemoryStatus;
  confidence?: number;
  source: MemorySource;
  tags?: string[];
  // P4：触发式记忆（可选）
  trigger?: MemoryTrigger;
  // §7.6 去重阈值（默认 0.92）；高相似度命中已有条目 → 更新而非新建
  dedupeThreshold?: number;
}

export interface MemoryWriteResult {
  entry: MemoryEntry;
  // 'created' = 新建；'updated' = 命中已有条目后更新（§7.6 去重守则 1）
  action: 'created' | 'updated';
  // 更新时原条目 id（updated 时返回；created 时 = entry.id）
  previousId?: MemoryId;
}

export interface MemoryUpdate {
  content?: string;
  detail?: string;
  status?: MemoryStatus;
  confidence?: number;
  tags?: string[];
}

// ─── 2. 列表/过滤（§7.8 记忆面板 + UI）────────────────
export interface MemoryFilter {
  layer?: MemoryLayer[];
  kind?: MemoryKind[];
  status?: MemoryStatus[];
  scope?: MemoryScope;
  searchText?: string;
  limit?: number;
}

// ─── 3. Markdown 双写（§7.4 / §19 M3-06）──────────────────
// §7.4 长期记忆规范性格式：YAML frontmatter + 正文（content/detail）
//   持久化到 `<userData>/memory/<kind>/<id>.md`，与 SQLite memory 表双写
//   解析与序列化是双向可逆的纯函数（不依赖文件系统 / 数据库）
export interface MemoryMarkdown {
  frontmatter: {
    id: MemoryId;
    layer: MemoryLayer;
    kind: MemoryKind;
    status: MemoryStatus;
    confidence: number;
    created: IsoTimestamp;
    updated: IsoTimestamp;
    tags: string[];
  };
  content: string;
  detail?: string;
}

// ─── 4. 反射输入（§7.6 / §19 M3-12 / M3-06）─────────────
// run 结束时 compactor 抽取候选；本卡先实现 extract skeleton（产 candidate 列表）
export interface ReflectContext {
  runId: RunId;
  sessionId: SessionId;
  projectKey?: string;
  userId?: string;
  // 由 compactor 输出的候选条目（§7.6 触发「运行结束反思」）
  candidates: MemoryWriteInput[];
}

// ─── 5. 工作记忆组件（§7.3 / M3-08 / M3-06 骨架）──────
// §7.3 四组件：Scratchpad / TodoStore / FileTouchSet / OpenQuestions
export type WorkingMemoryComponent = 'scratchpad' | 'todo' | 'file_touch' | 'open_question';

// §7.3 Scratchpad 条目（自由文本，最长 300 字）
export interface ScratchpadItem {
  id: string;
  text: string;
  updatedAt: IsoTimestamp;
}

// §7.3 TodoStore 条目
export type TodoStatus = 'pending' | 'in_progress' | 'done' | 'cancelled';
export type TodoPriority = 'low' | 'medium' | 'high';
/** 任务来源：user=用户明确要求 / model=模型规划 / compaction=压缩回填（仅存档）。 */
export type TodoSource = 'user' | 'model' | 'compaction';
export interface TodoItem {
  id: string;
  content: string;
  status: TodoStatus;
  priority: TodoPriority;
  updatedAt: IsoTimestamp;
  /**
   * 清单内稳定顺序（0 起）。updated_at 在同一毫秒内批量写入时相等，
   * 不能作为排序依据（ADR-0019 后续修复：P0-2）。
   */
  position?: number;
  /** 任务来源；缺省 = 历史数据（legacy）。 */
  source?: TodoSource;
  /**
   * 计划代际：新用户消息开启新代际（+1）。
   *   注入 / 任务条只展示当前代际；旧代际未完成项被归档，不再推进。
   *   缺省 / 0 = legacy（旧数据）。
   */
  planEpoch?: number;
  /** true = 已归档（旧代际未完成项）；不注入、不出现在任务条与 todo_read。 */
  archived?: boolean;
}

// §7.3 FileTouchSet 条目
export type FileTouchOp = 'read' | 'write' | 'delete' | 'move';
export interface FileTouchItem {
  path: string;
  op: FileTouchOp;
  count: number;
  lastAt: IsoTimestamp;
  summary?: string;
}

// §7.3 OpenQuestions 条目
export interface OpenQuestionItem {
  id: string;
  question: string;
  context?: string;
  updatedAt: IsoTimestamp;
}

// 单组件的 union（避免运行时根据 component 字符串动态分发类型）
export type WorkingMemoryItem =
  | { component: 'scratchpad'; key: string; payload: ScratchpadItem }
  | { component: 'todo'; key: string; payload: TodoItem }
  | { component: 'file_touch'; key: string; payload: FileTouchItem }
  | { component: 'open_question'; key: string; payload: OpenQuestionItem };

export interface WorkingMemorySnapshot {
  sessionId: SessionId;
  scratchpad: ScratchpadItem[];
  todos: TodoItem[];
  fileTouches: FileTouchItem[];
  openQuestions: OpenQuestionItem[];
  updatedAt: IsoTimestamp;
}

// ─── 6. 配置默认值（§16.2 / §19 M3-06）────────────────
export interface MemoryPolicy {
  // §16.2 默认值
  longtermMaxActive: number; // 默认 2000
  archiveRatio: number; // 默认 0.10（最低 10% 归档）
  injectionCapRatio: number; // 默认 0.05 × window
  projectKnowledgeCapRatio: number; // 默认 0.08 × window
  dedupeThreshold: number; // 默认 0.92
  maxContentChars: number; // 默认 300
}

export const DEFAULT_MEMORY_POLICY: MemoryPolicy = {
  longtermMaxActive: 2000,
  archiveRatio: 0.1,
  injectionCapRatio: 0.05,
  projectKnowledgeCapRatio: 0.08,
  dedupeThreshold: 0.92,
  maxContentChars: 300,
};

// ─── 7. Markdown 双写解析（§7.4 / §19 M3-06）────────────
// §7.4 长期记忆 Markdown 格式示例（§7.4 规范性）
// ---
// id: mem_01J8ZK...
// kind: user_preference
// status: active
// confidence: 0.9
// created: 2026-09-23T10:12:00.000Z
// updated: 2026-09-23T10:12:00.000Z
// tags: [tooling, package-manager]
// ---
// 用户偏好用 pnpm 而非 npm/yarn 管理依赖。
//
// ## 上下文
// 在 2026-09-20 的会话中，用户纠正了 Agent 使用 `npm install` 的行为。
//
// 单条记忆解析：
//   * `## 上下文` 段（不区分大小写、空格变体）以下为 detail 字段
//   * 其余（含 ## 上文）作为 content 字段
export interface ParsedMemoryMarkdown {
  ok: true;
  value: MemoryMarkdown;
}

export interface ParseMemoryMarkdownError {
  ok: false;
  reason:
    | 'missing_frontmatter'
    | 'invalid_frontmatter'
    | 'missing_id'
    | 'missing_kind'
    | 'invalid_value';
  field?: string;
  message: string;
}

export type ParseMemoryMarkdownResult = ParsedMemoryMarkdown | ParseMemoryMarkdownError;

// 拆分 frontmatter 分隔符：返回 { fm, body } 或结构化解析错误（降低 parseMemoryMarkdown 认知复杂度）
function splitFrontmatter(text: string): { fm: string; body: string } | ParseMemoryMarkdownError {
  if (!text.includes('---')) {
    return { ok: false, reason: 'missing_frontmatter', message: 'no frontmatter delimiter found' };
  }
  // 简单 frontmatter 解析（首两个 --- 之间的 YAML）
  const parts = text.split(/^---\s*$/m);
  if (parts.length < 3) {
    return {
      ok: false,
      reason: 'invalid_frontmatter',
      message: 'frontmatter must be enclosed by --- delimiters',
    };
  }
  const fm = parts[1];
  if (!fm) {
    return { ok: false, reason: 'invalid_frontmatter', message: 'empty frontmatter' };
  }
  return { fm, body: parts.slice(2).join('\n---\n').trim() };
}

function parseFrontmatterFields(fm: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const line of fm.split('\n')) {
    const m = line.match(/^([a-zA-Z_]+)\s*:\s*(.*)$/);
    if (m?.[1] && m[2] !== undefined) {
      fields[m[1]] = m[2].trim();
    }
  }
  return fields;
}

function parseTagsField(tagsStr: string): string[] | ParseMemoryMarkdownError {
  try {
    return JSON.parse(tagsStr) as string[];
  } catch {
    return {
      ok: false,
      reason: 'invalid_value',
      field: 'tags',
      message: `tags must be a JSON array, got: ${tagsStr}`,
    };
  }
}

// 拆分 content 与 detail（## 上下文 / ## Context 段以下为 detail）
function splitContentDetail(body: string): { content: string; detail?: string } {
  const contextMatch = body.match(/^##\s*(?:上下文|Context|context)\s*$/m);
  if (!contextMatch || contextMatch.index === undefined) {
    return { content: body };
  }
  const idx = contextMatch.index;
  const content = body.slice(0, idx).trim();
  const detail = body.slice(idx + contextMatch[0].length).trim();
  return detail === '' ? { content } : { content, detail };
}

// 纯函数：解析 MemoryMarkdown 文本 → 结构化对象
export function parseMemoryMarkdown(text: string): ParseMemoryMarkdownResult {
  const split = splitFrontmatter(text);
  if ('ok' in split) return split;
  const fields = parseFrontmatterFields(split.fm);
  const id = fields['id'];
  const kind = fields['kind'];
  if (!id)
    return { ok: false, reason: 'missing_id', field: 'id', message: 'frontmatter.id is required' };
  if (!kind) {
    return {
      ok: false,
      reason: 'missing_kind',
      field: 'kind',
      message: 'frontmatter.kind is required',
    };
  }
  const layer = (fields['layer'] as MemoryLayer) || 'longterm';
  const status = (fields['status'] as MemoryStatus) || 'active';
  const confidence = Number(fields['confidence'] ?? 0.5);
  const created = fields['created'] ?? new Date().toISOString();
  const updated = fields['updated'] ?? created;
  const tags = parseTagsField(fields['tags'] ?? '[]');
  if ('ok' in tags) return tags;
  const { content, detail } = splitContentDetail(split.body);

  return {
    ok: true,
    value: {
      frontmatter: {
        id: id as MemoryId,
        layer,
        kind: kind as MemoryKind,
        status,
        confidence,
        created: created as IsoTimestamp,
        updated: updated as IsoTimestamp,
        tags,
      },
      content,
      ...(detail !== undefined ? { detail } : {}),
    },
  };
}

// 纯函数：MemoryMarkdown → Markdown 文本
export function serializeMemoryMarkdown(m: MemoryMarkdown): string {
  const lines: string[] = ['---'];
  lines.push(`id: ${m.frontmatter.id}`);
  lines.push(`layer: ${m.frontmatter.layer}`);
  lines.push(`kind: ${m.frontmatter.kind}`);
  lines.push(`status: ${m.frontmatter.status}`);
  lines.push(`confidence: ${m.frontmatter.confidence}`);
  lines.push(`created: ${m.frontmatter.created}`);
  lines.push(`updated: ${m.frontmatter.updated}`);
  lines.push(`tags: ${JSON.stringify(m.frontmatter.tags)}`);
  lines.push('---');
  lines.push('');
  lines.push(m.content);
  if (m.detail) {
    lines.push('');
    lines.push('## 上下文');
    lines.push(m.detail);
  }
  return lines.join('\n');
}

// ─── 8. 记忆判定 helper ─────────────────────────────────
export function isLongtermLayer(layer: MemoryLayer): boolean {
  return layer === 'longterm';
}

export function isProjectLayer(layer: MemoryLayer): boolean {
  return layer === 'project';
}

export function isWorkingLayer(layer: MemoryLayer): boolean {
  return layer === 'working';
}

export const MEMORY_LAYERS: readonly MemoryLayer[] = ['working', 'longterm', 'project'];
export const MEMORY_KINDS: readonly MemoryKind[] = [
  'user_preference',
  'correction',
  'code_style',
  'project_convention',
  'architecture_fact',
  'api_contract',
  'workflow',
  'pitfall',
  'decision',
  'environment',
];
export const MEMORY_STATUSES: readonly MemoryStatus[] = [
  'candidate',
  'active',
  'pinned',
  'archived',
  'rejected',
];

export type CompactionLevel = 0 | 1 | 2 | 3;
