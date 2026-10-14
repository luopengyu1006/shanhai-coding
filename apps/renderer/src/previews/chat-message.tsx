import type { ReactNode } from 'react';
import {
  RunBubble,
  UserMessageBubble,
} from '../components/chat/ChatMessage.tsx';

export function ChatMessagePreview(): ReactNode {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 720 }}>
      <UserMessageBubble
        id="m1"
        senderRole="system"
        text="山海编码 · shanhai-coding 已就绪"
        timestamp="2026-10-13T10:00:00.000Z"
      />
      <UserMessageBubble
        id="m2"
        senderRole="user"
        text="帮我看下启动状态"
        timestamp="2026-10-13T10:00:05.000Z"
      />
      <RunBubble
        runId="r1"
        status="completed"
        streaming={false}
        text="后端 14 包 pnpm verify 全绿；桌面壳可起。"
        reasoning="（思考过程：用户问启动状态 → 检查 storage / kernel / desktop 三个包的 ts/vitest 输出）"
        toolCalls={[
          {
            toolCallId: 'tc1',
            name: 'run_command',
            argsSummary: 'pnpm verify',
            status: 'succeeded',
            isError: false,
            durationMs: 42_000,
            startedAt: '2026-10-13T10:00:06.000Z',
          },
        ]}
        startedAt="2026-10-13T10:00:06.000Z"
        finishedAt="2026-10-13T10:00:08.000Z"
      />
      <RunBubble
        runId="r2"
        status="running"
        streaming
        text="正在加载..."
        reasoning=""
        toolCalls={[]}
        startedAt="2026-10-13T10:00:11.000Z"
      />
    </div>
  );
}
