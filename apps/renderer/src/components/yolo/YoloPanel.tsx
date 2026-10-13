// ============================================================================
// yolo/YoloPanel.tsx
// 阶段 A.4 抽取自 src/app/layout.tsx（原行 409-413,420-429,431-450,462-561）
// 仅迁移组件本体；事件 / 状态由调用方通过 props 注入，便于单元测试。
// ============================================================================

import type { ReactNode } from 'react';

export const NON_WAIVABLE_PRESETS = [
  {
    key: 'tier_destructive',
    label: 'destructive 等级工具（如 rm -rf / mkfs / shutdown / git push --force 等）',
  },
  {
    key: 'outside_workspace',
    label: '工作区外的写入（任何 path 不在 workspaceRoot 之下）',
  },
] as const;

export interface YoloRiskItem {
  /** 风险项稳定标识（父组件用 key 控制勾选状态） */
  key: string;
  /** 风险项标题 */
  label: string;
  /** 详情描述（可选） */
  detail?: string;
  /** 用户是否已勾选确认（仅展示用，state 由 parent 管理） */
  checked: boolean;
}

export interface YoloPanelProps {
  /** YOLO 是否激活（false 时整面板不渲染） */
  visible: boolean;
  /** 当前生效的工作区根（与 Guard.yolo.workspaceRoot 一致） */
  workspaceRoot: string;
  /** YOLO 到期时间（ISO 字符串；null = 永不过期） */
  expiresAt: string | null;
  /** 当前时间（毫秒）。由父组件提供，便于测试确定性 */
  currentTimeMs: number;
  /** 用户勾选过的风险清单 */
  understoodRisks: readonly YoloRiskItem[];
  /** 不可豁免项（来自 §11.2 规则）；为空时使用 NON_WAIVABLE_PRESETS */
  nonWaivableItems?: readonly { key: string; label: string }[];
  /** 用户切换某项勾选状态（key 即 understoodRisks[].key） */
  onToggleRisk?: (key: string, next: boolean) => void;
  /** 用户点「关闭 YOLO」 */
  onDisable?: () => void;
  /** 用户点「确认开启」/「续期」（parent 用于校验全部勾选 + 路径匹配） */
  onConfirm?: () => void;
}

function formatTtl(remainingMs: number): string {
  if (remainingMs <= 0) return '00:00:00';
  const totalSeconds = Math.floor(remainingMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number): string => (n < 10 ? `0${n}` : `${n}`);
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

export function YoloPanel({
  visible,
  workspaceRoot,
  expiresAt,
  currentTimeMs,
  understoodRisks,
  nonWaivableItems,
  onToggleRisk,
  onDisable,
  onConfirm,
}: YoloPanelProps): ReactNode | null {
  if (!visible) return null;
  const remainingMs = expiresAt != null ? Date.parse(expiresAt) - currentTimeMs : null;
  const expired = remainingMs != null && remainingMs <= 0;
  const items = nonWaivableItems ?? NON_WAIVABLE_PRESETS;
  const allChecked = understoodRisks.length > 0 && understoodRisks.every((r) => r.checked);

  return (
    <section
      aria-label="YOLO 模式"
      className="yolo-panel"
      data-expired={expired ? 'true' : 'false'}
      data-active="true"
    >
      <header className="yolo-panel-header">
        <span className="yolo-warning-icon" aria-hidden="true">
          ⚠️
        </span>
        <h3 className="yolo-title">YOLO 全自主模式已开启</h3>
        <span className="yolo-ttl" data-testid="yolo-ttl" aria-live="polite">
          {remainingMs != null ? `TTL 剩余 ${formatTtl(remainingMs)}` : 'TTL 永不过期'}
        </span>
        <button type="button" className="yolo-disable" onClick={onDisable} disabled={!onDisable}>
          关闭 YOLO
        </button>
      </header>

      <div className="yolo-workspace">
        <span className="yolo-label">工作区：</span>
        <code className="yolo-workspace-path" data-testid="yolo-workspace">
          {workspaceRoot}
        </code>
      </div>

      <div className="yolo-risks">
        <h4 className="yolo-section-title">风险清单（必须全部勾选才能开启/续期）</h4>
        <ul className="yolo-risk-list">
          {understoodRisks.map((risk) => (
            <li
              key={risk.key}
              className="yolo-risk-item"
              data-checked={risk.checked ? 'true' : 'false'}
            >
              <label>
                <input
                  type="checkbox"
                  checked={risk.checked}
                  disabled={!onToggleRisk}
                  onChange={(e) => onToggleRisk?.(risk.key, e.currentTarget.checked)}
                />
                <span className="yolo-risk-label">{risk.label}</span>
                {risk.detail ? <span className="yolo-risk-detail">{risk.detail}</span> : null}
              </label>
            </li>
          ))}
        </ul>
        {understoodRisks.length === 0 ? <p className="yolo-empty">尚未配置风险清单</p> : null}
      </div>

      <div className="yolo-nonwaivable">
        <h4 className="yolo-section-title">不可豁免项（即便 YOLO 开启，这些操作仍需每次确认）</h4>
        <ul className="yolo-nonwaivable-list" data-testid="yolo-nonwaivable">
          {items.map((item) => (
            <li key={item.key} className="yolo-nonwaivable-item">
              <span className="yolo-nonwaivable-marker" aria-hidden="true">
                🔒
              </span>
              <span className="yolo-nonwaivable-label">{item.label}</span>
            </li>
          ))}
        </ul>
      </div>

      <footer className="yolo-panel-footer">
        <button
          type="button"
          className="yolo-confirm"
          onClick={onConfirm}
          disabled={!onConfirm || !allChecked || expired}
          data-testid="yolo-confirm"
        >
          确认开启 / 续期
        </button>
        {expired ? (
          <span className="yolo-expired-warning">YOLO 已到期，所有写操作恢复为「每次确认」</span>
        ) : null}
      </footer>
    </section>
  );
}
