/**
 * §C.2 — Session store + reducer
 *
 *  设计动机：
 *    - 阶段 A 把 AppProps 做成 seed-only；A.5 抽出 8 个 useXxx hook 但仍读 AppProps。
 *    - 阶段 C 目标：把「runtime 事件流」通过 IPC 推到 renderer，喂给 store；
 *      store → React → useXxx hook 派生。
 *    - 本 PR 聚焦"session / messages / runs / busy"这一核心域（IPC 推送
 *      频度最高）；其它域（task / permission / history / skills / mcp /
 *      dashboard / trace）保留 AppProps 形态，待 C 后续 PR 按需扩展。
 *
 *  v1.83+（§B 后续 PR）：
 *    - 引入「Run 聚合」模型：每次 run (run.started → run.completed) 内的所有
 *      text.delta / reasoning.delta / message.completed / tool.call.* /
 *      permission.* / budget.* 事件，按 runId 折叠进同一条 RunRecord。
 *    - 中栏渲染一条 assistant message 对应一次 run：主体文本 + 折叠的「思考」
 *      + 折叠的「运行过程 / 工具链」—— 用户最终看到的是 summary。
 *    - 之前的 toolsBySession 列表取消；改为 runsBySession[runId].toolCalls[]
 *      装在 run 内部，避免 tool card 漂在中栏聊天流里阻塞阅读。
 *
 *  范式：vanilla observer（无依赖）—— 不引入 zustand / jotai。
 *    - createStore(reducer, initial) → { getState, setState, subscribe }
 *    - reducer(state, action) → nextState（纯函数；可单测）
 *    - subscribe(listener) → () => void  （unsub）
 *    - React 端用 useSyncExternalStore 订阅 → 与 React 18 并发模式兼容
 */
import type {
  AgentEvent,
  IsoTimestamp,
  MessageId,
  PendingInput,
  PermissionDetail,
  RunId,
  RunStatus,
  SessionId,
  TodoListItem,
  ToolCallId,
  UserQuestion,
  ViewEnvelope,
} from '@shanhai/contracts';
import { splitThinkTags } from '../lib/think-tags.ts';

/**
 * §Sidebar-result-badge — 从一个 Record 里删掉某个 key，返回新对象（不改原对象）。
 *   不存在该 key 时返回原引用（避免制造无意义的新对象 / 重渲染）。
 */
function omitKey<T>(rec: Record<string, T>, key: string): Record<string, T> {
  if (!(key in rec)) return rec;
  const { [key]: _dropped, ...rest } = rec;
  void _dropped;
  return rest;
}

/**
 * §M4-18-a：用户消息携带的附件视图（仅用于气泡回显）。
 *   - image：dataUrl 直接给 <img>（历史回放时从 message.parts 还原）
 *   - text：文本附件不回显全文（text 附件已内联进 StoreMessage.text）
 */
export interface StoreMessageAttachment {
  kind: 'image' | 'text' | 'file';
  name: string;
  mimeType: string;
  dataUrl?: string;
  size?: number;
  /** 主进程解析状态（历史回放来自 attachment_ref） */
  status?: 'ready' | 'needs_decision' | 'unsupported' | 'failed';
  reason?: string;
}

/**
 * §C.2：单条消息条目。
 *   v1.83+ 仅放 user / system；assistant 一律走 runsBySession（reduceEvent 投影 + RunBubble 渲染），
 *   与实时对话使用同一套 reducer，markdown / think-tag 折叠 / 工具链全一致。
 */
export interface StoreMessage {
  id: string;
  /**
   * §human-input §cross-restart-recovery：扩展 role 取值
   *   - 'system' | 'user' | 'assistant'（与 message table TEXT NOT NULL 同源）
   *   - 'user_choice'：ask_user 用户选项卡（appendUserChoice 落库）；text = 答案
   *     拼串（"pino" / "pino, fastify"），meta.userChoice 装结构化
   *   LLM 永不读 user_choice（OpenAI 协议只认 user / assistant / system / tool），
   *   所以不会污染 LLM 上下文。
   */
  role: 'system' | 'user' | 'assistant' | 'user_choice';
  text: string;
  timestamp: string;
  /** §M4-18-a：本条 user 消息附带的图片 / 文本附件（气泡回显用） */
  attachments?: StoreMessageAttachment[];
  /**
   * P2 steer：非空 = 这条 user 消息是某个 run 运行期间的「插话」。
   *   渲染时排到该 run 气泡之前（紧跟触发该 run 的用户输入），
   *   而不是浮在助手回答下面。运行时由 steer.applied 事件写入，
   *   历史重放由 message.appended 的 runId 还原。
   */
  steerRunId?: RunId;
  /**
   * §human-input §cross-restart-recovery：role='user_choice' 时填结构化问答
   *   数据 —— renderer UserChoiceBubble 渲染时读 userChoice。
   */
  meta?: {
    userChoice?: {
      questions: Array<{
        question: string;
        header: string;
        multiSelect: boolean;
        options: Array<{ label: string; description: string }>;
      }>;
      answers: Array<{
        questionIndex: number;
        header: string;
        question: string;
        selectedLabels: string[];
      }>;
      runId: string;
    };
  };
}

/** §C+.6：左 sidebar 会话列表条目（结构与 AppProps.sessions 对齐） */
export interface SessionListItem {
  id: SessionId;
  title: string;
  /**
   * ISO 字符串，**用户可见活跃时间** —— 侧栏唯一的排序键，也是列表里显示的日期。
   *
   *   §Sidebar-order-v2 语义（重要，别再当"最后写入时间"用）：
   *   - 只在**用户能感知的里程碑**被刷新：发消息 / run 完成 / 需要人类输入。
   *   - **不**在 delta 流式、工具调用中间态、轮询读回的 updated_at 上刷新。
   *   - 排序与显示都用它 → 侧栏顺序 = "最近活跃"，且不会因流式输出而抖动。
   */
  updatedAt: IsoTimestamp;
  /**
   * 会话绑定的项目目录（多项目并行：每条会话一个目录）。
   *   缺失 = 旧数据 / 尚未绑定（UI 显示「未绑定」）。
   */
  workspaceRoot?: string;
}

/**
 * §Sidebar-result-badge — 侧栏「结果徽标」的种类。
 *
 *   - 'completed'  : 正常跑完
 *   - 'failed'     : 失败 / 超时
 *   - 'interrupted': 被中断 / 预算超限
 *   - 'attention'  : 跑完但卡在「等你回答」（awaiting_user）
 *
 *   语义：徽标 = “这条会话有结果，你还没看”。
 *   运行中不算在内（运行中已有呼吸红点，见 runningIds）。
 */
export type SessionResultBadge = 'completed' | 'failed' | 'interrupted' | 'attention';

/**
 * §Sidebar-result-badge — 把 run 终态映射成侧栏徽标种类。
 *   - 未知值 → null（不猜，宁可不给标识）
 */
export function resultBadgeFromStatus(status: RunStatus | undefined): SessionResultBadge | null {
  switch (status) {
    case 'completed':
      return 'completed';
    case 'failed':
    case 'timeout':
      return 'failed';
    case 'interrupted':
    case 'budget_exceeded':
      return 'interrupted';
    case 'awaiting_user':
      // run 暂停等人类输入 —— 不是“完成”，但也不能静默：
      // 用户需要知道这条会话在等他回答。
      return 'attention';
    default:
      return null;
  }
}

/** §v1.83：单次工具调用累计（按 toolCallId 合并 started → progress → completed） */
export interface RunToolCall {
  toolCallId: ToolCallId;
  name: string;
  argsSummary: string;
  /** 'running' / 'succeeded' / 'failed' / 'denied' / 'aborted' */
  status: 'running' | 'succeeded' | 'failed' | 'denied' | 'aborted' | 'pending';
  /** 工具 partial output 末 500 字 */
  resultPreview?: string;
  /** 整段 result（用于"输出"折叠块） */
  resultFull?: string;
  /** ADR-0088：结构化视图（存在时优先渲染） */
  view?: ViewEnvelope;
  isError: boolean;
  startedAt: IsoTimestamp;
  durationMs?: number;
}

/**
 * §Reasoning-UI：按 LLM 轮次聚合「思考 + 该轮产出的工具调用」。
 *
 *   一次 run 里模型可能被调用多轮：
 *     第 1 轮：思考 → 调 read_file ×2
 *     第 2 轮：思考 → 调 edit_file
 *     第 3 轮：思考 → 给出最终答复
 *   每轮结束都会有一条 assistant message.completed，随后才是该轮的工具调用。
 *   因此 turns 既能表达"这段思考调用了哪些工具"，也能直接给出
 *   "和 LLM 对话了几轮 / 思考了几次"。
 *
 *   turns 由事件流派生，不单独持久化；历史回放走同一 reducer，重启后可重建。
 */
export interface RunTurn {
  /** 从 1 开始的 LLM 轮次 */
  index: number;
  /** 该轮模型产生的思维链（多次 delta 合并） */
  reasoning: string;
  /** 该轮模型请求的工具调用（按请求顺序） */
  toolCallIds: ToolCallId[];
}

/** §v1.83：单次 run 累计（run.started → run.completed） */
export interface RunRecord {
  runId: RunId;
  /** 当前激活 sessionId */
  sessionId: SessionId;
  /** 聚合的最终文本（assistant 主气泡内容） */
  text: string;
  /** 折叠"思考过程"里展示的推理文本（所有轮次的聚合，便于尾巴 / 字数统计） */
  reasoning: string;
  /** 按 LLM 轮次聚合的「思考 + 工具」结构（渲染过程时间线用） */
  turns: RunTurn[];
  /** 当前是否还在跑 */
  streaming: boolean;
  /** 最终状态：'running' | RunStatus（completed/failed/interrupted/budget_exceeded/awaiting_user） */
  status: 'running' | RunStatus | 'aborted';
  /** 工具调用累计 */
  toolCalls: RunToolCall[];
  /**
   * §Run-process — 本 run 的思考总字数（摘要）。
   *
   *   历史会话以 summary 模式加载时，思维链正文被主进程裁掉（体积大头），
   *   只回「思考 N 字」这个数 → 存在这里供折叠块 summary 渲染。
   *   实时对话 / 明细已加载时，也能用它做快读。
   */
  reasoningChars?: number;
  /**
   * §Run-process — 「运行过程」明细是否已懒加载。
   *   false = 只有摘要（历史会话默认态）；点开折叠块时拉明细 → true。
   */
  processLoaded?: boolean;
  /**
   * §Run-process — 明细懒加载进行中（折叠块显示「正在加载运行过程…」）。
   */
  processLoading?: boolean;
  /**
   * §Run-process — 本 run 是从**历史事件流**回放出来的（不是实时对话）。
   *
   *   产品语义：历史 run 的「运行过程」折叠块**一律默认折叠**。
   *   展开时再懒加载明细。
   *
   *   为什么需要这个标记：
   *     失败态自动展开（defaultOpen=isFailure）是给**实时对话**的排障便利，
   *     但历史会话里一个 awaiting_user / budget_exceeded 的 run 会被误判为
   *     「失败」→ 全部自动展开 → 每个展开都触发一次懒加载 IPC。
   *   用这个标记把「历史」与「实时」区分开。
   */
  fromHistory?: boolean;
  /** 错误信息（若有） */
  errorMessage?: string;
  /**
   * §llm-resilience P2：上游建连重试提示（正在退避重试中）。
   *   - 由 llm.retry 事件写入；一旦模型真开始出字（text.delta）就清掉，
   *     避免「已经成功了但提示还挂着」。
   *   - 只是展示用，不影响 run 状态 / busy。
   */
  retryNotice?: { attempt: number; maxAttempts: number; reason: string };
  startedAt: IsoTimestamp;
  finishedAt?: IsoTimestamp;
}

/** §C.2：dashboard 域（覆盖 AppProps.dashboard） */
export interface StoreDashboard {
  contextUsageRatio: number;
  cachedRatio: number;
  promptCost: number;
  completionCost: number;
  cachedCost: number;
  totalCost: number;
  /**
   * §Reasoning-fix：推理模型（DeepSeek-R1 / o1 / MiniMax-Reasoner）思维链 token 累计。
   *   completionCost 的子集（不另计），用于"推理 vs 回答"成本分析。
   *   普通模型不返回此字段 → 0。
   */
  reasoningCost: number;
}

/**
 * §human-input：单条挂起的人类输入请求。
 *   由 `question.asked` event 触发 reducer 写入；renderer 弹 AskUserDialog 让用户答。
 *   提交后 onAnswerQuestion → IPC 'shanhai.question.answer' → reducer 删字段。
 *   取消后 onCancelQuestion → IPC 'shanhai.question.cancel' → reducer 删字段。
 *
 *   §Bug2 §multi-session：本接口的 `sessionId` 字段是**挂起发生时的 session**
 *   （不是当前 activeSessionId）—— 让 AskUserDialog 提交答案时能用真值调
 *   IPC，避免「跨 session 切 tab 后 activeSessionId 跟挂起 sid 不匹配」的情况。
 */
export interface PendingQuestion {
  /** 挂起发生时所在的 sessionId（不可变；切 tab 也不变）。 */
  sessionId: SessionId;
  requestId: string;
  runId: RunId;
  questions: readonly UserQuestion[];
}

/**
 * 人工审核挂起项（permission.requested）。
 *   与 PendingQuestion 同型：per-session 缓存 + 按 activeSessionId 投影，
 *   多 session 并行时互不覆盖；切回旧 session 仍能看到自己的审核卡。
 */
export interface PendingPermission {
  sessionId: SessionId;
  requestId: string;
  runId: RunId;
  detail: PermissionDetail;
}

/** §C.2：SessionStore 全量 state */
export interface SessionState {
  /** user / system 消息（不进 run） */
  messagesBySession: Record<SessionId, StoreMessage[]>;
  /** runId → RunRecord（一个 run 一条，per-session） */
  runsBySession: Record<SessionId, RunRecord[]>;
  /** 当前激活 sessionId；runtime 通过 session.open 事件可改 */
  activeSessionId: SessionId | null;
  /** §C+.6：左 sidebar 会话列表（顺序 = 创建顺序，最新 append 到末尾） */
  sessions: SessionListItem[];
  /** 是否正在跑（runtime 派发 task 后置 true，结束时置 false） */
  busy: boolean;
  /** 费用 / 上下文仪表盘 */
  dashboard: StoreDashboard;
  /** 最近一次 budget 推送的时间戳（用于节流去重） */
  lastBudgetAt: number;
  /** docs/PLAN-multi-session-parallel P3：已 catch-up 的最大 seq 号（per-session）。
   *   切回会话时按 lastSeq 增量同步（fromSeq=lastSeq），
   *   实时事件和历史回放不会重复处理。 */
  lastSeqBySession: Record<SessionId, number>;
  /** §human-input §Bug2 §multi-session：所有 session 上挂起的人类输入请求
   *  全量缓存。**真相源** —— reducer case 'question.asked' 写入这里，
   *  case 'pendingQuestion/clear' 按 sessionId 删除这里。
   *  切 tab / 多并发：每个 session 各自可以挂一条 ask，互不覆盖。 */
  pendingQuestionsBySession: Record<SessionId, PendingQuestion>;
  /** §human-input：从 `pendingQuestionsBySession` 按 `activeSessionId` 投影出来的
   *  单实例视图 —— 让现有 UI 接入点（main.tsx / AppPropsBootstrap）无需判断 sid。
   *  - null = 无挂起 / 或挂起不在活跃 session
   *  - reducer 在 setActive / question.asked / pendingQuestion/clear 三处都同步投影
   *
   *  §Bug2：旧版单实例字段「谁后写谁覆盖」被替换为全量缓存 + 投影；多 session 并发
   *  互不干扰，切回旧 session 仍能看到自己 session 的 ask 卡片。 */
  pendingQuestion: PendingQuestion | null;
  /** 人工审核：所有 session 上挂起的 permission.requested（真相源） */
  pendingPermissionsBySession: Record<SessionId, PendingPermission>;
  /** 人工审核：按 activeSessionId 投影的单实例视图（null = 无挂起） */
  pendingPermission: PendingPermission | null;
  /**
   * P1：各会话「运行中排队的消息」。
   *   真相源在主进程（SessionInputQueue），renderer 仅按 pending_input.updated 事件投影；
   *   排队中的消息不进 messagesBySession / 历史，派发时才由事件把 user 气泡落进消息流。
   */
  pendingInputsBySession: Record<SessionId, PendingInput[]>;
  /**
   * P2-9：各会话的 todo 清单快照（由 `todo.updated` 事件投影）。
   *   - 只在 todo_write 成功后更新；不做历史回填（重启后为空，等下一次写入）
   *   - 多会话互不覆盖，切回旧会话仍能看到自己的清单
   */
  todosBySession: Record<SessionId, readonly TodoListItem[]>;
  /**
   * §Run-process — 各会话的「思考字数」累加器（runId → 字数）。
   *
   *   历史会话以 summary 模式加载：思维链正文被主进程裁掉，只回字数。
   *   摘要按 seq 分页返回，同一 run 的思考可能跨页 → 按 runId 累加。
   *   全量重载（fromSeq=0）前清零，否则字数会重复累加。
   */
  runSummaryCharsBySession: Record<SessionId, Record<string, number>>;
  /**
   * §Sidebar-result-badge — 各会话「有未读结果」的徽标状态。
   *
   *   语义：徽标 = “这条会话跑完了，结果你还没看”。
   *   - 写入：实时 run 结束，且该会话**不是**当前查看的会话
   *   - 清除：用户点进该会话（setActive）/ 新一轮 run 开始 / 会话被删
   *
   *   真相源在 renderer 进程内（不落库）—— 重启后未读标记自然消失。
   */
  unreadResults: Record<SessionId, SessionResultBadge>;
  /**
   * 工作区入口闸门——顶栏项目切换器的可用态。
   *   'open'   = 无活动会话，可选目录给下一个新会话
   *   'locked' = 有活动会话，会话已绑定项目目录；顶栏只让看不让切
   * 把闸门放在 store 而不是 AppPropsBootstrap 派生：保证切会话的瞬间
   *   触发同步重投影，避免输入光标一闪而过。
   */
  workspaceGate: 'open' | 'locked';
  /** 最近一次 dispatch 触发的 action 名（debug / 单测用） */
  lastAction: string | null;
}

/** §C+.7：标题生成后只更新部分字段（保留 updatedAt 等其他维度） */
export interface SessionTitleUpdate {
  sessionId: SessionId;
  title: string;
}

/** §C.2：action 形状（reducer 输入） */
export type SessionAction =
  | {
      type: 'event';
      sessionId: SessionId;
      event: AgentEvent;
      /** docs/PLAN-multi-session-parallel P8：可选 EventStore.seq；
       *   reducer 按 lastSeq 守卫去重（防网络抖动 / 重连重复）。缺省视为未知（按事件语义去重）。 */
      seq?: number;
    }
  | { type: 'setActive'; sessionId: SessionId | null }
  | { type: 'reset' }
  | { type: 'seed'; messagesBySession: Record<SessionId, StoreMessage[]> }
  | { type: 'addSession'; item: SessionListItem }
  | { type: 'removeSession'; sessionId: SessionId }
  | { type: 'setSessions'; sessions: SessionListItem[] }
  /**
   * §Sidebar-order-v2：刷新会话的「用户可见活跃时间」。
   *   - 调用方只在**用户能感知的里程碑**调它（发消息 / run 完成 / 需要人类输入）。
   *   - delta 流式、轮询读回 → **不调**（否则侧栏会被高频抖动驱动重排）。
   *   - 会话不在列表里（orphan）→ no-op，等下次 list 同步。
   */
  | { type: 'touchSession'; sessionId: SessionId; at?: IsoTimestamp }
  /**
   * §Sidebar-result-badge — 标记某会话「有未读结果」。
   *   只由**实时**事件流调用（use-session-store.tsx 的 api.onEvent）——
   *   历史回放 / catch-up 走另一条路径，不会误标
   *   （否则用户点进会话翻历史，徽标又冒出来）。
   *   reducer 会自行跳过「当前正在查看的会话」（用户已经看到结果）。
   */
  | { type: 'sessionResult'; sessionId: SessionId; badge: SessionResultBadge }
  /** §Sidebar-result-badge — 清除某会话的未读结果徽标 */
  | { type: 'sessionResult/clear'; sessionId: SessionId }
  | { type: 'updateSessionTitle'; patch: SessionTitleUpdate }
  /** 会话改绑项目目录（session.setWorkspace 成功后同步侧栏 / 顶栏） */
  | {
      type: 'updateSessionWorkspace';
      patch: { sessionId: SessionId; workspaceRoot: string };
    }
  | {
      /** docs/PLAN-multi-session-parallel P3：catch-up 完成时记录最大 seq。
       *   reducer 把 lastSeqBySession[sid] 设为 max(current, lastSeq)。 */
      type: 'setLastSeq';
      sessionId: SessionId;
      lastSeq: number;
    }
  /** §human-input §Bug2：AskUserDialog 提交 / 取消后清空挂起。
   *  sessionId 不传时按 activeSessionId 清（兼容旧 caller）；传时按精确 sid 清
   *  （多 session 并发 / 切 tab 后**只清自己 session 的**，不误清其它挂起）。 */
  | { type: 'pendingQuestion/clear'; sessionId?: SessionId }
  /** 人工审核决策提交后清空挂起（同样支持按精确 sid 清） */
  | { type: 'pendingPermission/clear'; sessionId?: SessionId }
  /**
   * 直接翻转工作区入口闸门（不必依赖 activeSessionId 同步链路）。
   *   - 'open'   → AppPropsBootstrap.onPickWorkspace / onOpenWorkspace 真生效
   *   - 'locked' → 同上 noop + warn，跳过 IPC
   */
  | { type: 'workspaceGate/set'; value: 'open' | 'locked' }
  /**
   * 回退成功后重置某会话的可视历史：
   *   - 清 messagesBySession / runsBySession / lastSeqBySession
   *   - 清该会话的挂起（回退只允许在 idle 时执行，这里只做兜底）
   * 随后 caller 用 history.load(fromSeq=0) 重新 seed。
   */
  | { type: 'history/reset'; sessionId: SessionId }
  /**
   * §Run-process — 回填某个 run 的「运行过程」明细（懒加载结果）。
   *   明细包含：按轮次的思考全文 + 该轮工具调用 + 工具输出。
   *   reducer 把它们写回 RunRecord.turns / RunRecord.toolCalls，
   *   并置 processLoaded=true（避免重复拉取）。
   */
  | {
      type: 'runProcess/loaded';
      sessionId: SessionId;
      runId: RunId;
      turns: RunTurn[];
      toolCalls: RunToolCall[];
    }
  /**
   * §Run-process — 懒加载失败标记（折叠块显示「加载失败，点击重试」）。
   *   不动已有内容（可能已有部分数据）。
   */
  | { type: 'runProcess/failed'; sessionId: SessionId; runId: RunId }
  /**
   * §Run-process — 明细懒加载开始（折叠块显示加载中，避免用户重复点）。
   */
  | { type: 'runProcess/loading'; sessionId: SessionId; runId: RunId }
  /**
   * §Run-process — 把某会话的历史 run 标记为「明细未加载」。
   *
   *   历史会话以 summary 模式加载 → 思维链正文与工具输出已被主进程裁掉，
   *   run record 里只有摘要。此时必须置 processLoaded=false，
   *   否则折叠块会以为明细已在内存里 → 点开时不触发懒加载（一片空白）。
   */
  | { type: 'runProcess/markUnloaded'; sessionId: SessionId }
  /**
   * §Run-process — 回填某个 run 的思考字数摘要。
   *   历史会话以 summary 模式加载时，明细被裁掉，只回「思考 N 字」→ 写进 RunRecord。
   */
  | {
      type: 'runProcess/summary';
      sessionId: SessionId;
      runId: RunId;
      reasoningChars: number;
    }
  /**
   * §Run-process — 清空某会话的思考字数累加器。
   *   fromSeq=0 的全量重载前调一次（否则增量累加会把字数算重）。
   */
  | { type: 'runProcess/resetSummary'; sessionId: SessionId };

export const initialSessionState: SessionState = {
  messagesBySession: {},
  runsBySession: {},
  activeSessionId: null,
  sessions: [],
  busy: false,
  dashboard: {
    contextUsageRatio: 0,
    cachedRatio: 0,
    promptCost: 0,
    completionCost: 0,
    cachedCost: 0,
    totalCost: 0,
    reasoningCost: 0, // §Reasoning-fix
  },
  lastBudgetAt: 0,
  lastSeqBySession: {},
  pendingQuestionsBySession: {},
  pendingQuestion: null,
  pendingPermissionsBySession: {},
  pendingPermission: null,
  pendingInputsBySession: {},
  todosBySession: {},
  runSummaryCharsBySession: {},
  unreadResults: {},
  workspaceGate: 'open',
  lastAction: null,
};

// ─── Run lifecycle helpers ─────────────────────────────────────────────

function ensureRunRecord(
  state: SessionState,
  sessionId: SessionId,
  runId: RunId,
  startedAt?: IsoTimestamp,
): { state: SessionState; record: RunRecord; index: number } {
  const list = state.runsBySession[sessionId] ?? [];
  const idx = list.findIndex((r) => r.runId === runId);
  if (idx >= 0) {
    const record = list[idx] as RunRecord;
    return { state, record, index: idx };
  }
  const fresh: RunRecord = {
    runId,
    sessionId,
    text: '',
    reasoning: '',
    turns: [],
    streaming: true,
    status: 'running',
    toolCalls: [],
    // §P2-D-fix：历史重放时 ev.at 是历史时间戳；缺省时（实时对话）退化为 now
    startedAt: (startedAt ?? (new Date().toISOString() as IsoTimestamp)) as IsoTimestamp,
  };
  const next = [...list, fresh];
  return {
    state: {
      ...state,
      runsBySession: { ...state.runsBySession, [sessionId]: next },
    },
    record: fresh,
    index: next.length - 1,
  };
}

function patchRun(
  state: SessionState,
  sessionId: SessionId,
  runId: RunId,
  patch: (r: RunRecord) => RunRecord,
): SessionState {
  const list = state.runsBySession[sessionId] ?? [];
  const idx = list.findIndex((r) => r.runId === runId);
  if (idx < 0) return state;
  const cur = list[idx] as RunRecord;
  const next = list.map((r, i) => (i === idx ? patch(cur) : r));
  return {
    ...state,
    runsBySession: { ...state.runsBySession, [sessionId]: next },
  };
}

function getRun(state: SessionState, sessionId: SessionId, runId: RunId): RunRecord | undefined {
  return (state.runsBySession[sessionId] ?? []).find((r) => r.runId === runId);
}

// ─── §Reasoning-UI：按 LLM 轮次维护「思考 + 工具」 ──────────────────────

/**
 * 进入下一轮：只有当上一轮已经产生过工具调用时才真正开新轮。
 *   - 同一轮内 reasoning.delta → message.completed → tool.call.* 的顺序是固定的，
 *     所以 message.completed 不该立刻开新轮（该轮工具还在后面）；
 *   - 下一次 reasoning.delta / message.completed 到来时，上一轮已有工具 → 才是新轮。
 */
function advanceTurn(turns: RunTurn[]): RunTurn[] {
  const last = turns[turns.length - 1];
  if (!last) return [{ index: 1, reasoning: '', toolCallIds: [] }];
  if (last.toolCallIds.length > 0) {
    return [...turns, { index: last.index + 1, reasoning: '', toolCallIds: [] }];
  }
  return turns;
}

/**
 * §Reasoning-dedupe — 归一化包含判断。
 *
 *   背景（真实 bug）：同一段思考有两条写入路径，格式却不同 ——
 *     - 实时 reasoning.delta：纯拼接（无分隔符）→ "abcdef"
 *     - 轮次累加 appendTurnReasoning：每 chunk 之间插 "\n\n" → "abc\n\ndef"
 *     - 收尾 message.completed 的 fromParts：整段原文 → "abcdef"
 *   于是 `last.reasoning.includes(fromParts)` 判 "abc\n\ndef".includes("abcdef")
 *   为 false → 同一段思考在折叠块里被完整写两遍，字数也跟着翻倍
 *   （折叠块显示的正是 turn.reasoning）。
 *
 *   解法：比较时去掉所有空白再判包含 —— "abc\n\ndef" 与 "abcdef" 视为同一段。
 *   只用于「是否已存在」的判定，不影响实际存储文本。
 */
function normalizeForCompare(s: string): string {
  return s.replace(/\s+/g, '');
}

/** 归一化后判断 haystack 是否已包含 needle（needle 视为非空才有意义）。 */
function containsNormalized(haystack: string, needle: string): boolean {
  const n = normalizeForCompare(needle);
  if (n.length === 0) return true;
  return normalizeForCompare(haystack).includes(n);
}

/** 把一段完整思考并入"当前轮"（不推进轮次；空串/重复内容安全）。 */
function mergeTurnReasoning(turns: RunTurn[], text: string): RunTurn[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) return turns;
  const base = turns.length > 0 ? turns : advanceTurn(turns);
  const last = base[base.length - 1]!;
  if (!last.reasoning) {
    return [...base.slice(0, -1), { ...last, reasoning: trimmed }];
  }
  // 实时 delta 已累加 → 命中即跳过，避免同一段思考写两遍。
  //   §Reasoning-dedupe：归一化比较（delta 之间可能插了 "\n\n" 分隔符）。
  if (containsNormalized(last.reasoning, trimmed)) return base;
  // 这里是「两个独立 part 之间」的合并（非 delta 续写）→ 用空行分隔。
  return [...base.slice(0, -1), { ...last, reasoning: `${last.reasoning}\n\n${trimmed}` }];
}

/**
 * 实时推理增量：并入当前轮（必要时先开新轮）。
 *
 *   §Reasoning-dedupe：delta 是同一段思考的**连续原文**，chunk 之间不能插分隔符
 *   （插了就会把原文切碎，并让后续「整段包含」判断失配）。
 *   这里直接无分隔拼接，且不做包含判断 —— delta 本身是 append-only 语义，
 *   事件级去重由 reducer 的 seq 守卫负责。
 */
function appendTurnReasoning(turns: RunTurn[], text: string): RunTurn[] {
  if (text.length === 0) return turns;
  const base = advanceTurn(turns);
  const last = base[base.length - 1]!;
  return [...base.slice(0, -1), { ...last, reasoning: last.reasoning + text }];
}

/** 工具调用挂到当前轮（即刚刚结束的那次 LLM 调用所请求的工具）。 */
function attachToolToTurn(turns: RunTurn[], toolCallId: ToolCallId): RunTurn[] {
  const base: RunTurn[] = turns.length > 0 ? turns : [{ index: 1, reasoning: '', toolCallIds: [] }];
  const last = base[base.length - 1]!;
  if (last.toolCallIds.includes(toolCallId)) return base;
  return [...base.slice(0, -1), { ...last, toolCallIds: [...last.toolCallIds, toolCallId] }];
}

/**
 * §Run-process — 合并懒加载回来的工具明细。
 *
 *   摘要模式已建了工具条目（只有名字 / 参数，结果被裁掉了）；
 *   明细里带完整结果 → 用明细覆盖同名条目，保留摘要里的其它条目。
 *   明细里没有的（摘要多出来的）→ 保留原样。
 */
function mergeToolCalls(
  existing: readonly RunToolCall[],
  incoming: readonly RunToolCall[],
): RunToolCall[] {
  if (incoming.length === 0) return [...existing];
  const byId = new Map(existing.map((t) => [t.toolCallId, t] as const));
  for (const t of incoming) {
    const prev = byId.get(t.toolCallId);
    byId.set(
      t.toolCallId,
      prev
        ? {
            ...prev,
            ...t,
            // 摘要里没有的名字 / 参数保留明细里的（明细更权威）
            name: t.name.length > 0 ? t.name : prev.name,
            argsSummary: t.argsSummary.length > 0 ? t.argsSummary : prev.argsSummary,
          }
        : t,
    );
  }
  // 顺序：以摘要里的顺序为主，新出现的追加到末尾
  const order = existing.map((t) => t.toolCallId);
  for (const t of incoming) {
    if (!order.includes(t.toolCallId)) order.push(t.toolCallId);
  }
  return order.map((id) => byId.get(id)).filter((t): t is RunToolCall => t !== undefined);
}

/**
 * §Run-process-simplify — 用**与历史回放同一条 reducer 路径**装配单个 run 的明细。
 *
 *   背景：主进程曾经自己实现了一份「轮次装配」逻辑（advanceTurn 等），
 *     与 renderer 的 reducer 各写一份 → 迟早漂移。
 *     现在主进程只回**原始事件**，装配统一在这里做。
 *
 *   做法：把该 run 的事件投影成 AgentEvent 后，喂给 reduceEvent
 *     （与实时对话、历史回放完全同一条路径）→ 直接读出 turns / toolCalls。
 *     这样「轮次边界」「思考归并」「工具回填」只有一份实现。
 *
 *   @param agentEvents 已投影好的 AgentEvent 序列（按 seq 升序）
 */
export function assembleRunProcessDetail(
  sessionId: SessionId,
  runId: RunId,
  agentEvents: readonly AgentEvent[],
): { turns: RunTurn[]; toolCalls: RunToolCall[] } {
  let state = initialSessionState;
  for (const ev of agentEvents) {
    state = reduceEvent(state, sessionId, ev);
  }
  const rec = getRun(state, sessionId, runId);
  if (!rec) return { turns: [], toolCalls: [] };
  return { turns: rec.turns, toolCalls: rec.toolCalls };
}

/** 简短摘要工具参数 */
function summarizeArgs(args: unknown): string {
  if (args == null) return '';
  if (typeof args === 'string') return args.length > 120 ? `${args.slice(0, 120)}…` : args;
  try {
    const json = JSON.stringify(args);
    return json.length > 120 ? `${json.slice(0, 120)}…` : json;
  } catch {
    return String(args);
  }
}

/**
 * §C.2：纯 reducer（可单测）。
 *   - 不持有任何外部状态
 *   - 不抛错（event.kind 未知时静默 return state）
 *   - lastAction 字段保留最近一次 dispatch 的 type 用于单测断言
 */
export function sessionReducer(state: SessionState, action: SessionAction): SessionState {
  switch (action.type) {
    case 'reset':
      return { ...initialSessionState, lastAction: 'reset' };
    case 'seed':
      return { ...state, messagesBySession: action.messagesBySession, lastAction: 'seed' };
    case 'setActive':
      // §Bug2：activeSessionId 变 → 重新投影 pendingQuestion / pendingPermission。
      //   这样切回旧 session 时若该 session 还有挂起，弹卡立刻出现。
      //
      // §工作区闸门：切到 activeSessionId 非空 ⇒ locked（会话已绑定目录）；
      //   切回 null（无可用会话 / 全部删除）⇒ open。
      //   reducer 同步翻转比 useEffect 包一层 reactivity 更稳：
      //   store subscribe 直接覆盖 useState，避免切会话瞬间输入框 / 切换器闪烁。
      //
      // §Sidebar-result-badge：用户点进某会话 → 该会话的「未读结果」徽标清除。
      //   （用户已经看到结果了，继续挂着就是噪音。）
      return {
        ...state,
        activeSessionId: action.sessionId,
        pendingQuestion:
          action.sessionId !== null
            ? (state.pendingQuestionsBySession[action.sessionId] ?? null)
            : null,
        pendingPermission:
          action.sessionId !== null
            ? (state.pendingPermissionsBySession[action.sessionId] ?? null)
            : null,
        unreadResults:
          action.sessionId !== null && state.unreadResults[action.sessionId] !== undefined
            ? omitKey(state.unreadResults, action.sessionId)
            : state.unreadResults,
        workspaceGate: action.sessionId !== null ? 'locked' : 'open',
        lastAction: 'setActive',
      };
    case 'sessionResult': {
      // §Sidebar-result-badge：标记「有未读结果」。
      //   - 当前正在查看的会话 → 不标（用户已经看着呢）
      //   - 同值 → no-op（不制造无意义渲染）
      if (state.activeSessionId === action.sessionId) {
        return { ...state, lastAction: 'sessionResult(active-skip)' };
      }
      if (state.unreadResults[action.sessionId] === action.badge) {
        return { ...state, lastAction: 'sessionResult(noop)' };
      }
      return {
        ...state,
        unreadResults: { ...state.unreadResults, [action.sessionId]: action.badge },
        lastAction: 'sessionResult',
      };
    }
    case 'sessionResult/clear': {
      // §Sidebar-result-badge：清除未读标记。
      if (state.unreadResults[action.sessionId] === undefined) {
        return { ...state, lastAction: 'sessionResult/clear(noop)' };
      }
      return {
        ...state,
        unreadResults: omitKey(state.unreadResults, action.sessionId),
        lastAction: 'sessionResult/clear',
      };
    }
    case 'addSession': {
      // §C+.6：按 id 去重（同 sid 重复 addSession 仅更新时间戳）
      // §sidebar-order：新会话插到**头部**。后端 list 按 updated_at DESC 排序，
      //   新会话必然在最前；此前 append 到尾部，会让它先出现在底部、下一次
      //   3s 轮询再跳到顶部（用户感知为「顺序一直变」）。
      const idx = state.sessions.findIndex((s) => s.id === action.item.id);
      const next =
        idx >= 0
          ? state.sessions.map((s, i) => (i === idx ? action.item : s))
          : [action.item, ...state.sessions];
      return { ...state, sessions: next, lastAction: 'addSession' };
    }
    case 'removeSession': {
      // §Bug2：删 session 时同时清掉该 sid 的 pending question / pending permission，
      //   避免 stale cache 在切回时误弹卡。
      const { [action.sessionId]: _cleared, ...restPending } = state.pendingQuestionsBySession;
      void _cleared;
      const { [action.sessionId]: _clearedPerm, ...restPermPending } =
        state.pendingPermissionsBySession;
      void _clearedPerm;
      const { [action.sessionId]: _clearedPendingInputs, ...restPendingInputs } =
        state.pendingInputsBySession;
      void _clearedPendingInputs;
      // P2-9：会话删除后清掉其 todo 快照，避免 id 复用 / 泄漏
      const { [action.sessionId]: _clearedTodos, ...restTodos } = state.todosBySession;
      void _clearedTodos;
      // 删除 active session 时——也会回到 draft 态（无 activeSessionId）→ 闸门开
      const becomingActive = state.activeSessionId === action.sessionId;
      const nextActive = becomingActive ? null : state.activeSessionId;
      return {
        ...state,
        sessions: state.sessions.filter((s) => s.id !== action.sessionId),
        activeSessionId: nextActive,
        pendingQuestionsBySession: restPending,
        pendingPermissionsBySession: restPermPending,
        pendingInputsBySession: restPendingInputs,
        todosBySession: restTodos,
        // §Sidebar-result-badge：会话删除 → 一并清掉它的未读结果标记
        unreadResults: omitKey(state.unreadResults, action.sessionId),
        pendingQuestion: becomingActive ? null : state.pendingQuestion,
        pendingPermission: becomingActive ? null : state.pendingPermission,
        workspaceGate: becomingActive ? 'open' : state.workspaceGate,
        lastAction: 'removeSession',
      };
    }
    case 'history/reset': {
      const sid = action.sessionId;
      const { [sid]: _msgs, ...restMsgs } = state.messagesBySession;
      const { [sid]: _runs, ...restRuns } = state.runsBySession;
      const { [sid]: _seq, ...restSeq } = state.lastSeqBySession;
      const { [sid]: _pq, ...restPendingQ } = state.pendingQuestionsBySession;
      const { [sid]: _pp, ...restPendingP } = state.pendingPermissionsBySession;
      const { [sid]: _pi, ...restPendingInputs } = state.pendingInputsBySession;
      void _msgs;
      void _runs;
      void _seq;
      void _pq;
      void _pp;
      void _pi;
      const isActive = state.activeSessionId === sid;
      return {
        ...state,
        messagesBySession: restMsgs,
        runsBySession: restRuns,
        lastSeqBySession: restSeq,
        pendingQuestionsBySession: restPendingQ,
        pendingPermissionsBySession: restPendingP,
        pendingInputsBySession: restPendingInputs,
        pendingQuestion: isActive ? null : state.pendingQuestion,
        pendingPermission: isActive ? null : state.pendingPermission,
        lastAction: 'history/reset',
      };
    }
    case 'runProcess/loaded': {
      // §Run-process：把懒加载回来的明细写回 run。
      //   - turns：整轮替换（明细是完整的轮次结构，比摘要准）
      //   - toolCalls：按 toolCallId 合并（摘要模式已建了工具条目，明细补上结果）
      const r = getRun(state, action.sessionId, action.runId);
      if (!r) return { ...state, lastAction: `runProcess/loaded(orphan, ${action.runId})` };
      const mergedTools = mergeToolCalls(r.toolCalls, action.toolCalls);
      const reasoningChars = action.turns.reduce((n, t) => n + t.reasoning.trim().length, 0);
      return {
        ...patchRun(state, action.sessionId, action.runId, (cur) => ({
          ...cur,
          turns: action.turns.length > 0 ? action.turns : cur.turns,
          toolCalls: mergedTools,
          // exactOptionalPropertyTypes：可选字段不能显式赋 undefined → 条件展开
          ...(reasoningChars > 0
            ? { reasoningChars }
            : cur.reasoningChars !== undefined
              ? { reasoningChars: cur.reasoningChars }
              : {}),
          processLoaded: true,
        })),
        lastAction: `runProcess/loaded(${action.runId})`,
      };
    }
    case 'runProcess/summary': {
      // §Run-process：只回填字数（明细未加载）。
      //   累加器：摘要按页返回，同一 run 的思考可能分到多页 → 按 runId 累加。
      const sid = action.sessionId;
      const acc = state.runSummaryCharsBySession[sid] ?? {};
      const nextAcc = {
        ...acc,
        [action.runId]: (acc[action.runId] ?? 0) + action.reasoningChars,
      };
      const total = nextAcc[action.runId] ?? 0;
      const base: SessionState = {
        ...state,
        runSummaryCharsBySession: { ...state.runSummaryCharsBySession, [sid]: nextAcc },
      };
      const r = getRun(base, sid, action.runId);
      if (!r) {
        // run 还没建（事件还没到）→ 字数先存累加器，后续建 run 时再回填
        return { ...base, lastAction: `runProcess/summary(orphan, ${action.runId})` };
      }
      return {
        ...patchRun(base, sid, action.runId, (cur) => ({
          ...cur,
          reasoningChars: total,
        })),
        lastAction: `runProcess/summary(${action.runId})`,
      };
    }
    case 'runProcess/resetSummary': {
      const sid = action.sessionId;
      const { [sid]: _drop, ...rest } = state.runSummaryCharsBySession;
      void _drop;
      return {
        ...state,
        runSummaryCharsBySession: rest,
        lastAction: 'runProcess/resetSummary',
      };
    }
    case 'runProcess/failed': {
      const r = getRun(state, action.sessionId, action.runId);
      if (!r) return { ...state, lastAction: `runProcess/failed(orphan, ${action.runId})` };
      // 失败不改内容，只标记未加载成功（折叠块显示「加载失败，点击重试」）。
      return {
        ...patchRun(state, action.sessionId, action.runId, (cur) => ({
          ...cur,
          processLoaded: false,
          processLoading: false,
        })),
        lastAction: `runProcess/failed(${action.runId})`,
      };
    }
    case 'runProcess/markUnloaded': {
      // §Run-process：历史会话摘要态 → 全部 run 的明细视为未加载。
      const sid = action.sessionId;
      const list = state.runsBySession[sid];
      if (!list || list.length === 0) {
        return { ...state, lastAction: 'runProcess/markUnloaded(empty)' };
      }
      return {
        ...state,
        runsBySession: {
          ...state.runsBySession,
          [sid]: list.map((r) => {
            // 全部标记为「来自历史」→ 折叠块一律默认折叠（失败也不例外）。
            const marked: RunRecord = { ...r, fromHistory: true };
            // 只有「思维链正文缺失」的 run 才需要懒加载。
            //   判据用 reasoning 而非 turns：summary 模式裁掉的是**思维链正文**，
            //   轮次边界(turns)仍然保留 —— 所以 turns 非空 ≠ 明细齐全。
            //   reasoning 非空 = 明细已在内存里（实时对话 / 已懒加载过）
            //   → 不能标成未加载，否则点开会多发一次没必要的 IPC。
            if (r.processLoaded === true) return marked;
            if ((r.reasoning ?? '').length > 0) return marked;
            return { ...marked, processLoaded: false };
          }),
        },
        lastAction: 'runProcess/markUnloaded',
      };
    }
    case 'runProcess/loading': {
      const r = getRun(state, action.sessionId, action.runId);
      // orphan：run 还没建出来 → 不改 state。
      //   注意：不能返回 `{...state, lastAction}` —— 那会造出新 state 引用，
      //   dispatch 层 `next === state` 守卫失效 → 通知所有订阅者 → 触发重渲染。
      //   本动作可能在渲染期 effect 里被反复派发，返回新引用会直接构成
      //   「dispatch → 通知 → 重渲染 → effect 再 dispatch」的无限循环。
      if (!r) return state;
      // 幂等：已经在加载中 → 原样返回 state（不通知订阅者）。
      //   折叠块的懒加载 effect 会在每次渲染后重新触发（回调引用变化 → deps 变化），
      //   若这里每次都造新 state，就会形成
      //   dispatch → useSyncExternalStore 通知 → forceStoreRerender →
      //   effect 再 dispatch → React 「Maximum update depth exceeded」。
      if (r.processLoading === true) return state;
      return {
        ...patchRun(state, action.sessionId, action.runId, (cur) => ({
          ...cur,
          processLoading: true,
        })),
        lastAction: `runProcess/loading(${action.runId})`,
      };
    }
    case 'setSessions':
      return { ...state, sessions: [...action.sessions], lastAction: 'setSessions' };
    case 'touchSession': {
      // §Sidebar-order-v2：刷新用户可见活跃时间（侧栏排序键 + 显示日期）。
      //   - 只改 updatedAt，**不动 sessions 数组顺序** —— 顺序由 orderSessionsForSidebar
      //     派生排序（见该函数），reducer 保持"插入序稳定"这一不变式。
      //   - 同值 → no-op（不 dispatch，避免无意义重渲染）。
      //   - orphan（会话不在列表里）→ no-op，等下次 list 同步时带上真实时间。
      const idx = state.sessions.findIndex((s) => s.id === action.sessionId);
      if (idx < 0) return { ...state, lastAction: 'touchSession(orphan)' };
      const cur = state.sessions[idx] as SessionListItem;
      const at = action.at ?? (new Date().toISOString() as IsoTimestamp);
      if (cur.updatedAt === at) return { ...state, lastAction: 'touchSession(noop)' };
      const next = state.sessions.map((s, i) => (i === idx ? { ...s, updatedAt: at } : s));
      return { ...state, sessions: next, lastAction: 'touchSession' };
    }
    case 'updateSessionTitle': {
      // §C+.7：标题生成回写（保留 updatedAt 不动，仅替换 title）
      const idx = state.sessions.findIndex((s) => s.id === action.patch.sessionId);
      if (idx < 0) return { ...state, lastAction: 'updateSessionTitle(orphan)' };
      const next = state.sessions.map((s, i) =>
        i === idx ? { ...s, title: action.patch.title } : s,
      );
      return { ...state, sessions: next, lastAction: 'updateSessionTitle' };
    }
    case 'updateSessionWorkspace': {
      // 会话级目录绑定：只改对应会话；找不到（尚未进列表）→ no-op，等下次 list 同步
      const idx = state.sessions.findIndex((s) => s.id === action.patch.sessionId);
      if (idx < 0) return { ...state, lastAction: 'updateSessionWorkspace(orphan)' };
      const next = state.sessions.map((s, i) =>
        i === idx ? { ...s, workspaceRoot: action.patch.workspaceRoot } : s,
      );
      return { ...state, sessions: next, lastAction: 'updateSessionWorkspace' };
    }
    case 'setLastSeq': {
      // docs/PLAN-multi-session-parallel P3：catch-up 完成后记录最大 seq。
      //   max 取值避免旧 lastSeq > 新 lastSeq（极端：catch-up 中实时事件先到）。
      const cur = state.lastSeqBySession[action.sessionId] ?? 0;
      if (action.lastSeq <= cur) return { ...state, lastAction: 'setLastSeq(stale)' };
      return {
        ...state,
        lastSeqBySession: { ...state.lastSeqBySession, [action.sessionId]: action.lastSeq },
        lastAction: 'setLastSeq',
      };
    }
    case 'workspaceGate/set': {
      // 直接翻转闸门（不动 activeSessionId 与 sessions）。仅供 debug /
      //   未来"移动会话项目"等需要临时解锁的场景使用，正常路径靠 setActive 同步。
      if (action.value === state.workspaceGate) {
        return { ...state, lastAction: 'workspaceGate/set(noop)' };
      }
      return { ...state, workspaceGate: action.value, lastAction: 'workspaceGate/set' };
    }
    // §human-input §Bug2：清空挂起。按 sid 精确定位，**不误伤其它 session** 的挂起。
    //   - sessionId 不传（兼容旧 caller）→ 按 activeSessionId 清
    //   - sessionId 传 → 按 sid 清
    //   - 同步清全量缓存中对应条目 + projected 字段。
    //   （原先该分支下面紧跟另外 5 个 if 串；保持行内注释风格，只关注 case 顺序）
    case 'pendingQuestion/clear': {
      const targetSid = (action.sessionId ?? state.activeSessionId) as SessionId | null;
      if (targetSid === null) {
        return { ...state, lastAction: 'pendingQuestion/clear(no-session)' };
      }
      const hadEntry = state.pendingQuestionsBySession[targetSid] !== undefined;
      const { [targetSid]: _cleared, ...restPending } = state.pendingQuestionsBySession;
      void _cleared;
      if (!hadEntry) {
        return { ...state, lastAction: 'pendingQuestion/clear(noop)' };
      }
      // §Bug2：projected 字段同步 —— 仅当清的就是当前 active 的
      const projectedClear = state.activeSessionId === targetSid ? null : state.pendingQuestion;
      return {
        ...state,
        pendingQuestionsBySession: restPending,
        pendingQuestion: projectedClear,
        lastAction: 'pendingQuestion/clear',
      };
    }
    case 'pendingPermission/clear': {
      const targetSid = (action.sessionId ?? state.activeSessionId) as SessionId | null;
      if (targetSid === null) {
        return { ...state, lastAction: 'pendingPermission/clear(no-session)' };
      }
      const hadEntry = state.pendingPermissionsBySession[targetSid] !== undefined;
      const { [targetSid]: _clearedPerm, ...restPerm } = state.pendingPermissionsBySession;
      void _clearedPerm;
      if (!hadEntry) {
        return { ...state, lastAction: 'pendingPermission/clear(noop)' };
      }
      return {
        ...state,
        pendingPermissionsBySession: restPerm,
        pendingPermission: state.activeSessionId === targetSid ? null : state.pendingPermission,
        lastAction: 'pendingPermission/clear',
      };
    }
    case 'event': {
      // docs/PLAN-multi-session-parallel P8：seq 守卫。
      //   缺省 seq（历史 catch-up 投影事件）→ 不守卫（by-runId 自然幂等）。
      //   有 seq 且 lastSeq >= seq → 拒绝（重复事件），lastAction 标记 seqGuard。
      if (typeof action.seq === 'number' && action.seq > 0) {
        const lastSeq = state.lastSeqBySession[action.sessionId] ?? 0;
        if (action.seq <= lastSeq) {
          return { ...state, lastAction: `event:seqGuard(seq=${action.seq})` };
        }
      }
      const next = reduceEvent(state, action.sessionId, action.event);
      // 推进 lastSeq（与 seqGuard 一致：max 推进）
      if (typeof action.seq === 'number' && action.seq > 0) {
        const cur = next.lastSeqBySession[action.sessionId] ?? 0;
        if (action.seq > cur) {
          return {
            ...next,
            lastSeqBySession: { ...next.lastSeqBySession, [action.sessionId]: action.seq },
          };
        }
      }
      return next;
    }
    default:
      return state;
  }
}

function reduceEvent(state: SessionState, sessionId: SessionId, ev: AgentEvent): SessionState {
  switch (ev.kind) {
    case 'run.started': {
      // 创建或刷新对应 runId 的 RunRecord
      const existing = getRun(state, sessionId, ev.runId);
      const nextState = existing
        ? patchRun(state, sessionId, ev.runId, (r) => ({
            ...r,
            streaming: true,
            status: 'running',
            // §P2-D-fix：历史重放下 ev.at 是历史时间戳，纠正当前 startedAt
            startedAt: ev.at,
          }))
        : ensureRunRecord(state, sessionId, ev.runId, ev.at).state;
      return {
        ...nextState,
        busy: true,
        lastAction: `event:run.started(${ev.runId})`,
      };
    }
    case 'text.delta': {
      // 同一 run 内的所有 text.delta 累加到 RunRecord.text（不再按 messageId 切多条）。
      //   没 run.started 时也会兜底创建 stub（部分 provider emit 顺序非严格 start → delta）
      const r = getRun(state, sessionId, ev.runId);
      const baseState = r ? state : ensureRunRecord(state, sessionId, ev.runId).state;
      return {
        ...patchRun(baseState, sessionId, ev.runId, (cur) => {
          // §llm-resilience P2：已出字 → 重试提示作废（重试已完成使命）。
          //   exactOptionalPropertyTypes 下不能写 retryNotice: undefined，只能用解构删键。
          const { retryNotice: _dropRetryNotice, ...rest } = cur;
          return { ...rest, text: cur.text + ev.text };
        }),
        lastAction: 'event:text.delta',
      };
    }
    case 'reasoning.delta': {
      const r = getRun(state, sessionId, ev.runId);
      const baseState = r ? state : ensureRunRecord(state, sessionId, ev.runId).state;
      return {
        ...patchRun(baseState, sessionId, ev.runId, (cur) => ({
          ...cur,
          reasoning: cur.reasoning + ev.text,
          turns: appendTurnReasoning(cur.turns, ev.text),
        })),
        lastAction: 'event:reasoning.delta',
      };
    }
    case 'message.completed': {
      // 流结束后用完整的 message.text 替换聚合 text（更可靠，单一来源）
      const m = ev.message;
      const text = m.parts
        .filter((p) => p.type === 'text' || p.type === 'reasoning')
        .map((p) => (p.type === 'text' ? p.text : ''))
        .join('');
      // 思考内容有两条来源：
      //   1) provider 的 reasoning part（reasoning_content / Anthropic thinking）；
      //   2) 内联在 text 里的 think 标签（不少网关把思维链塞进正文）。
      //   必须两条都按"本轮"入账 —— 否则内联派模型只有最后一轮能拿到思考
      //   （RunRecord.text 每轮会被替换，历史轮次的 think 就丢了）。
      const fromParts = m.parts
        .filter((p) => p.type === 'reasoning')
        .map((p) => p.text)
        .filter((s) => s.trim().length > 0)
        .join('\n\n');
      const inlineReasoning = splitThinkTags(text).reasoning;
      const r = getRun(state, sessionId, ev.runId);
      // §P2-D-fix：历史重放时 ev.at 是历史时间戳；缺省时（实时）走 now
      const evAt = ev.at;
      const baseState = r ? state : ensureRunRecord(state, sessionId, ev.runId, evAt).state;
      return {
        ...patchRun(baseState, sessionId, ev.runId, (cur) => ({
          ...cur,
          text: text.length > 0 ? text : cur.text,
          ...(fromParts.length === 0
            ? {}
            : cur.reasoning.length === 0
              ? { reasoning: fromParts }
              : containsNormalized(cur.reasoning, fromParts)
                ? {}
                : { reasoning: `${cur.reasoning}\n\n${fromParts}` }),
          // 一轮只推进一次，随后把两路思考都并入本轮（merge 内部去重）
          turns: mergeTurnReasoning(
            mergeTurnReasoning(advanceTurn(cur.turns), fromParts),
            inlineReasoning,
          ),
          streaming: false,
          // 注意：这里**不再**用 ev.at 覆盖 startedAt。
          //   多轮 run（含 steer 插话）里每轮都会发 message.completed，
          //   覆盖会让 startedAt 漂移到「最后一条 assistant 消息」的时间，
          //   导致历史重放时本轮 run 气泡排到「插话 user 消息」之后 —— 与运行中
          //   的渲染顺序（我 → 烛龙 → 我）不一致。
          //   stub 创建场景已由上面的 ensureRunRecord(..., evAt) 赋初值。
        })),
        lastAction: 'event:message.completed',
      };
    }
    case 'tool.call.started': {
      const r = getRun(state, sessionId, ev.runId);
      const baseState = r ? state : ensureRunRecord(state, sessionId, ev.runId).state;
      return patchRun(baseState, sessionId, ev.runId, (cur) => {
        const exists = cur.toolCalls.find((t) => t.toolCallId === ev.toolCallId);
        if (exists) return cur;
        // §P2-D-fix：tool.startedAt 默认用 run.startedAt（同属一个 run），ev.at
        //   作为优先生效时间戳（历史重放下 ev.at 更精确；实时下 ≈ run.startedAt）
        const toolStartedAt = (ev.at ?? cur.startedAt) as IsoTimestamp;
        return {
          ...cur,
          toolCalls: [
            ...cur.toolCalls,
            {
              toolCallId: ev.toolCallId,
              name: ev.name,
              argsSummary: summarizeArgs(ev.args),
              status: 'running',
              isError: false,
              startedAt: toolStartedAt,
            },
          ],
          turns: attachToolToTurn(cur.turns, ev.toolCallId),
        };
      });
    }
    case 'tool.call.completed': {
      // completed 没有 started 时也要创建 stub（部分 provider 先 emit completed）
      const r = getRun(state, sessionId, ev.runId);
      const baseState = r ? state : ensureRunRecord(state, sessionId, ev.runId).state;
      return patchRun(baseState, sessionId, ev.runId, (cur) => {
        const existing = cur.toolCalls.find((t) => t.toolCallId === ev.toolCallId);
        const nextToolCalls = existing
          ? cur.toolCalls.map((t) => {
              if (t.toolCallId !== ev.toolCallId) return t;
              if (ev.result.kind === 'inline') {
                return {
                  ...t,
                  status: (ev.isError ? 'failed' : 'succeeded') as RunToolCall['status'],
                  isError: ev.isError,
                  durationMs: ev.durationMs,
                  resultPreview: ev.result.text.slice(-500),
                  resultFull: ev.result.text,
                };
              }
              if (ev.result.kind === 'view') {
                return {
                  ...t,
                  status: (ev.isError ? 'failed' : 'succeeded') as RunToolCall['status'],
                  isError: ev.isError,
                  durationMs: ev.durationMs,
                  resultPreview: ev.result.text.slice(-500),
                  resultFull: ev.result.text,
                  view: ev.result.envelope,
                };
              }
              // ADR-0091：图片工具结果（截图）——文本预览；缩略图渲染属 M4-15 预览面板。
              if (ev.result.kind === 'image') {
                return {
                  ...t,
                  status: (ev.isError ? 'failed' : 'succeeded') as RunToolCall['status'],
                  isError: ev.isError,
                  durationMs: ev.durationMs,
                  resultPreview: ev.result.text.slice(-500),
                  resultFull: ev.result.text,
                };
              }
              const extText = `[externalized] ${ev.result.preview}`;
              return {
                ...t,
                status: (ev.isError ? 'failed' : 'succeeded') as RunToolCall['status'],
                isError: ev.isError,
                durationMs: ev.durationMs,
                resultPreview: ev.result.preview,
                resultFull: extText,
              };
            })
          : [
              ...cur.toolCalls,
              {
                toolCallId: ev.toolCallId,
                name: ev.toolCallId,
                argsSummary: '',
                status: (ev.isError ? 'failed' : 'succeeded') as RunToolCall['status'],
                isError: ev.isError,
                durationMs: ev.durationMs,
                // §P2-D-fix：同 tool.call.started，stub 时用 ev.at ?? run.startedAt
                startedAt: (ev.at ?? cur.startedAt) as IsoTimestamp,
                ...(ev.result.kind === 'inline'
                  ? {
                      resultPreview: ev.result.text.slice(-500),
                      resultFull: ev.result.text,
                    }
                  : ev.result.kind === 'view'
                    ? {
                        resultPreview: ev.result.text.slice(-500),
                        resultFull: ev.result.text,
                        view: ev.result.envelope,
                      }
                    : ev.result.kind === 'image'
                      ? {
                          // ADR-0091：截图结果降级为文本预览（text 已含 [screenshot <path>] 标记）
                          resultPreview: ev.result.text.slice(-500),
                          resultFull: ev.result.text,
                        }
                      : {
                          resultPreview: ev.result.preview,
                          resultFull: `[externalized] ${ev.result.preview}`,
                        }),
              },
            ];
        return {
          ...cur,
          toolCalls: nextToolCalls,
          // stub 场景（先 completed 后无 started）也要挂到当前轮；重复调用是幂等的
          turns: attachToolToTurn(cur.turns, ev.toolCallId),
        };
      });
    }
    case 'tool.call.progress': {
      // tool.call.progress 没有 runId 字段；在所有 run 中按 toolCallId 寻找并更新。
      //   这是个不太干净的反向 lookup；但 progress 是 fine-grained，部分事件的 runId
      //   不在 envelope 里，按 id 扫描是最稳妥的兜底（§0.1 hard rule 10：静默）。
      const list = state.runsBySession[sessionId] ?? [];
      for (let i = 0; i < list.length; i += 1) {
        const r = list[i];
        if (!r) continue;
        const idx = r.toolCalls.findIndex((t) => t.toolCallId === ev.toolCallId);
        if (idx < 0) continue;
        const next = r.toolCalls.map((t, j) => {
          if (j !== idx) return t;
          if (ev.event.type === 'partial_output' && typeof ev.event.text === 'string') {
            return {
              ...t,
              status: 'running' as const,
              resultPreview: ev.event.text.slice(-500),
            };
          }
          return t;
        });
        return {
          ...state,
          runsBySession: {
            ...state.runsBySession,
            [sessionId]: list.map((x, j) => (j === i ? { ...x, toolCalls: next } : x)),
          },
          lastAction: 'event:tool.call.progress',
        };
      }
      // 没找到 toolCall → 静默 no-op（progress 可能在 started 之前到）
      return { ...state, lastAction: 'event:tool.call.progress(orphan)' };
    }
    case 'run.completed': {
      const r = getRun(state, sessionId, ev.runId);
      // §human-input：run 挂起等人类输入 → 单独 case（不再 no-op）。
      //   把 busy=false 让用户能在 InputBox 输入，但 ask 卡片由 pendingQuestion 驱动。
      //   修复前 question.asked 走 case fallthrough 啥也不做，UI 看不到任何提示。
      // §Dashboard-cost-fix：把这一轮的 RunUsage 累加到 session 级 dashboard。
      //   v1.83 之前 reducer 完全忽略 ev.usage，导致右栏 legacy <Dashboard> 的费用明细永远 $0。
      //   用累加而不是覆盖：跨多 run 才正确（每次 LLM 调用都对总成本有贡献）。
      //   字段命名沿用历史命名避免破坏 contract —— 语义以 SessionState / StoreDashboard 注释为准。
      //   orphan（无 record）也累加：子 agent / 启动顺序非严格 start → end 时没 record，
      //   但成本真实发生了，不能漏。
      const u = ev.usage;
      const dashboardAfter = {
        ...state.dashboard,
        promptCost: state.dashboard.promptCost + u.promptTokens,
        completionCost: state.dashboard.completionCost + u.completionTokens,
        cachedCost: state.dashboard.cachedCost + u.cachedTokens,
        totalCost: state.dashboard.totalCost + u.costUsd,
        // §Reasoning-fix：累加推理模型思维链 token；普通模型 undefined → 不累加（不会变 0）
        ...(u.reasoningTokens !== undefined
          ? { reasoningCost: state.dashboard.reasoningCost + u.reasoningTokens }
          : {}),
      };
      // §Bug6 §stale-question：run 进入终态（非 awaiting_user）时，清掉本 sid 上
      //   该 run 残留的 ask_user 挂起项。contracts/types/run.ts 的 timeout 语义要求
      //   renderer 在 timeout 时清 pendingQuestion；修前 run.completed 从不清 ——
      //   5min 超时后弹窗仍在，activeSessionBusy 由 pendingQuestion 驱动恒真，
      //   用户还能提交过期答案（后端 no resume payload → 会话突然停止）。
      const pendingForSid = state.pendingQuestionsBySession[sessionId];
      const shouldClearPending =
        ev.status !== 'awaiting_user' &&
        pendingForSid !== undefined &&
        pendingForSid.runId === ev.runId;
      const stateAfterStalePending: SessionState = shouldClearPending
        ? (() => {
            const { [sessionId]: _cleared, ...restPending } = state.pendingQuestionsBySession;
            return {
              ...state,
              pendingQuestionsBySession: restPending,
              pendingQuestion: state.activeSessionId === sessionId ? null : state.pendingQuestion,
            };
          })()
        : state;
      if (!r) {
        // 子 agent 完成（subagent.completed）时可能没自己的 record —— 跳过 record
        //   patch，但成本仍要累加。
        return {
          ...stateAfterStalePending,
          dashboard: dashboardAfter,
          busy: false,
          lastAction: `event:run.completed(orphan, ${ev.status})`,
        };
      }
      // §P2-D-fix：历史重放下 ev.at 是历史时间戳
      const finishedAt = (ev.at ?? (new Date().toISOString() as IsoTimestamp)) as IsoTimestamp;
      return {
        ...patchRun(stateAfterStalePending, sessionId, ev.runId, (cur) => ({
          ...cur,
          streaming: false,
          status: ev.status as RunRecord['status'],
          finishedAt,
        })),
        dashboard: dashboardAfter,
        busy: false,
        lastAction: `event:run.completed(${ev.runId}, ${ev.status})`,
      };
    }
    case 'error': {
      const runId = ev.runId;
      if (runId == null) {
        return { ...state, busy: false, lastAction: `event:error(${ev.code})` };
      }
      // §P2-D-fix：历史重放下 ev.at 是历史时间戳
      const finishedAt = (ev.at ?? (new Date().toISOString() as IsoTimestamp)) as IsoTimestamp;
      return {
        ...patchRun(state, sessionId, runId, (cur) => ({
          ...cur,
          streaming: false,
          status: 'failed' as const,
          errorMessage: ev.userMessage || ev.message,
          finishedAt,
        })),
        busy: false,
        lastAction: `event:error(${ev.code})`,
      };
    }
    // §llm-resilience P2：上游建连失败 → provider 正在指数退避重试。
    //   只把提示挂在 run 上，**不改 busy / streaming** —— run 还在跑，若误置
    //   busy=false 用户会在退避窗口里以为它已结束。
    case 'llm.retry': {
      const retryNotice = {
        attempt: ev.attempt,
        maxAttempts: ev.maxAttempts,
        reason: ev.reason,
      };
      const base = getRun(state, sessionId, ev.runId)
        ? state
        : ensureRunRecord(state, sessionId, ev.runId).state;
      return {
        ...patchRun(base, sessionId, ev.runId, (cur) => ({ ...cur, retryNotice })),
        lastAction: `event:llm.retry(${ev.attempt}/${ev.maxAttempts}, ${ev.reason})`,
      };
    }
    case 'budget.update':
      return updateBudget(state, ev);
    case 'cost.cap.exceeded':
      return { ...state, busy: false, lastAction: `event:cost.cap.exceeded(${ev.reason})` };
    // P1：运行中输入队列（真相源在主进程）。
    //   - 排队中的消息不写 messagesBySession（避免被当成历史 / 参与 history 拼装）
    //   - dispatched：刚派发的一条 → 落成正式 user 气泡
    case 'pending_input.updated': {
      const pending = [...ev.pending];
      let next: SessionState = {
        ...state,
        pendingInputsBySession: { ...state.pendingInputsBySession, [sessionId]: pending },
        lastAction: `event:pending_input.updated(${pending.length})`,
      };
      if (ev.dispatched) {
        const list = next.messagesBySession[sessionId] ?? [];
        const last = list[list.length - 1];
        // 竞态兜底：renderer 以为是空闲 → 已乐观插入 → main 实际入队后派发，
        //   此时同文本 user 消息已在末尾，不重复插入。
        const isDuplicate =
          last?.role === 'user' &&
          last.text === ev.dispatched.text &&
          Math.abs(Date.parse(last.timestamp) - Date.parse(ev.at)) < 5000;
        if (!isDuplicate) {
          next = {
            ...next,
            messagesBySession: {
              ...next.messagesBySession,
              [sessionId]: [
                ...list,
                {
                  id: `user-${ev.dispatched.id}`,
                  role: 'user',
                  text: ev.dispatched.text,
                  timestamp: ev.at,
                },
              ],
            },
          };
        }
      }
      return next;
    }
    // P2：插话已注入当前 run → 作为一条正式 user 气泡落进消息流。
    //   与 pending_input.updated(dispatched) 同型，但语义是「并进当前 run」。
    //   2026-11-18：插话可带图片（Ctrl+Enter 附件 / 「让 Agent 看这一屏」）→
    //   事件 attachments 直接转气泡回显（缩略图 dataUrl 已随事件携带）。
    case 'steer.applied': {
      const list = state.messagesBySession[sessionId] ?? [];
      const last = list[list.length - 1];
      const isDuplicate =
        last?.role === 'user' &&
        last.text === ev.text &&
        Math.abs(Date.parse(last.timestamp) - Date.parse(ev.at)) < 5000;
      if (isDuplicate) {
        return { ...state, lastAction: 'event:steer.applied(dup)' };
      }
      const attachments: StoreMessageAttachment[] | undefined =
        ev.attachments && ev.attachments.length > 0
          ? ev.attachments.map((a) => ({
              kind: a.kind as StoreMessageAttachment['kind'],
              name: a.name,
              mimeType: a.mimeType,
              dataUrl: a.dataUrl,
              status: 'ready' as const,
            }))
          : undefined;
      return {
        ...state,
        messagesBySession: {
          ...state.messagesBySession,
          [sessionId]: [
            ...list,
            {
              id: `user-steer-${ev.runId}-${list.length}`,
              role: 'user',
              text: ev.text,
              timestamp: ev.at,
              steerRunId: ev.runId,
              ...(attachments !== undefined ? { attachments } : {}),
            },
          ],
        },
        lastAction: 'event:steer.applied',
      };
    }
    // §human-input §Bug2：ask_user 工具挂起 → 把请求存进 pendingQuestionsBySession
    //   全量缓存（key=sessionId），projected pendingQuestion 按 activeSessionId
    //   同步覆盖。多 session 并发互不干扰；用户切回旧 session 仍能看到自己 session 的 ask。
    //   关键改动：ev 来自 sessionId 上下文（reduceEvent 的第二参数），用它做缓存 key —— 不会
    //   出现「ev 没带 sid，由 reducer 误判该用谁的 sid」的情况。
    case 'question.asked': {
      const cacheKey = sessionId;
      const nextPending: PendingQuestion = {
        sessionId: cacheKey,
        requestId: ev.requestId,
        runId: ev.runId,
        questions: ev.questions,
      };
      const nextCache: Record<SessionId, PendingQuestion> = {
        ...state.pendingQuestionsBySession,
        [cacheKey]: nextPending,
      };
      return {
        ...state,
        pendingQuestionsBySession: nextCache,
        // §Bug2：仅当挂起的就是 active session 时同步到 projected 字段，UI 才弹卡。
        //   切 tab 时由 setActive reducer 重投影 —— 当前活跃 session 已切换，弹卡立刻出现。
        pendingQuestion: state.activeSessionId === cacheKey ? nextPending : state.pendingQuestion,
        busy: false,
        lastAction: `event:question.asked(${ev.requestId})`,
      };
    }

    // 人工审核：permission.requested 写入 per-session 缓存并投影给 UI；
    //   permission.resolved 清掉对应 requestId（可能是别的 session 的，按 requestId 反查）。
    case 'permission.requested': {
      const nextPending: PendingPermission = {
        sessionId,
        requestId: ev.requestId,
        runId: ev.runId,
        detail: ev.detail,
      };
      return {
        ...state,
        pendingPermissionsBySession: {
          ...state.pendingPermissionsBySession,
          [sessionId]: nextPending,
        },
        pendingPermission:
          state.activeSessionId === sessionId ? nextPending : state.pendingPermission,
        // 等待人工审核期间 run 不再产出 token，输入框保持可编辑状态
        busy: false,
        lastAction: `event:permission.requested(${ev.requestId})`,
      };
    }
    case 'permission.resolved': {
      const rest: Record<SessionId, PendingPermission> = {};
      for (const [sid, p] of Object.entries(state.pendingPermissionsBySession) as [
        SessionId,
        PendingPermission,
      ][]) {
        if (p.requestId !== ev.requestId) rest[sid] = p;
      }
      return {
        ...state,
        pendingPermissionsBySession: rest,
        pendingPermission:
          state.pendingPermission?.requestId === ev.requestId ? null : state.pendingPermission,
        lastAction: `event:permission.resolved(${ev.requestId})`,
      };
    }
    // P2-9：todo 清单快照（todo_write 成功后由 orchestrator 发布）
    case 'todo.updated': {
      return {
        ...state,
        todosBySession: { ...state.todosBySession, [ev.sessionId]: ev.items },
        lastAction: `event:todo.updated(${ev.items.length})`,
      };
    }
    case 'context.compacted':
    case 'budget.alert':
    case 'loop.guard':
    case 'checkpoint.created':
    case 'subagent.spawned':
    case 'subagent.started':
    case 'subagent.event':
    case 'subagent.completed':
    case 'memory.updated':
    case 'index.progress':
    case 'runtime.recovered':
      return { ...state, lastAction: `event:${ev.kind}` };
    // §human-input §cross-restart-recovery（实时下发补齐）：ask_user 用户提交答案
    //   后 kernel 同步 emit 本事件（orchestrator.resumeHuman）。reducer 把 role='user_choice'
    //   的 StoreMessage 推到对应 session 的 messagesBySession —— ChatMessage 渲染
    //   UserChoiceBubble（与 history.load 拉到 user_choice 走同一路径）。
    //   - message.meta.userChoice 已强类型化（contracts.MessageMeta.userChoice），
    //     直接透传到 StoreMessage.meta 即可。
    //   - text 取 parts[0].text（user_choice 已规约 parts 长度=1：join selectedLabels）。
    //   - id 用 `user_choice-${message.id}`：与 history.load 回放这条消息（message.appended
    //     里的同一个 message.id）共用同一 id —— 两条路径天然按 id 去重。
    //   - §dedupe-fix：本事件可能不带 seq（kernel 旧版本 / 退化路径），也可能被重复投递
    //     （多路订阅转发）。因此这里做**幂等**：同 id 已存在 → 直接 no-op，
    //     不能依赖「React key 同 id 会去重」（外层列表 key 带索引，会真的渲染两张）。
    case 'user.choice.recorded': {
      const sid = ev.sessionId;
      const text = (ev.message.parts ?? []).map((p) => (p.type === 'text' ? p.text : '')).join('');
      const ucMeta = ev.message.meta?.userChoice ?? null;
      const newId = `user_choice-${ev.message.id}`;
      const cur = state.messagesBySession[sid] ?? [];
      if (cur.some((m) => m.id === newId)) {
        return {
          ...state,
          lastAction: `event:user.choice.recorded(dup:${ev.runId})`,
        };
      }
      const newMsg: StoreMessage = {
        id: newId,
        role: 'user_choice',
        text,
        timestamp: ev.at,
        ...(ucMeta ? { meta: { userChoice: ucMeta } } : {}),
      };
      return {
        ...state,
        messagesBySession: {
          ...state.messagesBySession,
          [sid]: [...cur, newMsg],
        },
        lastAction: `event:user.choice.recorded(${ev.runId})`,
      };
    }
  }
}

/** §C+.1：budget.update — §13.3 节流：1s 内只接受一次 */
function updateBudget(
  state: SessionState,
  ev: Extract<AgentEvent, { kind: 'budget.update' }>,
): SessionState {
  const now = Date.now();
  if (state.lastBudgetAt > 0 && now - state.lastBudgetAt < 1000) {
    return { ...state, lastAction: 'event:budget.update(throttled)' };
  }
  return {
    ...state,
    dashboard: {
      ...state.dashboard,
      contextUsageRatio: ev.report.usageRatio,
      cachedRatio: ev.report.cacheHitRatio,
    },
    lastBudgetAt: now,
    lastAction: 'event:budget.update',
  };
}

// ───── Vanilla observer store ─────

export interface SessionStore {
  getState: () => SessionState;
  dispatch: (action: SessionAction) => void;
  subscribe: (listener: () => void) => () => void;
}

/**
 * §C.2：构造 vanilla store。
 *   - 单 reducer + 初始 state
 *   - subscribe 注册 listener；dispatch 后通知全部 listener
 *   - listener 只在 dispatch 时触发；不会因外部副作用自动通知（避免循环）
 */
export function createSessionStore(
  reducer: (state: SessionState, action: SessionAction) => SessionState = sessionReducer,
  initial: SessionState = initialSessionState,
): SessionStore {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    dispatch(action) {
      const next = reducer(state, action);
      if (next === state) return;
      state = next;
      // 复制 listeners 防止 listener 中调 unsubscribe 导致迭代中断
      for (const l of [...listeners]) l();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

// 给现存引用保留的轻量类型（不影响已有 import）
export type { MessageId };

/**
 * docs/PLAN-multi-session-parallel P5：派生「运行中的 sessionId 集合」。
 *   用于侧栏会话列表显示「正在运行」徽标；不依赖全局 busy（busy 单会话语义）。
 *   运行中定义：runsBySession[sid] 存在 RunRecord.streaming===true
 *   （reducer 在 run.started 时置 true，run.completed 时清；catch-up 不破坏）。
 */
export function selectRunningSessionIds(state: SessionState): SessionId[] {
  const out: SessionId[] = [];
  for (const [sid, runs] of Object.entries(state.runsBySession)) {
    // status==='running' 一直保持到 run.completed（streaming 会在 message.completed 提前落 false）
    if (runs.some((r) => r.status === 'running')) out.push(sid as SessionId);
  }
  return out;
}

/**
 * §Sidebar-order-v2 — 侧栏排序：**单一排序键** = 用户可见活跃时间（updatedAt）倒序。
 *
 *   为什么去掉「运行中单独置顶」分组（§Sidebar-running-first 的老规则）：
 *     老规则让运行中的会话跳到最前，run 一结束又落回原位 —— 用户观感是
 *     「会话上下乱跳 / 跑完就找不到了」。根因是**存在两套互相打架的排序规则**：
 *       规则 A：运行中 → 置顶
 *       规则 B：其余 → 按 store 的冻结顺序
 *     现在只剩一条规则（按活跃时间），位置变化就一定对应「真的活跃了」，
 *     不会再出现"为了置顶而置顶"的上→下位移。
 *
 *   运行态改由**已有的红点徽标**表达（session-running-badge），不参与排序 ——
 *     徽标是"状态"，位置是"顺序"，两者分离后互不干扰。
 *
 *   排序键 updatedAt 的刷新时机（见 SessionListItem.updatedAt 注释）：
 *     只在发消息 / run 完成 / 需要人类输入时刷新 → 稳定且符合直觉。
 *
 *   注：本函数是**派生排序**，不改动 store 里的 sessions 数组顺序 ——
 *     reducer 侧的 sessions 保持"插入序稳定"这一不变式，排序只在这里发生。
 *
 *   @param sessions 会话条目（需带 updatedAt）
 *   @returns 按 updatedAt 倒序的新数组；时间相同/缺失时按 id 升序兜底（确定性）
 */
export function orderSessionsForSidebar<T extends { id: string; updatedAt?: string }>(
  sessions: readonly T[],
): T[] {
  const decorated = sessions.map((s, index) => {
    const ms = Date.parse(s.updatedAt ?? '');
    return { s, index, ms: Number.isFinite(ms) ? ms : null };
  });
  decorated.sort((a, b) => {
    // 有时间的排在无时间的前面
    if (a.ms === null && b.ms === null) return a.index - b.index;
    if (a.ms === null) return 1;
    if (b.ms === null) return -1;
    // 时间倒序（最近活跃的在上）
    if (a.ms !== b.ms) return b.ms - a.ms;
    // 同一毫秒 → 按 id 升序兜底（确定性，避免同位抖动）
    return a.s.id < b.s.id ? -1 : a.s.id > b.s.id ? 1 : a.index - b.index;
  });
  return decorated.map((d) => d.s);
}

/**
 * P1：当前 active session 是否真的有一个 run 在跑。
 *   InputBox / ModelSwitcher 用它替代全局 busy —— 多会话并行时互不影响。
 */
export function selectActiveSessionRunning(state: SessionState): boolean {
  const sid = state.activeSessionId;
  if (!sid) return false;
  return (state.runsBySession[sid] ?? []).some((r) => r.status === 'running');
}

/** P1：当前 active session 排队中的消息（无 → 空数组）。 */
export function selectActivePendingInputs(state: SessionState): readonly PendingInput[] {
  const sid = state.activeSessionId;
  if (!sid) return [];
  return state.pendingInputsBySession[sid] ?? [];
}
