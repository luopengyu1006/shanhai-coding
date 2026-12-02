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

import {
  asMessageId,
  type HumanInputQuestion,
  type IsoTimestamp,
  type Message,
  newUuidV7,
  type RunId,
  type SessionId,
} from '@shanhai/contracts';
import {
  computeRunSummaries,
  type RunProcessEvent,
  type RunProcessSummary,
  trimEventsForSummary,
} from './run-process.ts';

// ───── 公共类型 ────────────────────────────────────────────────────────────────

/** 与 contracts.types.ipc.SessionSummary 等价；这里重复定义是为了不引入 contracts
 *  依赖；IPC router / renderer 拿到的 envelope 走 §13.1 contract，此层纯函数。 */
export interface SessionHistorySummary {
  id: SessionId;
  title: string;
  /** 会话绑定的项目目录（多项目并行：侧栏按它区分上下文） */
  workspaceRoot: string;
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

/**
 * §human-input §cross-restart-recovery（实时下发补齐）：构造 user_choice Message
 *   的纯函数。SessionHistoryService.appendUserChoice 与 kernel orchestrator.resumeHuman
 *   都调本函数，保证「落库的 message」与「emit 的 user.choice.recorded event 里
 *   message 字段」字段一致 —— renderer history.load 与 live event 渲染同一张卡。
 *
 *   为什么 role='user_choice' 不在 contracts Role 联合里：
 *     - LLM 协议（OpenAI / Anthropic）只认 user / assistant / system / tool，
 *       role='user_choice' 在 message_log 里属于「给 UI 看的、不喂 LLM」一类。
 *     - message table 的 role 列是 TEXT NOT NULL 无 CHECK 约束，存任意字符串；
 *       DB schema 不会因这条 role 拒绝。
 *     - 上层（renderer reducer / ChatMessage）通过 duck-type 字符串比对识别。
 */
export function buildUserChoiceMessage(
  questions: readonly HumanInputQuestion[],
  answers: Readonly<Record<string, string>>,
  runId: RunId,
  at: IsoTimestamp,
  /**
   * §dedupe：caller（orchestrator.resumeHuman）可注入与 live 事件共享的 message id，
   *   让「落库版本」和「实时下发版本」是同一条消息；不传则自生成。
   */
  messageId?: Message['id'],
  /** 「其他（自行输入）」自由文本（key = 问题下标） */
  custom?: Readonly<Record<string, string>>,
): Message {
  // 拼 parts[0].text：把 selectedLabels 用 ", " 串成可读文本（renderer UserChoiceBubble
  //   不依赖 parts[0].text；纯 fallback / 文本检索场景用）。
  const joined = questions
    .map((_q, i) => {
      const picked = answers[String(i)] ?? '';
      const extra = custom?.[String(i)] ?? '';
      return [picked, extra === '' ? '' : `补充：${extra}`].filter((s) => s !== '').join('；');
    })
    .filter((s) => s.length > 0)
    .join(', ');
  // 结构化 answers：把"q0=pino" 拆成 { questionIndex, header, selectedLabels }
  //   —— renderer 据此重渲染「我选了哪些 option」；custom 单独存，不混进 labels。
  const structuredAnswers = questions.map((q, i) => {
    const raw = answers[String(i)] ?? '';
    const labels = raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const extra = custom?.[String(i)] ?? '';
    return {
      questionIndex: i,
      header: q.header,
      question: q.question,
      selectedLabels: labels,
      ...(extra === '' ? {} : { custom: extra }),
    };
  });
  // role 字面量字符串 —— 落库 / IPC envelope 都按字面量流转；上层通过 duck-type
  //   字符串比对识别（renderer reducer、ChatMessage 渲染器）。MessageMeta.userChoice
  //   已扩展为强类型（contracts MessageMeta.userChoice）。
  const userChoiceRole = 'user_choice' as unknown as Message['role'];
  return {
    id: messageId ?? asMessageId(newUuidV7()),
    role: userChoiceRole,
    parts: [{ type: 'text', text: joined }],
    // tokens 估 0：这条 message 不喂 LLM，不计入 context window。
    tokens: 0,
    createdAt: at,
    compactionLevel: 0,
    // meta JSON 序列化：UserChoiceMessage 完整数据（questions + answers + 拆解后的
    //   selectedLabels）。renderer ChatMessage 渲染时读 meta.userChoice。
    meta: {
      userChoice: {
        questions: questions.map((q) => ({
          question: q.question,
          header: q.header,
          multiSelect: q.multiSelect,
          options: q.options,
        })),
        answers: structuredAnswers,
        // 来源 runId —— renderer debug 用（多 session 切换时可定位）
        runId,
      },
    },
  };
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
  /** §P2-D — 删单条 session 主表行；返回 affectedRows */
  deleteOne(id: SessionId): number;
  /** §P2-D — 批量删 sessions；事务内执行；返回 affectedRows */
  deleteMany(opts: { ids?: readonly SessionId[]; includeArchived?: boolean }): number;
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
  /** §P2-D — 删一个 session 的全部 events；返回 affectedRows */
  deleteAllForSession(sessionId: SessionId): number;
  /** §P2-D — 批量删 events；事务内；all=true 清空表 */
  deleteManyForSessions(opts: { ids?: readonly SessionId[]; all?: boolean }): number;
  /**
   * §P2-C — 从 EventStore 拉该 session 全量 / 增量 events。
   *   用于 renderer 重启恢复 / 切到历史 session 时的按需加载。
   *   - fromSeq 缺省 0
   *   - limit 缺省 1000，caller 自行决定硬上限
   *   - 返回对象（含 payload 反序列化结果）；顺序 seq ASC
   */
  readEventsForSession(
    sessionId: SessionId,
    opts?: { fromSeq?: number; limit?: number },
  ): Array<{
    seq: number;
    type: string;
    payload: unknown;
    runId: string | null;
    at: IsoTimestamp;
  }>;
  /**
   * §Run-process — 拉单个 run 的全部事件（按 run_id 列过滤 + 老数据补查）。
   *   用于「运行过程」折叠块展开时的懒加载。
   */
  readEventsForRun?(
    sessionId: SessionId,
    runId: string,
  ): Array<{
    seq: number;
    type: string;
    payload: unknown;
    runId: string | null;
    at: IsoTimestamp;
  }>;
  /**
   * §P2-D-fix — 追加一条 session event。
   *   用于 IPC 入口处把 user 文本落库（assistant 文本由 orchestrator 内部落）。
   *   鸭子类型：对应 EventStore.append(sid, event, opts?)。
   *   返回新事件的 seq。
   */
  append(
    sessionId: SessionId,
    event: unknown,
    opts?: { eventId?: unknown; at?: IsoTimestamp },
  ): number;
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
   * §P2-C — 拉该 session 全量 / 增量 events（renderer 重启恢复 / 切到历史会话）。
   *   * 委托给 events.readEventsForSession
   *   * events 不存在 → 返回空（不抛；与 §0.1 hard rule 10 同型）
   */
  loadBySession(
    sessionId: SessionId,
    opts: { fromSeq?: number; limit?: number } = {},
  ): {
    events: Array<{
      seq: number;
      type: string;
      payload: unknown;
      runId: string | null;
      at: IsoTimestamp;
    }>;
    lastSeq: number;
  } {
    const rows = this.events.readEventsForSession(sessionId, opts);
    const events = rows.map((r) => ({
      seq: r.seq,
      type: r.type,
      payload: r.payload,
      runId: r.runId,
      at: r.at,
    }));
    const lastSeq = events.length > 0 ? (events[events.length - 1] as { seq: number }).seq : 0;
    return { events, lastSeq };
  }

  /**
   * §P2-C — 给调用方用的包装：拉 events + 从 repo 拿 meta。如果 repo 没有 getMeta
   *   形态，只返 events 不报 meta（兜底）。
   */
  loadSessionWithMeta(
    sessionId: SessionId,
    opts: { fromSeq?: number; limit?: number; mode?: 'full' | 'summary' } = {},
  ): {
    events: ReturnType<SessionHistoryService['loadBySession']>['events'];
    lastSeq: number;
    meta: { title: string; createdAt: string; updatedAt: string } | null;
    /** §Run-process：mode='summary' 时给出每个 run 的思考字数 */
    runSummaries?: RunProcessSummary[];
  } {
    const { events, lastSeq } = this.loadBySession(sessionId, opts);
    let meta: { title: string; createdAt: string; updatedAt: string } | null = null;
    const repo = this.repo as unknown as {
      getById?: (id: SessionId) => unknown;
    };
    if (repo.getById) {
      try {
        const row = repo.getById(sessionId) as {
          title?: string;
          createdAt?: string;
          updatedAt?: string;
        } | null;
        if (row) {
          meta = {
            title: typeof row.title === 'string' ? row.title : '',
            createdAt: typeof row.createdAt === 'string' ? row.createdAt : '',
            updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : '',
          };
        }
      } catch {
        meta = null;
      }
    }
    // §Run-process：摘要模式 → 统计思考字数后裁掉明细（体积大头）。
    if (opts.mode === 'summary') {
      return {
        events: trimEventsForSummary(events),
        lastSeq,
        meta,
        runSummaries: computeRunSummaries(events),
      };
    }
    return { events, lastSeq, meta };
  }

  /**
   * §Run-process — 拉单个 run 的「运行过程」明细（原始事件）。
   *
   *   用户点开折叠块时调用。走 idx_event_run 索引 → 与会话总长度无关。
   *   eventStore 未实现 readEventsForRun（老 EventStore / stub）→ 返空明细。
   *
   *   §Run-process-simplify：**只回原始事件**，不做装配。
   *     装配（轮次边界 / 思考归并 / 工具回填）统一由 renderer 的 reducer 完成，
   *     避免主进程与 renderer 各写一份而漂移。
   */
  loadRunProcess(
    sessionId: SessionId,
    runId: string,
  ): {
    runId: string;
    events: RunProcessEvent[];
  } {
    const read = this.events.readEventsForRun;
    if (typeof read !== 'function') {
      return { runId, events: [] };
    }
    const events = read.call(this.events, sessionId, runId);
    return { runId, events };
  }

  /**
   * §P2-D-fix — IPC 入口处落库 user 文本。
   *   构造一条 `message.appended` 事件，role='user'，text 走 ContentPart。
   *   assistant 文本由 orchestrator 内部自己落，本方法不动。
   *
   *   * text 为空 → no-op（不写空消息）
   *   * eventStore 缺 append 形态 → 兜底 no-op（保留旧 IPC 行为，不报错）
   *   * 返回新事件的 seq；no-op 时返回 0
   *
   *   鸭子依赖的 append 形态与 EventStore.append 对齐（见 SessionHistoryEventStoreLike.append）。
   */
  appendUserMessage(
    sessionId: SessionId,
    text: string,
    at: IsoTimestamp,
    /**
     * P2 steer：非空 = 这条 user 消息是在该 run 运行期间插入的「插话」。
     *   普通用户消息传 null/undefined（保持历史数据语义不变）。
     *   renderer 史重放据此把插话渲染在触发该 run 的用户输入下方。
     */
    runId?: RunId | null,
    /**
     * §M4-18-a：额外的 ContentPart（目前是图片）。
     *   text 可为空（只发图片）—— 只要 parts 非空就落库。
     */
    extraParts?: ReadonlyArray<import('@shanhai/contracts').ContentPart>,
  ): number {
    const extra = extraParts ?? [];
    if ((!text || text.length === 0) && extra.length === 0) return 0;
    const events = this.events as unknown as {
      append?: (
        sid: SessionId,
        ev: unknown,
        opts?: { eventId?: unknown; at?: IsoTimestamp },
      ) => number;
    };
    if (typeof events.append !== 'function') return 0;
    // Message 形态：文本 part（可空）+ 额外多模态 part。
    //   tokens：文本 1 字符 ≈ 0.28 token；图片固定估算 258 token/张；
    //   附件元数据只占一行清单，按 24 token/个估算。
    //   createdAt = 落库时间；meta 留空对象（renderer 不读历史 meta）。
    const parts = [...(text && text.length > 0 ? [{ type: 'text' as const, text }] : []), ...extra];
    const extraTokens = extra.reduce(
      (sum, p) => sum + (p.type === 'image' ? 258 : p.type === 'attachment_ref' ? 24 : 0),
      0,
    );
    const message = {
      id: asMessageId(newUuidV7()),
      role: 'user' as const,
      parts,
      tokens: Math.ceil((text?.length ?? 0) / 3.6) + extraTokens,
      createdAt: at,
      compactionLevel: 0,
      meta: {},
    };
    const event = {
      type: 'message.appended' as const,
      messageId: message.id,
      runId: runId ?? null,
      message,
      at,
    };
    return events.append(sessionId, event, { at });
  }

  /**
   * §human-input §cross-restart-recovery — 写「用户选项」message 到 message 表。
   *   * role='user_choice'（非 LLM 看到的 role，仅 UI 回显 + audit）
   *   * parts[0].text：用户答案拼串（label 形式），如 "pino" / "pino, fastify"
   *   * meta.userChoice：结构化（questions / answers / selectedLabels）—— renderer
   *     渲染 UserChoiceBubble 时读这个字段，不渲染 parts[0].text
   *   * 与 orchestrator resumeHuman 流程配对：submit 答案成功后调本方法，message
   *     落 SQLite 后由 renderer 启动 / catch-up 时通过 history.load 拉到
   *
   *   返回值：message.seq（EventStore.append 的 seq）—— 让 caller 写入 run-level
   *   事件流做"seq_first/seq_last"关联（本期暂未使用，预留接口）。
   */
  appendUserChoice(
    sessionId: SessionId,
    questions: readonly import('@shanhai/contracts').HumanInputQuestion[],
    answers: Readonly<Record<string, string>>,
    runId: import('@shanhai/contracts').RunId,
    at: IsoTimestamp,
    /**
     * §dedupe：可选 message id —— orchestrator.resumeHuman 会把 live 事件用的
     *   message.id 传进来，保证落库版本与实时下发版本是同一条消息（renderer 按 id 去重）。
     */
    opts: { messageId?: Message['id']; custom?: Readonly<Record<string, string>> } = {},
  ): number {
    if (questions.length === 0) return 0;
    const events = this.events as unknown as {
      append?: (
        sid: SessionId,
        ev: unknown,
        opts?: { eventId?: unknown; at?: IsoTimestamp },
      ) => number;
    };
    if (typeof events.append !== 'function') return 0;
    // §human-input §cross-restart-recovery：调用共享 buildUserChoiceMessage 构造 Message，
    //   保证落库内容与 kernel emit 的 user.choice.recorded event.message 字段完全一致。
    const message = buildUserChoiceMessage(
      questions,
      answers,
      runId,
      at,
      opts.messageId,
      opts.custom,
    );
    const event = {
      type: 'message.appended' as const,
      messageId: message.id,
      runId,
      message,
      at,
    };
    return events.append(sessionId, event, { at });
  }

  /**
   * §19 M5-09 / ADR-0046：归档 / 取消归档。
   *   * session 不存在 → 抛 Error
   */
  setArchived(id: SessionId, archived: boolean): void {
    this.repo.setArchived(id, archived);
  }

  /**
   * §P2-D — 删除一个或多个 session（含 events）。
   *   - 事务：sessions 表与 session_event 表在同一事务里删（不全删则没事）
   *   - sessions 删完 → events 一定不存在（FK 没设，但保守地清）
   *   - 返回删除的 sessions 行数（events 行数不计；后者通常远大于前者）
   */
  deleteSessions(
    opts: { ids?: readonly SessionId[]; deleteAll?: boolean; includeArchived?: boolean } = {},
  ): number {
    const ids = opts.ids && opts.ids.length > 0 ? opts.ids : undefined;
    const deleteAll = opts.deleteAll === true && !ids;
    if (!ids && !deleteAll) return 0;
    // 拿真实要删的 id 列表（全删模式：先 list 所有非 archived 的 id，让 events 删具体列表）
    let targets: readonly SessionId[];
    if (deleteAll) {
      const all = this.list({ includeArchived: opts.includeArchived === true, limit: 10_000 });
      targets = all.map((s) => s.id);
    } else {
      targets = ids ?? [];
    }
    if (targets.length === 0) return 0;
    // 先删 events（避免外键悬挂；同时 event_store 不被 FK 约束但保险起见）
    this.events.deleteManyForSessions({ ids: targets });
    // 再删 sessions
    if (deleteAll) {
      return this.repo.deleteMany({ includeArchived: opts.includeArchived === true });
    }
    return this.repo.deleteMany({ ids: targets });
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
