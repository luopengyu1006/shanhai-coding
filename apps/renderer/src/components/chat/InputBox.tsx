// ============================================================================
// chat/InputBox.tsx
// 阶段 A.4 抽取自 src/app/layout.tsx（原行 265-271,273-302）
// 仅迁移组件本体；事件 / 状态由调用方通过 props 注入，便于单元测试。
// ============================================================================

import type { FormEvent, ReactNode } from 'react';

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
  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const raw = new FormData(form).get('input');
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value) return;
    onSend(value);
    form.reset();
  }
  return (
    <form onSubmit={handleSubmit} className="input-box">
      <textarea name="input" placeholder={placeholder} rows={multiLine ? 3 : 1} />
      <div className="input-actions">
        <button type="submit" disabled={busy}>
          发送
        </button>
        <button type="button" onClick={onInterrupt} disabled={!busy}>
          中断
        </button>
      </div>
    </form>
  );
}
