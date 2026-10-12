// §19 M5-09 / ADR-0046 — 会话历史管理（搜索 / 标签 / 归档 / 导出）
//
//   本文件实现 SessionHistoryService：把 storage SessionRepository 的轻量列表 +
//   标签/归档/导出 + 事件流全文搜索 收敛到一个最小面（与 A-1/A-2/A-3 同型策略）。
//
//   设计要点：
//     ① §0.1 hard rule 9 —— 纯函数 + 鸭子类型依赖；不引具体 storage / runtime 句柄
//     ② search 走 SQL LIKE 二次内存过滤（payload 已被 EventStore 序列化为 JSON
//        文本，存于 session_event.payload；LIKE 仅给初筛 + 内存正则做精确匹配 +
//        snippet 提取）。为什么不走 ripgrep：events 表行数 ≤ 几万级；payload 单行
//        通常 200~2000 字符；启动新 rg 进程的开销远大于 SQL 一次查询 + 内存扫描。
//     ③ §0.4 显式失败：错误以抛 Error 抛出（service 层）；IPC router 在 dispatch
//        里 catch → translate 成 envelope { ok:false, error }。不在本层吞错。
//     ④ messagesOnly=true 时仅扫 type LIKE 'message.%'（message.created /
//        message.delta 等），其余事件类型由 caller 自定。
//
//   鸭子类型依赖：SessionHistoryRepoLike / SessionHistoryEventStoreLike，调用方
//   （bootstrapRuntime）注入真实 SessionRepository / EventStore。测试用 stub。

import type { IsoTimestamp, SessionId } from '@shanhai/contracts';

// ───── 公共类型 ────────────────────────────────────────────────────────────────

/** 与 contracts.types.ipc.SessionSummary 等价；这里重复定义是为了不引入 contracts
 *  依赖；IPC router / renderer 拿到的 envelope 走 §13.1 contract，此层纯函数。 */
export interface SessionHistorySummary {
  id: SessionId;
  title: string;
  projectKey: string;
  status: 'idle' | 'running' | 'awaiting_permission' | 'paused' | 'failed' | 'archived';
  tags: string[];
  parentSessionId: SessionId | null;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
  lastEventSeq: number;
}

export interface SessionHistorySearchHit {
  sessionId: SessionId;
  seq: number;
  type: string;
  runId: string | null;
  at: IsoTimestamp;
  /** 含 query 的 payload 文本片段（前后各 60 字符；query 居中） */
  snippet: string;
}

// ───── 鸭子类型 ────────────────────────────────────────────────────────────────

export interface SessionHistoryListOptions {
  projectKey?: string;
  includeArchived?: boolean;
  limit?: number;
  titleContains?: string;
}

export interface SessionHistorySearchOptions {
  query: string;
  caseInsensitive?: boolean;
  maxResults?: number;
  projectKey?: string;
  messagesOnly?: boolean;
}

export interface SessionHistoryRepoLike {
  listSummaries(opts?: SessionHistoryListOptions): Array<{
    id: SessionId;
    title: string;
    projectKey: string;
    status: string; // 鸭子类型：兼容 SessionStatus 全集（含 'interrupted'）
    tags: string[];
    parentSessionId: SessionId | null;
    createdAt: IsoTimestamp;
    updatedAt: IsoTimestamp;
    lastEventSeq: number;
  }>;
  setTags(id: SessionId, tags: readonly string[]): string[];
  setArchived(id: SessionId, archived: boolean): void;
  exportEventsJson(id: SessionId): { json: string; eventCount: number; byteSize: number };
  exportMarkdown(id: SessionId): { markdown: string; eventCount: number; byteSize: number };
}

export interface SessionHistoryEventStoreLike {
  /**
   * 列举（session_id, type, payload_text）三元组 + 序数
   *   * payload_text = session_event.payload 解码后的字符串（canonicalStringify 形态）
   *   * 由 EventStore 自身在 scan 阶段调用 read() 后再 JSON.stringify(payload)
   *   * messagesOnly=true 时过滤 type LIKE 'message.%'
   *   * 按 seq ASC；limit 由 caller 控制
   */
  scanForSearch(opts: { projectKey?: string; typePrefix?: string; limit?: number }): Array<{
    sessionId: SessionId;
    seq: number;
    type: string;
    runId: string | null;
    at: IsoTimestamp;
    payloadText: string;
  }>;
}

// ───── Service ────────────────────────────────────────────────────────────────

export class SessionHistoryService {
  private readonly repo: SessionHistoryRepoLike;
  private readonly events: SessionHistoryEventStoreLike;

  constructor(deps: { repo: SessionHistoryRepoLike; events: SessionHistoryEventStoreLike }) {
    this.repo = deps.repo;
    this.events = deps.events;
  }

  /**
   * §19 M5-09 / ADR-0046：列出 session 摘要（轻量，不含 events）。
   *   * 默认排除 archived；includeArchived=true 含 archived
   *   * 失败 → 抛 Error
   */
  list(opts: SessionHistoryListOptions = {}): SessionHistorySummary[] {
    // 鸭子类型 → SessionHistorySummary 形态投影（status 强类型收窄）
    const rows = this.repo.listSummaries(opts) as unknown as SessionHistorySummary[];
    return rows;
  }

  /**
   * §19 M4-11 / ADR-0054：`listSummaries` 别名（plugins slash handler 复用 repo 形状）
   *   保持与 SessionHistoryRepoLike.listSummaries 同名；薄包装
   */
  listSummaries(opts: SessionHistoryListOptions = {}): SessionHistorySummary[] {
    return this.list(opts);
  }

  /**
   * §19 M5-09 / ADR-0046：覆盖式写 tags。
   *   * service 端去空 / 去重 / 排序由 repo 负责
   *   * session 不存在 → 抛 Error
   */
  setTags(id: SessionId, tags: readonly string[]): readonly string[] {
    return this.repo.setTags(id, tags);
  }

  /**
   * §19 M5-09 / ADR-0046：归档 / 取消归档。
   *   * session 不存在 → 抛 Error
   */
  setArchived(id: SessionId, archived: boolean): void {
    this.repo.setArchived(id, archived);
  }

  /**
   * §19 M5-09 / ADR-0046：导出该 session 全部 events + meta。
   *   * 序列化失败（payload 损坏等）→ 抛 Error
   */
  exportJson(id: SessionId): { json: string; eventCount: number; byteSize: number } {
    return this.repo.exportEventsJson(id);
  }

  /**
   * §19 M5-09 Phase 2 (ADR-0053)：导出该 session 为 Markdown 转写（人类可读）。
   *   渲染对话流 + tool_call/tool_result 配对；折叠其它事件到 HTML 脚注。
   *   用于 CLI `shanhai session export --format md` + IPC `shanhai.session.export` 扩展。
   */
  exportMarkdown(id: SessionId): {
    markdown: string;
    eventCount: number;
    byteSize: number;
  } {
    return this.repo.exportMarkdown(id);
  }

  /**
   * §19 M5-09 / ADR-0046：事件流全文搜索。
   *   步骤：
   *     1) EventStore.scanForSearch 拉候选行（type 过滤 + limit）
   *     2) payload_text 走 JS RegExp (caseInsensitive 透传)
   *     3) 命中 → 生成 snippet（query 居中 ±60 char）
   *     4) maxResults 截断；超截断命中被静默丢弃（调用方按需提示「可能更多」）
   *   失败 → 抛 Error（reg 编译错 / repo 错均冒泡）
   */
  search(opts: SessionHistorySearchOptions): {
    hits: SessionHistorySearchHit[];
    sessionIds: SessionId[];
  } {
    const query = opts.query;
    if (!query || query.length === 0) {
      throw new Error('session.history.search: query required');
    }
    const re = safeRegex(query, opts.caseInsensitive === true);
    const messagesOnly = opts.messagesOnly !== false; // 缺省 true
    const maxResults = opts.maxResults ?? 50;
    // 内部硬上限：避免 OOM；超 cap 静默截断（不抛）
    const hardCap = 5000;
    const scanLimit = Math.min(maxResults * 20, hardCap);
    const candidates = this.events.scanForSearch({
      ...(opts.projectKey ? { projectKey: opts.projectKey } : {}),
      ...(messagesOnly ? { typePrefix: 'message.' } : {}),
      limit: scanLimit,
    });
    const hits: SessionHistorySearchHit[] = [];
    const sessionIdSet = new Set<string>();
    for (const c of candidates) {
      const m = re.exec(c.payloadText);
      if (!m) continue;
      const snippet = makeSnippet(c.payloadText, m.index ?? 0, query.length);
      hits.push({
        sessionId: c.sessionId,
        seq: c.seq,
        type: c.type,
        runId: c.runId,
        at: c.at,
        snippet,
      });
      sessionIdSet.add(c.sessionId);
      if (hits.length >= maxResults) break;
    }
    return { hits, sessionIds: [...sessionIdSet] as SessionId[] };
  }
}

// ───── helpers ────────────────────────────────────────────────────────────────

/**
 * 用户输入转 RegExp —— §0.10 守门：
 *   * 无效正则 → 抛 throw IllegalArgumentError 形态
 *   * 默认按字面量（用户预期「包含该词」）；不走 RegExp 语义以防不可控
 */
function safeRegex(query: string, caseInsensitive: boolean): RegExp {
  // 转义所有 regex 元字符，让 query 按字面量匹配
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  try {
    return new RegExp(escaped, caseInsensitive ? 'i' : '');
  } catch (e) {
    throw new Error(
      `session.history.search: invalid query (${(e as Error)?.message ?? String(e)})`,
    );
  }
}

function makeSnippet(text: string, matchIndex: number, matchLen: number): string {
  const ctx = 60;
  const start = Math.max(0, matchIndex - ctx);
  const end = Math.min(text.length, matchIndex + matchLen + ctx);
  let snippet = text.slice(start, end);
  if (start > 0) snippet = `…${snippet}`;
  if (end < text.length) snippet = `${snippet}…`;
  // JSON 长字符串常含换行；UI 渲染需要保留换行 → 不替换
  return snippet;
}
