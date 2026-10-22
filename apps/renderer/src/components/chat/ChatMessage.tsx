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

import type { RunStatus } from '@shanhai/contracts';
import { type ReactNode, useMemo, useState } from 'react';
import { Markdown } from '../../lib/markdown.tsx';
import { splitThinkTags } from '../../lib/think-tags.ts';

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
                  ) : (
                    <li
                      className="user-choice-option empty"
                      data-testid={`user-choice-option-${i}-empty`}
                    >
                      <span className="user-choice-option-text">（未答）</span>
                    </li>
                  )}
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
}

const ROLE_LABEL: Record<'user' | 'system' | 'assistant', string> = {
  user: '你',
  system: '令',
  assistant: '烛龙',
};

export function UserMessageBubble({
  senderRole,
  text,
  timestamp,
  steer,
}: UserMessageBubbleProps): ReactNode {
  const roleLabel = ROLE_LABEL[senderRole];
  const time = formatTime(timestamp);
  return (
    <div
      className={`message message-${senderRole}`}
      data-role={senderRole}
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
        <div className="message-text-wrap">
          <span className="text">{text}</span>
        </div>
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
  durationMs?: number;
  startedAt: string;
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
  toolCalls: RunToolCallLite[];
  errorMessage?: string;
  startedAt: string;
  finishedAt?: string;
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

export function RunBubble(props: RunBubbleProps): ReactNode {
  const { status, streaming, text, reasoning, toolCalls, errorMessage, startedAt } = props;
  const startedTime = formatTime(startedAt);

  // v1.84：从 text 中分离 <think>…</think> 块，并合到 reasoning。
  //   - provider 通过 reasoning 通道 emit 的内容 + 内联 think 块文本一并折叠展示。
  //   - 主气泡正文只剩 content，按 Markdown 渲染。
  const { displayText, combinedReasoning } = useMemo(() => {
    const split = splitThinkTags(text);
    const inlineReasoning = split.reasoning;
    const merged = [reasoning, inlineReasoning].filter((s) => s.trim().length > 0);
    return {
      displayText: split.content,
      combinedReasoning: merged.join('\n\n'),
    };
  }, [text, reasoning]);

  const isReasoningEmpty = combinedReasoning.length === 0;
  const isToolCallsEmpty = toolCalls.length === 0;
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
        </div>
        <div className="message-text-wrap">
          {/* 主回复文本（Markdown 渲染；think 块已剥离） */}
          {displayText.trim().length > 0 ? (
            <div className="text">
              <Markdown source={displayText} />
              {streaming ? (
                <span className="streaming-dots" role="status" aria-label="正在输出">
                  <span />
                  <span />
                  <span />
                </span>
              ) : null}
            </div>
          ) : streaming ? (
            <span className="text-muted">（正在生成…）</span>
          ) : (
            <span className="text-muted">（无文本回复）</span>
          )}
          {!streaming && displayText.trim().length > 0 ? (
            <span className="message-seal-end" aria-hidden="true" />
          ) : null}

          {/* 折叠：思考过程（合并 provider reasoning + 内联 think 块） */}
          {!isReasoningEmpty ? (
            <details className="zh-run-reasoning" open={false}>
              <summary>
                <span className="zh-run-reasoning-glyph" aria-hidden="true">
                  思
                </span>
                <span className="zh-run-reasoning-label">思考过程</span>
                <span className="zh-run-reasoning-meta">{combinedReasoning.length} 字</span>
              </summary>
              <pre className="zh-run-reasoning-body">{combinedReasoning}</pre>
            </details>
          ) : null}

          {/* 折叠：工具调用 / 运行过程 */}
          {!isToolCallsEmpty ? <RunToolTimeline toolCalls={toolCalls} /> : null}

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

// ─── 工具调用时间线（折叠），默认开 ─────────────────────────────────────

function RunToolTimeline({ toolCalls }: { toolCalls: RunToolCallLite[] }): ReactNode {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const visible = showAll ? toolCalls : toolCalls.slice(0, 4);
  const hidden = toolCalls.length - visible.length;
  return (
    <details className="zh-run-tools" open={true}>
      <summary>
        <span className="zh-run-tools-glyph" aria-hidden="true">
          器
        </span>
        <span className="zh-run-tools-label">运行过程</span>
        <span className="zh-run-tools-meta">{toolCalls.length} 个工具调用</span>
        <span className="zh-run-tools-chevron" aria-hidden="true">
          ▾
        </span>
      </summary>
      <ol className="zh-run-tools-list">
        {visible.map((t, i) => {
          const key = `${t.toolCallId}-${i}`;
          const isOpen = expandedId === key;
          return (
            <li
              key={key}
              className="zh-run-tools-item"
              data-status={t.status}
              data-error={t.isError ? 'true' : 'false'}
            >
              <button
                type="button"
                className="zh-run-tools-row"
                onClick={() => setExpandedId(isOpen ? null : key)}
                aria-expanded={isOpen}
              >
                <span
                  className="zh-run-tools-status"
                  data-status={t.status}
                  role="status"
                  aria-label={STATUS_TOOL_LABEL[t.status]}
                >
                  {STATUS_TOOL_GLYPH[t.status]}
                </span>
                <span className="zh-run-tools-name">{t.name}</span>
                {t.argsSummary ? <span className="zh-run-tools-args">{t.argsSummary}</span> : null}
                {t.durationMs != null ? (
                  <span className="zh-run-tools-duration">{formatDuration(t.durationMs)}</span>
                ) : null}
              </button>
              {isOpen && (t.resultPreview || t.resultFull) ? (
                <div className="zh-run-tools-preview">
                  <div className="zh-run-tools-preview-head">
                    <span className="zh-run-tools-preview-tag">OUTPUT</span>
                    <span className="zh-run-tools-preview-meta">
                      {(t.resultFull ?? '').length} chars
                    </span>
                  </div>
                  <pre className="zh-run-tools-preview-body">{t.resultFull ?? t.resultPreview}</pre>
                </div>
              ) : null}
            </li>
          );
        })}
      </ol>
      {hidden > 0 ? (
        <button
          type="button"
          className="zh-run-tools-show-more"
          onClick={(e) => {
            e.preventDefault();
            setShowAll(true);
          }}
        >
          展开剩余 {hidden} 个…
        </button>
      ) : null}
    </details>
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
