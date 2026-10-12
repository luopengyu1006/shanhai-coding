// SPEC §19 M3-01 / ADR-0056 — Channel 状态条（renderer）
//
//   用途：让用户在主窗口顶部/底部看到 embedding / vector / semantic 通道实际启用状态，
//   对应 §5.6.4 三向校验失败 / §18.3 原生模块缺失 / §6 「降级原则」等场景。
//
//   设计要点（§0.1 硬规则 9 — 纯展示 / 状态从 caller 注入）：
//     1) ChannelStatusBar + ChannelStatusPill 全部纯函数式 React 组件
//     2) 状态从 props 注入（caller = preload bridge invoke('shanhai.capabilities.status')）
//     3) §0.4 显式失败：degraded=true 时高亮 + reason 文本；不抛
//     4) visible = props.status !== undefined；向后兼容旧 caller（不传就不渲染）
//     5) embeddingKind / vectorKind 用 i18n-safe 中文标签（v1）；i18n 卡 M6-08 时统一外置

import type { ReactNode } from 'react';

// ───── 类型（与 contracts ChannelStatus 一致；renderer 端不 brand）──────────────────

export type ChannelEmbeddingKind = 'mock' | 'local-onnx' | 'api';
export type ChannelVectorKind = 'sqlite-vec' | 'cosine-js';

export interface ChannelStatus {
  embeddingKind: ChannelEmbeddingKind;
  vectorKind: ChannelVectorKind;
  semanticEnabled: boolean;
  degraded: boolean;
  reason: string | null;
}

export interface ChannelStatusBarProps {
  /** 状态对象；undefined = caller 没接 capabilities.status IPC，不渲染 */
  status?: ChannelStatus | null;
  /** 紧凑模式（v1 默认）：一条 pill；expanded 留 v2 */
  variant?: 'compact';
  /** 测试钩子；强制覆盖「最后更新时间」标签 */
  asOfIsoTimestamp?: string | null;
}

// ───── Pill —— 单个通道标签 ─────────────────────────────────────────────

const EMBEDDING_LABEL: Readonly<Record<ChannelEmbeddingKind, string>> = {
  mock: 'mock',
  'local-onnx': 'ONNX',
  api: 'API',
};

const VECTOR_LABEL: Readonly<Record<ChannelVectorKind, string>> = {
  'sqlite-vec': 'sqlite-vec',
  'cosine-js': 'cosine-js',
};

export interface ChannelStatusPillProps {
  channel: 'embedding' | 'vector' | 'semantic';
  label: string;
  healthy: boolean;
  degradedHint?: string | null;
}

export function ChannelStatusPill({
  channel,
  label,
  healthy,
  degradedHint,
}: ChannelStatusPillProps): ReactNode {
  // §0.1 hard rule 5 + 9：label / hint 同时作为 data-* 属性暴露（便于 jsdom 测试断言 + i18n）
  const hintAttr = degradedHint && degradedHint.length > 0 ? degradedHint : null;
  const hintText = hintAttr && hintAttr.length > 32 ? `${hintAttr.slice(0, 32)}…` : hintAttr;
  return (
    <span
      className={`channel-status-pill channel-status-pill-${channel}${healthy ? ' healthy' : ' degraded'}`}
      data-channel={channel}
      data-healthy={healthy ? 'true' : 'false'}
      data-label={label}
      data-hint={hintAttr ?? ''}
      data-testid={`channel-status-pill-${channel}`}
    >
      <span className="channel-status-pill-channel">{channel}</span>
      <span className="channel-status-pill-label">{label}</span>
      {hintText ? (
        <span className="channel-status-pill-hint" title={hintAttr ?? ''}>
          {hintText}
        </span>
      ) : null}
    </span>
  );
}

// ───── ChannelStatusBar —— 容器 ───────────────────────────────────────

export function ChannelStatusBar({
  status,
  variant: _variant = 'compact',
  asOfIsoTimestamp: _asOfIsoTimestamp = null,
}: ChannelStatusBarProps): ReactNode {
  // §0.1 硬规则 9：caller 没接 IPC → 不渲染（向后兼容旧 store）
  if (!status) return null;
  const embeddingHealthy = status.embeddingKind !== 'mock';
  const vectorHealthy = status.vectorKind === 'sqlite-vec';
  const semanticHealthy = status.semanticEnabled;
  const reason = status.reason && status.reason.length > 0 ? status.reason : null;
  return (
    <div
      className={`channel-status-bar${status.degraded ? ' degraded' : ''}`}
      data-degraded={status.degraded ? 'true' : 'false'}
      data-testid="channel-status-bar"
      role="status"
      aria-live="polite"
    >
      <ChannelStatusPill
        channel="embedding"
        label={EMBEDDING_LABEL[status.embeddingKind]}
        healthy={embeddingHealthy}
        degradedHint={embeddingHealthy ? null : reason}
      />
      <ChannelStatusPill
        channel="vector"
        label={VECTOR_LABEL[status.vectorKind]}
        healthy={vectorHealthy}
        degradedHint={vectorHealthy ? null : reason}
      />
      <ChannelStatusPill
        channel="semantic"
        label={semanticHealthy ? 'on' : 'off'}
        healthy={semanticHealthy}
        degradedHint={semanticHealthy ? null : reason}
      />
    </div>
  );
}
