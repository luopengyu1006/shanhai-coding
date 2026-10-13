// ============================================================================
// chat/ChatMessage.tsx
// 阶段 A.4 抽取自 src/app/layout.tsx（原行 7-13,15-22）
// 仅迁移组件本体；事件 / 状态由调用方通过 props 注入，便于单元测试。
// ============================================================================

import type { ReactNode } from 'react';

export interface ChatMessageProps {
  id: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  text: string;
  streaming?: boolean;
  timestamp: string;
}

export function ChatMessage({ role, text, streaming }: ChatMessageProps): ReactNode {
  return (
    <div className={`message message-${role}`} data-streaming={streaming ? 'true' : 'false'}>
      <span className="role">{role}</span>
      <span className="text">{text}</span>
    </div>
  );
}
