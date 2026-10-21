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

import type { ReactNode } from 'react';
import { useMemo, useState } from 'react';
import type { RunId, SessionId, UserQuestion } from '@shanhai/contracts';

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
  // 单选：单值；多选：Set<optionLabel>。
  // 用 questionIndex 作 React key，组件 unmount/remount 时初始化。
  const [selected, setSelected] = useState<Record<string, string | string[]>>({});

  const allAnswered = useMemo(() => {
    return questions.every((q, i) => {
      const v = selected[String(i)];
      if (q.multiSelect) return Array.isArray(v) && v.length > 0;
      return typeof v === 'string' && v.length > 0;
    });
  }, [questions, selected]);

  if (!visible) return null;

  // §human-input 诊断：开发模式弹卡时打 console.log，定位「弹窗没出来」断点。
  //   正常路径下用户不应看到这条日志；出现 = props 没传对。
  if (typeof console !== 'undefined') {
    // eslint-disable-next-line no-console
    console.log('[AskUserDialog] render', {
      visible,
      requestId,
      runId,
      sessionId,
      questionCount: questions.length,
    });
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
  function handleSubmit() {
    const answers: Record<string, string> = {};
    for (let i = 0; i < questions.length; i += 1) {
      const v = selected[String(i)];
      answers[String(i)] = Array.isArray(v) ? v.join(', ') : (v ?? '');
    }
    onSubmit({ sessionId, requestId, answers });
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
    >
      <div className="ask-user-card">
        <header className="ask-user-card-head">
          <span className="ask-user-seal" aria-hidden="true">
            问
          </span>
          <div className="ask-user-head-text">
            <h2 className="ask-user-card-title">需示下 · 模型请你定夺</h2>
            <p className="ask-user-card-sub">回答下列问题后，模型将继续执行任务。</p>
          </div>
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
                      <span className="ask-user-question-hint" aria-label="多选">
                        多选
                      </span>
                    ) : (
                      <span className="ask-user-question-hint" aria-label="单选">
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
