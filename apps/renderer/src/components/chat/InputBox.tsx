// ============================================================================
// chat/InputBox.tsx
// 阶段 A.4 抽取自 src/app/layout.tsx（原行 265-271,273-302）
// 仅迁移组件本体；事件 / 状态由调用方通过 props 注入，便于单元测试。
// ============================================================================

import { type ChangeEvent, type FormEvent, type ReactNode, useId, useState } from 'react';

const MAX_LEN_SOFT = 8000;

export interface InputBoxProps {
  placeholder: string;
  onSend(text: string): void;
  onInterrupt(): void;
  busy: boolean;
  multiLine?: boolean;
}

export function InputBox({
  placeholder,
  onSend,
  onInterrupt,
  busy,
  multiLine,
}: InputBoxProps): ReactNode {
  const inputId = useId();
  const [value, setValue] = useState('');
  const len = value.length;
  const ratio = Math.min(1, len / MAX_LEN_SOFT);
  // 80% 进 vs >95% 进
  const ratioBucket = ratio >= 0.95 ? 'critical' : ratio >= 0.8 ? 'warn' : 'ok';
  function handleChange(e: ChangeEvent<HTMLTextAreaElement>) {
    setValue(e.currentTarget.value);
  }
  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const trimmed = value.trim();
    if (!trimmed) return;
    onSend(trimmed);
    setValue('');
  }
  function handleKey(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    // Esc：中断（仅当 busy）
    if (e.key === 'Escape' && busy) {
      e.preventDefault();
      onInterrupt();
      return;
    }
    if (!multiLine) return;
    // Enter 直接发送；Shift+Enter 换行
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const trimmed = value.trim();
      if (!trimmed || busy) return;
      onSend(trimmed);
      setValue('');
    }
  }
  return (
    <form onSubmit={handleSubmit} className="input-box" data-busy={busy ? 'true' : 'false'}>
      <div className="input-box-frame">
        <span className="input-box-corner input-box-corner-tl" aria-hidden="true" />
        <span className="input-box-corner input-box-corner-br" aria-hidden="true" />
        <textarea
          id={inputId}
          name="input"
          placeholder={placeholder}
          rows={multiLine ? 3 : 1}
          value={value}
          onChange={handleChange}
          onKeyDown={handleKey}
          maxLength={MAX_LEN_SOFT * 2}
          spellCheck={false}
          autoComplete="off"
        />
      </div>
      <div className="input-actions">
        <div className="input-hint">
          <kbd>{multiLine ? 'Enter' : 'Enter'}</kbd>
          <span className="input-hint-sep">·</span>
          <span>{multiLine ? 'Shift+Enter 换行' : 'Shift+Enter 换行'}</span>
          <span className="input-hint-sep">·</span>
          <span>Esc 中断</span>
        </div>
        <div className="input-buttons">
          <span className="input-counter" data-state={ratioBucket} aria-live="polite">
            {len}
          </span>
          {busy ? (
            <button type="button" className="zh-stop" onClick={onInterrupt}>
              <span className="zh-stop-mark">止</span>
              <span className="zh-stop-label">中断</span>
            </button>
          ) : (
            <button
              type="submit"
              className="zh-seal-button"
              disabled={value.trim().length === 0}
              aria-label="发送"
            >
              <span className="zh-seal-button-mark">御</span>
              <span className="zh-seal-button-label">发送</span>
            </button>
          )}
        </div>
      </div>
    </form>
  );
}
