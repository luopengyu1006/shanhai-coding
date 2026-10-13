import type { ReactNode } from 'react';
import { ChatMessage } from '../components/chat/ChatMessage.tsx';

export function ChatMessagePreview(): ReactNode {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 720 }}>
      <ChatMessage id="m1" role="system" text="山海编码 · shanhai-coding 已就绪" timestamp="2026-10-13T10:00:00.000Z" />
      <ChatMessage id="m2" role="user" text="帮我看下启动状态" timestamp="2026-10-13T10:00:05.000Z" />
      <ChatMessage id="m3" role="assistant" text="后端 14 包 pnpm verify 全绿；桌面壳可起。" timestamp="2026-10-13T10:00:08.000Z" />
      <ChatMessage id="m4" role="tool" text="pnpm verify → vitest 2111 ✓" timestamp="2026-10-13T10:00:10.000Z" />
      <ChatMessage id="m5" role="assistant" text="正在加载..." timestamp="2026-10-13T10:00:11.000Z" streaming />
    </div>
  );
}
