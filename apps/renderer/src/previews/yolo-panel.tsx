import type { ReactNode } from 'react';
import { YoloPanel, type YoloRiskItem } from '../components/yolo/YoloPanel.tsx';

const RISKS: readonly YoloRiskItem[] = [
  { key: 'rm-rf', label: '执行 rm -rf / 路径外删除', checked: true },
  { key: 'network', label: '向非白名单外网发起请求', checked: true },
  { key: 'env-write', label: '写入 ~/.bashrc / 环境变量', checked: false },
];

export function YoloPanelPreview(): ReactNode {
  return (
    <div style={{ maxWidth: 720 }}>
      <YoloPanel
        visible
        workspaceRoot="/Users/me/projects/shanhai"
        expiresAt={new Date(Date.now() + 5 * 60 * 1000).toISOString()}
        currentTimeMs={Date.now()}
        understoodRisks={RISKS}
        onToggleRisk={() => undefined}
        onDisable={() => undefined}
        onConfirm={() => undefined}
      />
    </div>
  );
}
