import type { ReactNode } from 'react';
import { RunBubble, UserMessageBubble } from '../components/chat/ChatMessage.tsx';

// 预览用：一段足够长的思考（> 200 字 → 生成过程收据入口）
const REASONING =
  '（用户问启动状态 → 先确认右栏 runtime 指标是否正常 → 检查 storage / kernel / desktop ' +
  '三个包的 ts/vitest 输出 → 对照 REQUIREMENTS 里的验收项确认没有回归 → 最后给出结论。' +
  '这段思考在气泡里只显示一行收据，点开后能看到「思考 → 工具 → 思考」的完整时序；' +
  '运行期间不把思维链铺满中栏，结束后也仍然保留入口，方便排障与复述。' +
  '如果任务失败，这段内容会自动展开，方便直接定位是哪一步的判断出了问题。）';

export function ChatMessagePreview(): ReactNode {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 720 }}>
      <UserMessageBubble
        id="m1"
        senderRole="system"
        text="山海烛龙 · shanhai-coding 已就绪"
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
        reasoning={REASONING}
        turns={[
          { index: 1, reasoning: REASONING, toolCallIds: ['tc1'] },
          {
            index: 2,
            reasoning: '配置里没有 stale 标记，再跑一次校验确认结论。',
            toolCallIds: ['tc2'],
          },
        ]}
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
          {
            toolCallId: 'tc2',
            name: 'read_file',
            argsSummary: 'package.json',
            status: 'succeeded',
            isError: false,
            durationMs: 90,
            startedAt: '2026-10-13T10:00:07.000Z',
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
        turns={[]}
        toolCalls={[]}
        startedAt="2026-10-13T10:00:11.000Z"
      />
      <RunBubble
        runId="r3"
        status="failed"
        streaming={false}
        text=""
        reasoning="先读配置，再跑校验；校验失败了。"
        turns={[{ index: 1, reasoning: '先读配置，再跑校验；校验失败了。', toolCallIds: ['tc2'] }]}
        toolCalls={[
          {
            toolCallId: 'tc2',
            name: 'run_command',
            argsSummary: 'pnpm verify',
            status: 'failed',
            isError: true,
            durationMs: 12_000,
            startedAt: '2026-10-13T10:00:20.000Z',
          },
        ]}
        startedAt="2026-10-13T10:00:20.000Z"
        finishedAt="2026-10-13T10:00:32.000Z"
        errorMessage="pnpm verify 失败：类型检查未通过"
      />
    </div>
  );
}
