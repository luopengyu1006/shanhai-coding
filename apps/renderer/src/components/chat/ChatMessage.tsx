// ============================================================================
// chat/ChatMessage.tsx — v1.83 重构 + v1.84 markdown 升级
// 不再展示裸 ChatMessage；这里拆成两个组件：
//   - UserMessageBubble  → 我（用户）说
//   - RunBubble           → assistant 整次 run 的主气泡：
//                            text（Markdown 渲染）+ 折叠"思考" + 折叠"运行过程"
//
// 设计动机：
//   原本 ChatMessage 把每次 text.delta 当一条 message，结果 LLM 流一次 run
//   内被切成多个截断气泡，用户很难读。同时 tool.call.* 事件在主对话流里
//   也当成独立卡片展示，遮挡对话内容。
//   现在：每次 run 折叠成一条气泡；推理 / 工具链默认折叠；用户只看 summary。
//
// v1.84 升级：
//   - text 现在按 Markdown 渲染（标题/列表/代码/引用/表格/链接）。
//   - 兼容 provider 把推理内容塞进 <think>…</think> 的情况：用 splitThinkTags
//     把 text 中的 think 块抽出合并到 reasoning 折叠块（默认收起）。
//     这样无论 provider 走 reasoning 通道还是 inline 块，用户都只看正文。
// ============================================================================

import type { RunStatus, ViewEnvelope } from '@shanhai/contracts';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Markdown } from '../../lib/markdown.tsx';
import { splitThinkTags } from '../../lib/think-tags.ts';
import { ViewErrorBoundary, ViewRenderer } from '../views/ViewRenderer.tsx';

// ─── UserChoiceBubble — ask_user 提问 + 用户选项的不可交互回显 ──────────────
//
//   §human-input §cross-restart-recovery：role='user_choice' message 的渲染。
//   kernel resumeHuman 提交答案时把 questions + answers 落 SQLite message 表；
//   renderer 启动 / 切 session 时 history.load 拉到这条 message，由 ChatMessage
//   渲染循环识别 role === 'user_choice' → 用本组件渲染。
//
//   设计：
//   - 不可交互（用户不能改过去的选择）—— 仅做回显 / audit
//   - 每个 question 独立 card：header + question + 用户选中的 label（带 ✓）
//   - 主题走朱砂 / 青铜 + 烛瞳辉光（与 AskUserDialog 风格一致）
//   - collapsed 默认关闭细节（label description 不展开），hover 才显示完整 context
export interface UserChoiceBubbleProps {
  id: string;
  text: string;
  timestamp: string;
  meta:
    | {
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
          /** 「其他（自行输入）」的补充文本 */
          custom?: string;
        }>;
        runId: string;
      }
    | undefined;
}

export function UserChoiceBubble({ id, text, timestamp, meta }: UserChoiceBubbleProps): ReactNode {
  const time = formatTimeForChoice(timestamp);
  if (!meta) {
    // 兼容性 fallback：旧版本可能没填 meta，仍渲染带 text 占位
    return (
      <div
        className="message message-user-choice"
        data-role="user_choice"
        data-testid="user-choice-bubble"
        data-msg-id={id}
      >
        <span className="sender-avatar" aria-hidden="true">
          <span className="sender-avatar-char">择</span>
        </span>
        <div className="message-body">
          <div className="message-meta">
            <span className="message-role-label">我选了</span>
            <span className="message-time">{time}</span>
          </div>
          <div className="user-choice-fallback-text">{text || '(空)'}</div>
        </div>
      </div>
    );
  }
  return (
    <div
      className="message message-user-choice"
      data-role="user_choice"
      data-testid="user-choice-bubble"
      data-msg-id={id}
    >
      <span className="sender-avatar" aria-hidden="true">
        <span className="sender-avatar-char">择</span>
      </span>
      <div className="message-body">
        <div className="message-meta">
          <span className="message-role-label">我选了</span>
          <span className="message-time">{time}</span>
        </div>
        <ol className="user-choice-questions" data-testid="user-choice-questions">
          {meta.questions.map((q, i) => {
            const a = meta.answers[i];
            return (
              <li
                key={`${id}-q-${q.header || q.question}`}
                className="user-choice-question"
                data-testid={`user-choice-question-${i}`}
              >
                <div className="user-choice-question-header">
                  <span className="user-choice-question-header-text">
                    {q.header || `Q${i + 1}`}
                  </span>
                  <span className="user-choice-question-prompt">{q.question}</span>
                  {q.multiSelect ? (
                    <span className="user-choice-question-hint" role="img" aria-label="多选">
                      多选
                    </span>
                  ) : null}
                </div>
                <ul className="user-choice-options" data-testid={`user-choice-options-${i}`}>
                  {a?.selectedLabels.length ? (
                    a.selectedLabels.map((label) => (
                      <li
                        key={`${id}-a-${q.header || q.question}-${label}`}
                        className="user-choice-option selected"
                        data-testid={`user-choice-option-${i}-${label}`}
                        title={q.options.find((o) => o.label === label)?.description ?? ''}
                      >
                        <span className="user-choice-option-glyph" aria-hidden="true">
                          ✓
                        </span>
                        <span className="user-choice-option-text">
                          <span className="user-choice-option-label-text">{label}</span>
                          {q.options.find((o) => o.label === label)?.description ? (
                            <span className="user-choice-option-desc">
                              {q.options.find((o) => o.label === label)?.description}
                            </span>
                          ) : null}
                        </span>
                      </li>
                    ))
                  ) : a?.custom ? null : (
                    <li
                      className="user-choice-option empty"
                      data-testid={`user-choice-option-${i}-empty`}
                    >
                      <span className="user-choice-option-text">（未答）</span>
                    </li>
                  )}
                  {a?.custom ? (
                    <li
                      className="user-choice-option selected"
                      data-testid={`user-choice-custom-${i}`}
                    >
                      <span className="user-choice-option-glyph" aria-hidden="true">
                        ✎
                      </span>
                      <span className="user-choice-option-text">
                        <span className="user-choice-option-label-text">{a.custom}</span>
                        <span className="user-choice-option-desc">自行补充</span>
                      </span>
                    </li>
                  ) : null}
                </ul>
              </li>
            );
          })}
        </ol>
      </div>
    </div>
  );
}

function formatTimeForChoice(iso: string): string {
  // 与 UserMessageBubble 共享 time formatter（轻量内联避免跨文件依赖）：
  //   HH:MM:SS；缺日期上下文时看不出哪一天，但因为主对话气泡自带 run context，
  //   用户可结合上下文理解。
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

// ─── 单字印章 ─────────────────────────────────────────────────────────
const ROLE_AVATAR: Record<'user' | 'system' | 'assistant', string> = {
  user: '你',
  assistant: '烛',
  system: '令',
};

// ─── User / system 简易气泡（assistant 已统一走 RunBubble，详见 useShanhaiActions.loadAndSeedSession） ─────

export interface UserMessageAttachmentView {
  kind: 'image' | 'text' | 'file';
  name: string;
  mimeType: string;
  /** 图片附件的 dataURL 预览 */
  dataUrl?: string;
  /** 文本附件字数 / 图片、文件字节数 */
  size?: number;
  /** 主进程解析结果（历史回放来自 attachment_ref） */
  status?: 'ready' | 'needs_decision' | 'unsupported' | 'failed';
  reason?: string;
}

export interface UserMessageBubbleProps {
  id: string;
  /**
   * 历史回放已统一走 RunBubble（assistant），本组件只承担 user / system 角色。
   *   'assistant' 保留 type 仅为向后兼容（任何漏投影的 assistant 文本兜底走这里）。
   */
  senderRole: 'user' | 'system' | 'assistant';
  text: string;
  timestamp: string;
  /** P2 steer：运行中插话 —— 加一个轻量「插话」标记，与普通提问区分 */
  steer?: boolean;
  /** §M4-18-a：本条消息附带的图片 / 文本附件 */
  attachments?: readonly UserMessageAttachmentView[];
}

const ROLE_LABEL: Record<'user' | 'system' | 'assistant', string> = {
  user: '你',
  system: '令',
  assistant: '烛龙',
};

function formatAttachmentSize(a: UserMessageAttachmentView): string {
  if (a.kind === 'text') return `${a.size ?? 0} 字`;
  const bytes = a.size ?? 0;
  if (bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function attachmentStatusLabel(status: UserMessageAttachmentView['status']): string {
  if (status === 'needs_decision') return '需确认';
  if (status === 'unsupported') return '未解析';
  if (status === 'failed') return '解析失败';
  return '';
}

export function UserMessageBubble({
  id,
  senderRole,
  text,
  timestamp,
  steer,
  attachments,
}: UserMessageBubbleProps): ReactNode {
  const roleLabel = ROLE_LABEL[senderRole];
  const time = formatTime(timestamp);
  return (
    <div
      className={`message message-${senderRole}`}
      data-role={senderRole}
      data-message-id={id}
      data-streaming={false}
      data-steer={steer === true ? 'true' : undefined}
    >
      <span className="sender-avatar" aria-hidden="true">
        <span className="sender-avatar-char">{ROLE_AVATAR[senderRole]}</span>
      </span>
      <div className="message-body">
        <div className="message-meta">
          <span className="message-role-label">{roleLabel}</span>
          {steer === true ? <span className="message-steer-flag">插话</span> : null}
          <span className="message-time">{time}</span>
        </div>
        {attachments && attachments.length > 0 ? (
          <ul className="message-attachments" aria-label="附件">
            {attachments.map((a) => (
              <li key={`${a.kind}-${a.name}`} className="message-attachment" data-kind={a.kind}>
                {a.kind === 'image' && a.dataUrl ? (
                  <img className="message-attachment-thumb" src={a.dataUrl} alt={a.name} />
                ) : (
                  <span className="message-attachment-icon" aria-hidden="true">
                    {a.kind === 'file' ? '件' : '文'}
                  </span>
                )}
                <span className="message-attachment-meta">
                  <span className="message-attachment-name" title={a.reason ?? a.name}>
                    {a.name}
                  </span>
                  <span className="message-attachment-size">
                    {formatAttachmentSize(a)}
                    {attachmentStatusLabel(a.status) ? ` · ${attachmentStatusLabel(a.status)}` : ''}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        {text.length > 0 ? (
          <div className="message-text-wrap">
            <span className="text">{text}</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

// ─── Run 气泡（assistant 整次 run 的主气泡） ─────────────────────────────

export interface RunToolCallLite {
  toolCallId: string;
  name: string;
  argsSummary: string;
  status: 'running' | 'succeeded' | 'failed' | 'denied' | 'aborted' | 'pending';
  isError: boolean;
  resultPreview?: string;
  resultFull?: string;
  /** ADR-0088：工具结果的结构化视图（有则优先于纯文本渲染） */
  view?: ViewEnvelope;
  durationMs?: number;
  startedAt: string;
}

/**
 * §Reasoning-UI：按 LLM 轮次聚合的「思考 + 该轮工具调用」。
 *   一轮 = 一次 LLM 调用；turns.length 即"和模型对话了几轮 / 思考了几次"。
 *   toolCallIds 指向 RunBubbleProps.toolCalls 里的具体调用。
 */
export interface RunTurnView {
  index: number;
  reasoning: string;
  toolCallIds: string[];
}

export interface RunBubbleProps {
  runId: string;
  /**
   * §Bug5 §timeout-cleanup：status 含 'timeout'（5min ask_user 没答）。
   *   用 RunStatus | 'aborted' | 'running' 联合 —— RunStatus 已是 contracts 类型，
   *   contracts 加新枚举值时这里自动跟上。
   */
  status: 'running' | 'aborted' | RunStatus;
  streaming: boolean;
  text: string;
  reasoning: string;
  /** 按 LLM 轮次聚合的思考 / 工具（store 侧由事件流派生） */
  turns: RunTurnView[];
  toolCalls: RunToolCallLite[];
  errorMessage?: string;
  startedAt: string;
  finishedAt?: string;
  /** 当前会话工作区根：资源卡片的相对路径基准 */
  workspaceRoot?: string;
  /**
   * §branch — 分支回调：把「截至本 run 结论」的上下文复刻到新会话。
   *   不传 → 不渲染分支按钮（例如历史回放 / 无主进程的纯预览场景）。
   */
  onBranch?: (runId: string) => void;
  /** §branch — 分支按钮是否可用；false 时禁用（运行中 / 未结束的 run 不可分支） */
  branchable?: boolean;
  /**
   * §Run-process — 思考总字数（摘要）。
   *   历史会话以 summary 模式加载时，思维链正文已被主进程裁掉 → 只剩字数。
   */
  reasoningChars?: number;
  /**
   * §Run-process — 运行过程明细是否已懒加载。
   *   false = 只有摘要（历史会话默认态）→ 展开时先拉明细再渲染。
   */
  processLoaded?: boolean;
  /**
   * §Run-process — 懒加载该 run 的明细（思考全文 + 工具结果）。
   *   不传 → 不懒加载（实时对话，明细本来就在内存里）。
   */
  onLoadProcess?: (runId: string) => void;
  /** §Run-process — 明细加载中（折叠块显示「加载中…」） */
  processLoading?: boolean;
  /**
   * §Run-process — 本 run 来自历史事件流（不是实时对话）。
   *   历史 run 的折叠块**一律默认折叠**（失败也不例外），展开时再懒加载明细。
   */
  fromHistory?: boolean;
}

const STATUS_GLYPH: Record<RunBubbleProps['status'], string> = {
  running: '◐',
  completed: '✓',
  failed: '✕',
  aborted: '—',
  interrupted: '∥',
  budget_exceeded: '⚠',
  awaiting_user: '?',
  // §Bug5 §timeout-cleanup：5min ask_user 没答 → abortRun → 'timeout'
  timeout: '⌛',
};

const STATUS_LABEL: Record<RunBubbleProps['status'], string> = {
  running: '行中',
  completed: '已成',
  failed: '失败',
  aborted: '已止',
  interrupted: '暂停',
  budget_exceeded: '超额',
  awaiting_user: '待问',
  // §Bug5 §timeout-cleanup：5min ask_user 没答 → abortRun → 'timeout'
  timeout: '超时',
};

/**
 * §Reasoning-UI：展示模型。
 *
 * 核心原则：思考不抢正文的视觉权重，但必须**始终可访问**。
 *   - 运行中：一行状态 + 2 行「思考尾巴」速览，同时保留可展开的过程入口；
 *   - 结束后：折叠成一行收据（思考 N 字 / N 次工具），点开看「思考 → 工具」时序；
 *   - 失败 / 中断 / 超预算：自动展开（此时它是最有价值的证据）。
 *
 * 不设"短思考不展示"阈值 —— 任何思考都必须有入口，否则用户会认为内容丢失。
 */
const REASONING_TAIL_LINES = 2;
const REASONING_TAIL_LINE_MAX = 160;

/** 这些状态下自动展开「思考 / 运行过程」——排障优先于降噪。 */
const FAILURE_STATUSES: ReadonlySet<RunBubbleProps['status']> = new Set([
  'failed',
  'aborted',
  'interrupted',
  'budget_exceeded',
  'timeout',
]);

export function RunBubble(props: RunBubbleProps): ReactNode {
  const { status, streaming, text, reasoning, toolCalls, errorMessage, startedAt } = props;
  const workspaceRoot = props.workspaceRoot;
  // 防御式兜底：HMR / 旧调用方可能还没有 turns 字段
  const turns = props.turns ?? [];
  const startedTime = formatTime(startedAt);
  const running = status === 'running';
  const isFailure = errorMessage !== undefined || FAILURE_STATUSES.has(status);
  // §Run-process：历史 run 的折叠块**一律默认折叠**（失败也不例外）。
  //   失败自动展开是给实时对话的排障便利；历史会话里「失败」会被误判
  //   （awaiting_user / budget_exceeded 曾被降级成 interrupted），
  //   导致全部历史 run 展开 → 每个都触发一次懒加载 IPC。
  const defaultOpen = isFailure && props.fromHistory !== true;

  // 从 text 中分离 <think>…</think> 块，并合到 reasoning。
  //   - provider 通过 reasoning 通道 emit 的内容 + 内联 think 块文本一并折叠展示。
  //   - 主气泡正文只剩 content，按 Markdown 渲染。
  //   - thinkingOpen：内联 think 还没闭合 → 仍在思考，正文保持为空。
  const { displayText, combinedReasoning, thinkingOpen } = useMemo(() => {
    const split = splitThinkTags(text);
    const merged = [reasoning, split.reasoning].filter((s) => s.trim().length > 0);
    return {
      displayText: split.content,
      combinedReasoning: merged.join('\n\n'),
      thinkingOpen: split.open,
    };
  }, [text, reasoning]);

  const hasAnswer = displayText.trim().length > 0;
  const hasToolCalls = toolCalls.length > 0;
  // 按轮次展示的时间线：store 里有 turns 就直接用；
  //   老数据 / 内联 <think>（不经过 reasoning part）则兜底成单轮，避免思考被吞。
  const displayTurns = useMemo<RunTurnView[]>(() => {
    if (turns.length === 0) {
      if (combinedReasoning.length === 0 && toolCalls.length === 0) return [];
      return [
        {
          index: 1,
          reasoning: combinedReasoning,
          toolCallIds: toolCalls.map((t) => t.toolCallId),
        },
      ];
    }
    const hasTurnReasoning = turns.some((t) => t.reasoning.trim().length > 0);
    if (combinedReasoning.length === 0 || hasTurnReasoning) return turns;
    // 内联 think 不产生 reasoning part：RunRecord.text 只会保留最后一轮，
    //   因此把剥出来的思考补到最后一轮（不虚构更早轮次的内容）。
    return turns.map((t, i) =>
      i === turns.length - 1 ? { ...t, reasoning: combinedReasoning } : t,
    );
  }, [turns, combinedReasoning, toolCalls]);
  const thinkingLength = displayTurns.reduce((n, t) => n + t.reasoning.trim().length, 0);
  const turnCount = displayTurns.length;
  // §Run-process：历史会话以 summary 模式加载 → 明细被裁掉（thinkingLength=0），
  //   但主进程回了「思考 N 字」→ 用它当字数，避免折叠块不显示思考摘要。
  const summaryChars = props.reasoningChars ?? 0;
  const hasReasoning = thinkingLength > 0 || combinedReasoning.length > 0 || summaryChars > 0;
  // 过程入口：只要有思考或有工具就渲染（运行中也保留，用户可随时点开看实时全文）。
  const showProcess = hasReasoning || hasToolCalls;
  // 尾巴取"当前这几轮"的聚合文本；兼容只有 turns 没有 reasoning 的旧数据。
  const tailText =
    combinedReasoning.length > 0
      ? combinedReasoning
      : (displayTurns[displayTurns.length - 1]?.reasoning ?? '');
  // 运行中且还没开始输出正文 → 额外展示 2 行尾巴速览。
  const thinkingActive = running && !hasAnswer && tailText.length > 0;
  const activeTool = running ? (toolCalls.find((t) => t.status === 'running') ?? null) : null;
  const durationMs =
    running || !props.finishedAt
      ? null
      : Math.max(0, Date.parse(props.finishedAt) - Date.parse(startedAt));

  // 正文子树只在 text / streaming 变化时重建缓存；
  //   reasoning.delta 高频到达时，Markdown 树保持同一元素引用 → 跳过 diff。
  const answerNode = useMemo(
    () => (
      <div className="text">
        <Markdown source={displayText} {...(workspaceRoot ? { workspaceRoot } : {})} />
        {streaming ? (
          <span className="streaming-dots" role="status" aria-label="正在输出">
            <span />
            <span />
            <span />
          </span>
        ) : null}
      </div>
    ),
    [displayText, streaming, workspaceRoot],
  );

  return (
    <div
      className={`message message-assistant zh-run-bubble`}
      data-role="assistant"
      data-streaming={streaming ? 'true' : 'false'}
      data-run-status={status}
    >
      {/* 主头像 */}
      <span className="sender-avatar" aria-hidden="true">
        <span className="sender-avatar-char">{ROLE_AVATAR.assistant}</span>
      </span>
      <div className="message-body">
        <div className="message-meta">
          <span className="message-role-label">烛龙</span>
          <span className="message-time">{startedTime}</span>
          <span
            className="message-run-status"
            data-status={status}
            role="status"
            aria-label={STATUS_LABEL[status]}
          >
            {STATUS_GLYPH[status]}
          </span>
          {durationMs !== null ? (
            <span className="message-run-duration">{formatDuration(durationMs)}</span>
          ) : null}
          {/* §branch — 分支按钮：hover 气泡时出现，点击把「截至本结论」的上下文
              复刻到新会话。运行中不提供（结论还没成形，切点不合法）。 */}
          {props.onBranch ? (
            <button
              type="button"
              className="zh-run-branch-btn"
              data-testid="run-branch-button"
              data-branchable={props.branchable === false ? 'false' : 'true'}
              disabled={props.branchable === false}
              title={props.branchable === false ? '本轮尚未结束，无法分支' : '从此结论分支出新会话'}
              aria-label="从此结论分支出新会话"
              onClick={(e) => {
                e.stopPropagation();
                props.onBranch?.(props.runId);
              }}
            >
              <span className="zh-run-branch-glyph" aria-hidden="true">
                ⑂
              </span>
            </button>
          ) : null}
        </div>

        {/* 运行态：一行状态，原地更新（不追加、不铺开思考） */}
        {running ? (
          <RunProgressLine
            startedAt={startedAt}
            activeToolName={activeTool?.name ?? null}
            thinking={thinkingActive}
            hasAnswer={hasAnswer}
            toolCount={toolCalls.length}
            turnIndex={thinkingActive ? turnCount : null}
          />
        ) : null}

        <div className="message-text-wrap">
          {/* 主回复文本（Markdown 渲染；think 块已剥离）。
              useMemo 让 reasoning.delta 到达时不重渲染整棵 Markdown 树。 */}
          {hasAnswer ? (
            answerNode
          ) : running || thinkingOpen ? null : (
            <span className="text-muted">（无文本回复）</span>
          )}
          {!streaming && hasAnswer ? (
            <span className="message-seal-end" aria-hidden="true" />
          ) : null}

          {/* 运行中：只展示思考的最后两行（固定高度，不撑高气泡） */}
          {thinkingActive ? <ReasoningTail text={tailText} /> : null}

          {/* 收据 / 折叠：按 LLM 轮次展示「思考 → 该轮工具」（懒挂载，失败自动展开） */}
          {showProcess ? (
            <RunProcessFold
              runId={props.runId}
              turns={displayTurns}
              toolCalls={toolCalls}
              thinkingLength={thinkingLength}
              defaultOpen={defaultOpen}
              // §Run-process：明细未加载时（历史会话摘要态）用摘要字数当计数
              summaryChars={summaryChars}
              processLoaded={props.processLoaded !== false}
              processLoading={props.processLoading === true}
              {...(props.onLoadProcess ? { onLoadProcess: props.onLoadProcess } : {})}
              {...(workspaceRoot ? { workspaceRoot } : {})}
            />
          ) : null}

          {/* 错误信息 */}
          {errorMessage ? (
            <div className="zh-run-error" role="alert">
              <span className="zh-run-error-glyph" aria-hidden="true">
                警
              </span>
              <span className="zh-run-error-text">{errorMessage}</span>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

// ─── 运行态：一行状态 + 已用时长 ────────────────────────────────────────

function RunProgressLine(props: {
  startedAt: string;
  activeToolName: string | null;
  thinking: boolean;
  hasAnswer: boolean;
  toolCount: number;
  /** 当前正在进行的 LLM 轮次（1-based）；null 表示不在思考阶段 */
  turnIndex: number | null;
}): ReactNode {
  const elapsed = useElapsedSeconds(props.startedAt);
  const label = props.activeToolName
    ? `正在调用 ${props.activeToolName}`
    : props.thinking
      ? '正在思考'
      : props.hasAnswer
        ? '正在输出'
        : '准备中';
  return (
    <div className="zh-run-progress" data-testid="zh-run-progress" aria-live="polite">
      <span className="zh-run-progress-dot" aria-hidden="true" />
      <span className="zh-run-progress-label">{label}</span>
      {props.turnIndex !== null ? (
        <span className="zh-run-progress-turn">第 {props.turnIndex} 轮</span>
      ) : null}
      {props.toolCount > 0 ? (
        <span className="zh-run-progress-meta">{props.toolCount} 次调用</span>
      ) : null}
      <span className="zh-run-progress-elapsed">{formatDuration(elapsed * 1000)}</span>
    </div>
  );
}

/**
 * 运行中每秒刷新一次已用时长；非运行态不启动定时器。
 *   - 初值 0（而非 Date.now() - startedAt）：让 SSR / 视觉快照输出稳定，
 *     mount 后 effect 立刻校正为真实值。
 */
function useElapsedSeconds(startedAt: string): number {
  const startMs = Date.parse(startedAt);
  const [seconds, setSeconds] = useState<number>(0);
  useEffect(() => {
    const calc = (): number =>
      Number.isFinite(startMs) ? Math.max(0, Math.floor((Date.now() - startMs) / 1000)) : 0;
    setSeconds(calc());
    const timer = setInterval(() => setSeconds(calc()), 1000);
    return () => clearInterval(timer);
  }, [startMs]);
  return seconds;
}

// ─── 运行中：思考尾巴（固定 2 行，不撑高气泡） ──────────────────────────

function ReasoningTail({ text }: { text: string }): ReactNode {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-REASONING_TAIL_LINES)
    .map((line) =>
      line.length > REASONING_TAIL_LINE_MAX ? `${line.slice(0, REASONING_TAIL_LINE_MAX)}…` : line,
    );
  if (lines.length === 0) return null;
  return (
    <div className="zh-run-think-tail" data-testid="zh-run-think-tail" aria-live="polite">
      {lines.map((line) => (
        <div className="zh-run-think-tail-line" key={line}>
          {line}
        </div>
      ))}
    </div>
  );
}

// ─── 收据 / 折叠：按 LLM 轮次展示「思考 → 该轮工具」（正文懒挂载） ──────

/**
 * §Fold-state-memory — 折叠开合状态按 runId 记忆（模块级）。
 *
 *   背景：开合状态原本是 RunProcessFold 的局部 useState。而调用方给的 React key
 *   曾带数组下标（`r-${runId}-${i}`）→ 一旦前面插入元素，key 就变 → 组件 remount
 *   → 用户的开合状态被重置。改为按 runId 记忆后，即使组件重挂载也能恢复。
 *
 *   规模：每个会话的 run 数量有限（几十条），Map 体积可忽略；
 *   不做上限裁剪 —— 裁剪会让「回到很久以前的会话」时状态丢失。
 */
const FOLD_OPEN_STATE = new Map<string, boolean>();

function readFoldOpenState(runId: string, fallback: boolean): boolean {
  const v = FOLD_OPEN_STATE.get(runId);
  return v === undefined ? fallback : v;
}

function writeFoldOpenState(runId: string, open: boolean): void {
  FOLD_OPEN_STATE.set(runId, open);
}

function RunProcessFold(props: {
  runId: string;
  turns: RunTurnView[];
  toolCalls: RunToolCallLite[];
  thinkingLength: number;
  defaultOpen: boolean;
  workspaceRoot?: string;
  /** §Run-process：历史会话摘要态下的思考字数（明细未加载时用） */
  summaryChars?: number;
  /** §Run-process：明细是否已加载 */
  processLoaded?: boolean;
  /** §Run-process：明细加载中 */
  processLoading?: boolean;
  /** §Run-process：懒加载回调 */
  onLoadProcess?: (runId: string) => void;
}): ReactNode {
  const { turns, toolCalls, thinkingLength } = props;
  // §Fold-state-memory：初始值从按 runId 记忆的表里取（组件重挂载也能恢复）。
  const [open, setOpen] = useState<boolean>(() =>
    readFoldOpenState(props.runId, props.defaultOpen),
  );
  const [expandedTool, setExpandedTool] = useState<string | null>(null);
  useEffect(() => {
    // 运行结束转为失败时自动摊开证据
    if (props.defaultOpen) setOpen(true);
  }, [props.defaultOpen]);

  // §Run-process：展开且明细未加载 → 触发懒加载（拉该 run 的思考全文 + 工具结果）。
  //   失败时 processLoaded 仍为 false → 会再次触发（用户可重试）。
  //
  //   回调走 ref 读取，**不进 deps**：
  //     上层传下来的 onLoadProcess 是内联箭头（每次渲染新引用），
  //     若进 deps → 每次 store 变化都会重新触发本 effect →
  //     dispatch → useSyncExternalStore 通知 → 重渲染 → effect 再跑 →
  //     React 「Maximum update depth exceeded」。
  const processLoaded = props.processLoaded !== false;
  const onLoadProcessRef = useRef(props.onLoadProcess);
  useEffect(() => {
    onLoadProcessRef.current = props.onLoadProcess;
  }, [props.onLoadProcess]);
  useEffect(() => {
    if (!open || processLoaded) return;
    const fn = onLoadProcessRef.current;
    if (!fn) return;
    fn(props.runId);
  }, [open, processLoaded, props.runId]);

  const toggleOpen = useCallback(
    (next: boolean): void => {
      setOpen(next);
      writeFoldOpenState(props.runId, next);
    },
    [props.runId],
  );

  const toolById = useMemo(
    () => new Map(toolCalls.map((t) => [t.toolCallId, t] as const)),
    [toolCalls],
  );
  const toolCount = toolCalls.length;
  const turnCount = turns.length;
  const label = toolCount > 0 ? '运行过程' : '思考过程';
  // §Run-process：字数 = 明细里的实际字数（已加载）或摘要字数（未加载）。
  const chars = thinkingLength > 0 ? thinkingLength : (props.summaryChars ?? 0);
  // 「几轮对话」= 模型被调用了几次 = 思考了几次（无思考的轮次也计入）
  const meta = [
    `${turnCount} 轮对话`,
    ...(toolCount > 0 ? [`${toolCount} 次工具`] : []),
    ...(chars > 0 ? [`思考 ${chars} 字`] : []),
  ].join(' · ');

  return (
    <details
      className="zh-run-process"
      data-kind={toolCount > 0 ? 'tool' : 'thinking'}
      open={open}
      onToggle={(e) => toggleOpen(e.currentTarget.open)}
    >
      <summary>
        <span className="zh-run-process-glyph" aria-hidden="true">
          {toolCount > 0 ? '器' : '思'}
        </span>
        <span className="zh-run-process-label">{label}</span>
        <span className="zh-run-process-meta">{meta}</span>
        <span className="zh-run-process-chevron" aria-hidden="true">
          ▾
        </span>
      </summary>
      {/* 懒挂载：折叠时不把几万字思维链塞进 DOM */}
      {open ? (
        <ol className="zh-run-process-list">
          {turns.map((turn) => {
            const turnTools = turn.toolCallIds
              .map((id) => toolById.get(id))
              .filter((t): t is RunToolCallLite => t !== undefined);
            if (turn.reasoning.length === 0 && turnTools.length === 0) return null;
            return (
              <li className="zh-run-turn" key={`turn:${turn.index}`}>
                <div className="zh-run-turn-head">
                  <span className="zh-run-turn-badge">第 {turn.index} 轮</span>
                  <span className="zh-run-turn-meta">
                    {turn.reasoning.length > 0 ? `思考 ${turn.reasoning.length} 字` : '本轮无思考'}
                    {turnTools.length > 0 ? ` · ${turnTools.length} 个工具` : ''}
                  </span>
                </div>
                {turn.reasoning.length > 0 ? (
                  <div className="zh-run-turn-thinking">
                    <span className="zh-run-process-step-label" aria-hidden="true">
                      思
                    </span>
                    <pre className="zh-run-reasoning-body">{turn.reasoning}</pre>
                  </div>
                ) : null}
                {turnTools.length > 0 ? (
                  <ol className="zh-run-turn-tools">
                    {turnTools.map((tool) => (
                      <RunToolRow
                        key={tool.toolCallId}
                        tool={tool}
                        expanded={expandedTool === tool.toolCallId}
                        onToggle={() =>
                          setExpandedTool(expandedTool === tool.toolCallId ? null : tool.toolCallId)
                        }
                        {...(props.workspaceRoot ? { workspaceRoot: props.workspaceRoot } : {})}
                      />
                    ))}
                  </ol>
                ) : null}
              </li>
            );
          })}
          {/* §Run-process：明细未加载时的占位（加载中 / 已加载但无内容） */}
          {!processLoaded && turns.length === 0 ? (
            <li className="zh-run-turn" data-testid="zh-run-process-placeholder">
              <span className="zh-run-turn-meta">
                {props.processLoading === true ? '正在加载运行过程…' : '展开以加载运行过程'}
              </span>
            </li>
          ) : null}
        </ol>
      ) : null}
    </details>
  );
}

/** 单个工具调用行；点击展开输出。 */
function RunToolRow(props: {
  tool: RunToolCallLite;
  expanded: boolean;
  onToggle(): void;
  workspaceRoot?: string;
}): ReactNode {
  const { tool, expanded } = props;
  const hasOutput =
    tool.view !== undefined || tool.resultPreview !== undefined || tool.resultFull !== undefined;
  return (
    <li
      className="zh-run-tools-item"
      data-status={tool.status}
      data-error={tool.isError ? 'true' : 'false'}
    >
      <button
        type="button"
        className="zh-run-tools-row"
        onClick={props.onToggle}
        aria-expanded={expanded}
      >
        <span
          className="zh-run-tools-status"
          data-status={tool.status}
          role="status"
          aria-label={STATUS_TOOL_LABEL[tool.status]}
        >
          {STATUS_TOOL_GLYPH[tool.status]}
        </span>
        <span className="zh-run-tools-name">{tool.name}</span>
        {tool.argsSummary ? <span className="zh-run-tools-args">{tool.argsSummary}</span> : null}
        {tool.durationMs != null ? (
          <span className="zh-run-tools-duration">{formatDuration(tool.durationMs)}</span>
        ) : null}
      </button>
      {expanded && hasOutput ? (
        <div className="zh-run-tools-preview">
          <div className="zh-run-tools-preview-head">
            <span className="zh-run-tools-preview-tag">
              {tool.view !== undefined ? 'VIEW' : 'OUTPUT'}
            </span>
            <span className="zh-run-tools-preview-meta">
              {(tool.resultFull ?? '').length} chars
            </span>
          </div>
          {tool.view !== undefined ? (
            <ViewErrorBoundary
              {...(tool.resultFull !== undefined ? { fallbackText: tool.resultFull } : {})}
            >
              <ViewRenderer
                envelope={tool.view}
                {...(tool.resultFull !== undefined ? { fallbackText: tool.resultFull } : {})}
                {...(props.workspaceRoot ? { workspaceRoot: props.workspaceRoot } : {})}
              />
            </ViewErrorBoundary>
          ) : (
            <pre className="zh-run-tools-preview-body">{tool.resultFull ?? tool.resultPreview}</pre>
          )}
        </div>
      ) : null}
    </li>
  );
}

const STATUS_TOOL_GLYPH: Record<RunToolCallLite['status'], string> = {
  running: '◐',
  succeeded: '✓',
  failed: '✕',
  denied: '⊘',
  aborted: '—',
  pending: '○',
};

const STATUS_TOOL_LABEL: Record<RunToolCallLite['status'], string> = {
  running: '行中',
  succeeded: '已成',
  failed: '失败',
  denied: '已拒',
  aborted: '已止',
  pending: '待命',
};

// ─── utils ─────────────────────────────────────────────────────────────

/**
 * 把 ISO 时间戳渲染成「HH:mm」（按当前进程的本地时区）。
 * 注意：原先用 `iso.match(/T(\d{2}:\d{2})/)` 直接抠 UTC 字面，导致跨时区用户看到的
 *   时间与系统时钟差若干小时（§bugfix — v1.85 时区修正）。统一改成走 `new Date()`，
 *   与 SessionList.formatSessionDate 行为一致。
 */
export function formatTime(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number): string => n.toString().padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return `${m}m${s}s`;
}
