// ============================================================================
// chat/AskUserDialog.tsx — ask_user 工具的人类输入卡片（§human-input）
//
// 触发：orchestrator 在 ask_user 工具挂起时 emit `question.asked` 事件；
//   renderer 收到后 dispatch 把请求存进 SessionState.pendingQuestion，
//   main.tsx 挂载本组件显示问题卡片。
//
// 交互：每个 question 是一个 fieldset：
//   - multiSelect=false → radio（单选）
//   - multiSelect=true  → checkbox（多选；提交时数组转逗号串）
// 提交：onSubmit({ sessionId, requestId, answers: Record<questionIndex, answer> })
//   - answers 的 key 是 question 在数组中的下标（"0" / "1" / ...）
//   - value 是 option.label；multiSelect 多个选时用 ", " 连接
// 取消：onCancel({ sessionId, runId }) → 调 shanhai.session.interrupt
//
// 设计要点（参考 PermissionDialog）：
//   - visible=false 时返 null
//   - 全部 props 注入；组件不持有状态
//   - 单测：useShanhaiActions.test 调 onSubmit/onCancel 验证 IPC 入参；
//     本组件 vitest 覆盖渲染 / 单选 / 多选 / 提交
// ============================================================================

import type { RunId, SessionId, UserQuestion } from '@shanhai/contracts';
import type { ReactNode } from 'react';
import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';

/** UI 固定追加的「其他」项：模型不能自定义，也不会出现在 answers 里 */
const CUSTOM_LABEL = '其他（自行输入）';
const CUSTOM_MAX_LENGTH = 500;

/** 「其他」是否被勾选（单选 = 值等于 label；多选 = 数组包含） */
export function isCustomSelected(value: string | string[] | undefined): boolean {
  return Array.isArray(value) ? value.includes(CUSTOM_LABEL) : value === CUSTOM_LABEL;
}

/**
 * 是否要清空草稿。
 *   - requestId 变成空串只表示「当前会话暂时没有挂起提问」（例如切到别的会话），
 *     此时组件仍然 mounted，必须保留已选内容，切回来才能继续作答。
 *   - 只有真正切换到另一条提问（非空且不同）才清空。
 */
export function shouldResetAskDraft(prevRequestId: string, nextRequestId: string): boolean {
  return prevRequestId !== '' && nextRequestId !== '' && prevRequestId !== nextRequestId;
}

/**
 * 把 UI 选择整理成提交载荷：
 *   answers = 选中的选项标签（逗号分隔，不含「其他」）
 *   custom  = 「其他」里填的文本（仅在该项被勾选时提交）
 */
export function buildAskUserAnswerPayload(
  questions: readonly UserQuestion[],
  selected: Readonly<Record<string, string | string[]>>,
  custom: Readonly<Record<string, string>>,
): { answers: Record<string, string>; custom?: Record<string, string> } {
  const answers: Record<string, string> = {};
  const customAnswers: Record<string, string> = {};
  for (let i = 0; i < questions.length; i += 1) {
    const value = selected[String(i)];
    const picked = (Array.isArray(value) ? value : value === undefined ? [] : [value]).filter(
      (label) => label !== CUSTOM_LABEL,
    );
    answers[String(i)] = picked.join(', ');
    const text = (custom[String(i)] ?? '').trim();
    if (text.length > 0 && isCustomSelected(value)) customAnswers[String(i)] = text;
  }
  return {
    answers,
    ...(Object.keys(customAnswers).length === 0 ? {} : { custom: customAnswers }),
  };
}

export interface AskUserDialogProps {
  visible: boolean;
  sessionId: SessionId;
  requestId: string;
  runId: RunId;
  questions: readonly UserQuestion[];
  onSubmit(input: {
    sessionId: SessionId;
    requestId: string;
    answers: Record<string, string>;
    /** 「其他（自行输入）」自由文本：key = 问题下标 */
    custom?: Record<string, string>;
  }): void;
  onCancel(input: { sessionId: SessionId; requestId: string; runId: RunId }): void;
}

export function AskUserDialog({
  visible,
  sessionId,
  requestId,
  runId,
  questions,
  onSubmit,
  onCancel,
}: AskUserDialogProps): ReactNode | null {
  // 单选：单值；多选：Set<optionLabel>；custom 存「其他」自由文本。
  const [selected, setSelected] = useState<Record<string, string | string[]>>({});
  const [custom, setCustom] = useState<Record<string, string>>({});
  const [minimized, setMinimized] = useState(false);
  // 收起动画进行中：卡片先缩向左下角，animationend 后再切到胶囊
  const [minimizing, setMinimizing] = useState(false);
  // 同一组件可能被连续复用给不同提问：只在「换了另一条非空提问」时清空草稿。
  //   切到别的会话（requestId 临时变成 ''）不能清空，也不能把 draftRequestId 覆盖成 ''，
  //   否则切回来会被误判成「新提问」而清空。
  const [draftRequestId, setDraftRequestId] = useState(requestId);
  if (requestId !== '' && requestId !== draftRequestId) {
    if (shouldResetAskDraft(draftRequestId, requestId)) {
      setSelected({});
      setCustom({});
      setMinimized(false);
      setMinimizing(false);
    }
    setDraftRequestId(requestId);
  }

  const isCustomPicked = (i: number): boolean => isCustomSelected(selected[String(i)]);

  const allAnswered = useMemo(() => {
    return questions.every((q, i) => {
      const v = selected[String(i)];
      const hasCustom = (custom[String(i)] ?? '').trim().length > 0;
      if (q.multiSelect) {
        const picked = Array.isArray(v) ? v.filter((x) => x !== CUSTOM_LABEL) : [];
        const customPicked = Array.isArray(v) && v.includes(CUSTOM_LABEL);
        return customPicked ? hasCustom : picked.length > 0;
      }
      if (v === CUSTOM_LABEL) return hasCustom;
      return typeof v === 'string' && v.length > 0;
    });
  }, [questions, selected, custom]);

  if (!visible) return null;

  // 最小化：只留一个悬浮胶囊，方便先去看推演路径再回来回答。
  //   胶囊 Portal 到输入区的锚点（「令 / 径」上方），让用户知道“收去哪了”。
  if (minimized) {
    const pill = (
      <div className="ask-user-minimized" data-testid="ask-user-minimized">
        <button
          type="button"
          className="ask-user-minimized-button"
          onClick={() => setMinimized(false)}
          data-testid="ask-user-restore"
          title="展开提问卡片"
        >
          <span className="ask-user-minimized-seal" aria-hidden="true">
            问
          </span>
          <span className="ask-user-minimized-text">模型在等你回答</span>
          <span className="ask-user-minimized-action">展开</span>
        </button>
      </div>
    );
    const anchor =
      typeof document === 'undefined' ? null : document.querySelector('[data-ask-user-anchor]');
    return anchor ? createPortal(pill, anchor) : pill;
  }

  function handleSingle(i: number, label: string) {
    setSelected((s) => ({ ...s, [String(i)]: label }));
  }
  function handleToggle(i: number, label: string) {
    setSelected((s) => {
      const cur = s[String(i)];
      const arr = Array.isArray(cur) ? [...cur] : [];
      const idx = arr.indexOf(label);
      if (idx >= 0) arr.splice(idx, 1);
      else arr.push(label);
      return { ...s, [String(i)]: arr };
    });
  }
  function handleCustomChange(i: number, text: string) {
    setCustom((c) => ({ ...c, [String(i)]: text }));
  }
  function handleSubmit() {
    const payload = buildAskUserAnswerPayload(questions, selected, custom);
    onSubmit({ sessionId, requestId, ...payload });
  }
  function handleCancel() {
    // §Bug4 §Bug3：取消按钮带 requestId —— store.pendingQuestion.sessionId 是挂起
    //   时的真值 sid，requestId 是 bridge 唯一键；runId 仅做 fallback 日志用。
    onCancel({ sessionId, requestId, runId });
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="ask_user — 模型向你提问"
      className="ask-user-dialog"
      data-testid="ask-user-dialog"
      data-minimizing={minimizing ? 'true' : 'false'}
    >
      <div
        className="ask-user-card"
        onAnimationEnd={() => {
          if (minimizing) {
            setMinimizing(false);
            setMinimized(true);
          }
        }}
      >
        <header className="ask-user-card-head">
          <span className="ask-user-seal" aria-hidden="true">
            问
          </span>
          <div className="ask-user-head-text">
            <h2 className="ask-user-card-title">需示下 · 模型请你定夺</h2>
            <p className="ask-user-card-sub">回答下列问题后，模型将继续执行任务。</p>
          </div>
          <button
            type="button"
            className="ask-user-minimize"
            onClick={() => setMinimizing(true)}
            disabled={minimizing}
            data-testid="ask-user-minimize"
            aria-label="最小化提问卡片"
            title="最小化（先去看推演路径）"
          >
            <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" focusable="false">
              <path d="M3.2 7h7.6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
        </header>

        <ol className="ask-user-questions" data-testid="ask-user-questions">
          {questions.map((q, i) => {
            const idx = String(i);
            const isMulti = q.multiSelect;
            return (
              <li
                key={`${idx}-${q.header}`}
                className="ask-user-question"
                data-testid={`ask-user-question-${idx}`}
              >
                <fieldset>
                  <legend className="ask-user-question-header">
                    <span className="ask-user-question-header-text">{q.header}</span>
                    <span className="ask-user-question-prompt">{q.question}</span>
                    {isMulti ? (
                      <span className="ask-user-question-hint" role="img" aria-label="多选">
                        多选
                      </span>
                    ) : (
                      <span className="ask-user-question-hint" role="img" aria-label="单选">
                        单选
                      </span>
                    )}
                  </legend>
                  <ul className="ask-user-options">
                    {q.options.map((opt) => {
                      const cur = selected[idx];
                      const checked = isMulti
                        ? Array.isArray(cur) && cur.includes(opt.label)
                        : cur === opt.label;
                      return (
                        <li key={opt.label} className="ask-user-option">
                          <label
                            className={`ask-user-option-label${checked ? ' checked' : ''}`}
                            data-checked={checked ? 'true' : 'false'}
                          >
                            <input
                              type={isMulti ? 'checkbox' : 'radio'}
                              name={`ask-user-${idx}`}
                              value={opt.label}
                              checked={checked}
                              onChange={() =>
                                isMulti ? handleToggle(i, opt.label) : handleSingle(i, opt.label)
                              }
                              data-testid={`ask-user-option-${idx}-${opt.label}`}
                            />
                            <span className="ask-user-option-glyph" aria-hidden="true">
                              {checked ? '✓' : ''}
                            </span>
                            <span className="ask-user-option-text">
                              <span className="ask-user-option-label-text">{opt.label}</span>
                              <span className="ask-user-option-desc">{opt.description}</span>
                            </span>
                          </label>
                        </li>
                      );
                    })}
                    {/* 「其他」固定项：模型给的选项不合适时写自己的想法 */}
                    <li className="ask-user-option ask-user-option--custom" key="__custom__">
                      <label
                        className={`ask-user-option-label${isCustomPicked(i) ? ' checked' : ''}`}
                        data-checked={isCustomPicked(i) ? 'true' : 'false'}
                      >
                        <input
                          type={isMulti ? 'checkbox' : 'radio'}
                          name={`ask-user-${idx}`}
                          value={CUSTOM_LABEL}
                          checked={isCustomPicked(i)}
                          onChange={() =>
                            isMulti ? handleToggle(i, CUSTOM_LABEL) : handleSingle(i, CUSTOM_LABEL)
                          }
                          data-testid={`ask-user-option-${idx}-custom`}
                        />
                        <span className="ask-user-option-glyph" aria-hidden="true">
                          {isCustomPicked(i) ? '✓' : ''}
                        </span>
                        <span className="ask-user-option-text">
                          <span className="ask-user-option-label-text">{CUSTOM_LABEL}</span>
                          <span className="ask-user-option-desc">选项不合适？写你自己的想法</span>
                        </span>
                      </label>
                      {isCustomPicked(i) ? (
                        <input
                          type="text"
                          className="ask-user-custom-input"
                          value={custom[idx] ?? ''}
                          maxLength={CUSTOM_MAX_LENGTH}
                          placeholder="输入你的答案…"
                          onChange={(e) => handleCustomChange(i, e.target.value)}
                          data-testid={`ask-user-custom-input-${idx}`}
                          aria-label={`问题 ${idx} 的自定义答案`}
                        />
                      ) : null}
                    </li>
                  </ul>
                </fieldset>
              </li>
            );
          })}
        </ol>

        <div className="ask-user-actions" data-testid="ask-user-actions">
          <button
            type="button"
            className="ask-user-action ask-user-action--cancel"
            onClick={handleCancel}
            data-testid="ask-user-cancel"
          >
            <span className="ask-user-action-glyph" aria-hidden="true">
              拒
            </span>
            <span className="ask-user-action-text">
              <span className="ask-user-action-short">C</span>
              <span className="ask-user-action-full">取消（中断本 run）</span>
            </span>
          </button>
          <button
            type="button"
            className="ask-user-action ask-user-action--submit"
            onClick={handleSubmit}
            disabled={!allAnswered}
            data-testid="ask-user-submit"
            data-disabled={allAnswered ? 'false' : 'true'}
          >
            <span className="ask-user-action-glyph" aria-hidden="true">
              答
            </span>
            <span className="ask-user-action-text">
              <span className="ask-user-action-short">S</span>
              <span className="ask-user-action-full">提交答案</span>
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
