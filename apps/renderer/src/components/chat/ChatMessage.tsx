// ============================================================================
// chat/ChatMessage.tsx
// 阶段 A.4 抽取自 src/app/layout.tsx（原行 7-13,15-22）
// 仅迁移组件本体；事件 / 状态由调用方通过 props 注入，便于单元测试。
// ============================================================================

import type { ReactNode } from 'react';

export interface ChatMessageProps {
  id: string;
  /** 消息发送方（注意：与 ARIA role 不同；这是应用层语义标识） */
  senderRole: 'system' | 'user' | 'assistant' | 'tool';
  text: string;
  streaming?: boolean;
  timestamp: string;
}

export function ChatMessage({ senderRole, text, streaming }: ChatMessageProps): ReactNode {
  return (
    <div className={`message message-${senderRole}`} data-streaming={streaming ? 'true' : 'false'}>
      <span className="sender-role">{senderRole}</span>
      <span className="text">{text}</span>
    </div>
  );
}
