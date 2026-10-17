import type { ReactNode } from 'react';
import { YoloPanel, type YoloRiskItem } from '../components/yolo/YoloPanel.tsx';

const RISKS: readonly YoloRiskItem[] = [
  { key: 'rm-rf', label: '执行 rm -rf / 路径外删除', checked: true },
  { key: 'network', label: '向非白名单外网发起请求', checked: true },
  { key: 'env-write', label: '写入 ~/.bashrc / 环境变量', checked: false },
];

// 视觉预览用固定时间戳，避免视觉快照被 Date.now() 漂移拉崩（TTL 5:00 vs 4:59）
const FIXED_NOW_MS = 1_734_470_400_000; // 2024-12-18T00:00:00Z（任意固定时刻）

export function YoloPanelPreview(): ReactNode {
  return (
    <div style={{ maxWidth: 720 }}>
      <YoloPanel
        visible
        workspaceRoot="/Users/me/projects/shanhai"
        expiresAt={new Date(FIXED_NOW_MS + 5 * 60 * 1000).toISOString()}
        currentTimeMs={FIXED_NOW_MS}
        understoodRisks={RISKS}
        onToggleRisk={() => undefined}
        onDisable={() => undefined}
        onConfirm={() => undefined}
      />
    </div>
  );
}
