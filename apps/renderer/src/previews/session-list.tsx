import type { ReactNode } from 'react';
import { SessionList } from '../components/session/SessionList.tsx';

const SESSIONS = [
  { id: 's1', title: '初始化 shanhai-coding 仓库', updatedAt: '2026-10-13T10:00:00.000Z' },
  { id: 's2', title: '实现语义索引器持久化', updatedAt: '2026-10-12T22:30:00.000Z' },
  { id: 's3', title: '权限规则管理 UI 端到端', updatedAt: '2026-10-11T22:50:00.000Z' },
];

export function SessionListPreview(): ReactNode {
  return (
    <div style={{ width: 320, border: '1px solid var(--zh-ink-dim)', borderRadius: 8 }}>
      <SessionList
        sessions={SESSIONS}
        activeSessionId="s2"
        onSelect={() => undefined}
        onCreate={() => undefined}
        // docs/PLAN-multi-session-parallel P5：preview 让视觉截图含运行中徽标；
        //   s1 正在生成 → 截图中能直接看到朱砂红圆点 + 呼吸光环。
        runningIds={['s1']}
      />
    </div>
  );
}
