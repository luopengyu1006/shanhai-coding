// SPEC §19 M3-02 v2 / ADR-0060 — PrivacyConsentDialog（API embedding 隐私确认弹窗）
//
//   §15.5 第 5 条「API embedding 首次启用有隐私确认弹窗」对应：用户首次切换到
//   embeddingKind=api 时，状态栏会触发降级 + reason="API embedding requires
//   user consent"；PrivacyConsentDialog 在 caller (App) 检测到该降级且
//   consent.granted=false 时挂起，提供「同意 / 拒绝 / 了解更多」三个动作。
//
//   设计要点（§0.1 硬规则 9 — 纯展示 / 副作用全部走 caller 回调）：
//     1) 纯函数式 React 组件；状态（pending / focus）保留在外层（caller）
//     2) §0.4 显式失败：reason 字符串透传，不抛
//     3) data-* 属性暴露（visible / endpoint / purpose / busy），便于 jsdom 测试
//        与 i18n
//     4) 三按钮：onAgree / onDecline / onLearnMore
//        - agree → caller 调 IPC shanhai.embedding.consent.grant
//        - decline → caller 关 dialog 但不调 revoke）；下次启动仍弹
//        - learnMore → caller 打开外部文档（§0.1 留口子，未实现）
//
//   与 contracts/types/ipc.ts 的 ConsentRecord 字段一一对应（renderer 端 duplicate
//   类型，避免 §3.2 跨层依赖 storage）。

import type { ReactNode } from 'react';

export interface EmbeddingConsentRecord {
  granted: boolean;
  grantedAt: string;
  endpoint: string | null;
  purpose: string | null;
}

export interface PrivacyConsentDialogProps {
  /** 是否显示弹窗（caller 控制；false 时不渲染） */
  visible: boolean;
  /** Channel 状态中的降级原因（如 "API embedding requires user consent"） */
  reason?: string | null;
  /** 当前 API endpoint（caller 从 runtime / profile 注入；可空 = 通用） */
  endpoint?: string | null;
  /** purpose（semantic-search / query / passage / 等；可空 = 通用） */
  purpose?: string | null;
  /** caller 是否正在提交（同意按钮 loading 态） */
  busy?: boolean;
  /** 「同意」按钮回调（caller 应调 IPC grant） */
  onAgree?(): void;
  /** 「拒绝 / 暂不开启」按钮回调（caller 关 dialog，不调 revoke） */
  onDecline?(): void;
  /** 「了解更多」按钮回调（v1 仅占位；未来打开外部文档） */
  onLearnMore?(): void;
  /** 强制覆盖渲染标题文本（i18n 钩子） */
  title?: string | null;
  /** 强制覆盖正文描述文本（i18n 钩子） */
  description?: string | null;
}

const DEFAULT_TITLE = '允许使用 API Embedding?';
const DEFAULT_DESCRIPTION =
  'API Embedding 会把你输入的文本和检索语料发送到你所选模型的第三方服务（OpenAI / Cohere 等）。' +
  '同意后系统才会把请求出站；不同意将自动降级为本地 ONNX Embedding。';

/**
 * §19 M3-02 v2 / ADR-0060 — PrivacyConsentDialog
 *
 *   渲染规则（§0.1 硬规则 9）：
 *     - visible=false → 返 null（不挂 DOM）
 *     - data-testid="privacy-consent-dialog" 便于测试 + a11y
 *     - 三按钮均有 data-action 属性（agree / decline / learn-more）便于 e2e 选择器
 *
 *   注意：弹窗**不**自己调 IPC；caller 拿到 onAgree 后再调
 *   `shanhai.embedding.consent.grant`，避免 §3.2 跨层（renderer 不依赖 storage）。
 */
export function PrivacyConsentDialog(props: PrivacyConsentDialogProps): ReactNode {
  const nodes = renderConsentDialogNodes(props);
  return nodes;
}

function renderConsentDialogNodes({
  visible,
  reason,
  endpoint,
  purpose,
  busy,
  onAgree,
  onDecline,
  onLearnMore,
  title,
  description,
}: PrivacyConsentDialogProps): ReactNode {
  if (!visible) return null;
  const reasonText = reason && reason.length > 0 ? reason : null;
  const resolvedTitle = title && title.length > 0 ? title : DEFAULT_TITLE;
  const resolvedDescription =
    description && description.length > 0 ? description : DEFAULT_DESCRIPTION;
  return (
    <div
      className="privacy-consent-dialog"
      data-testid="privacy-consent-dialog"
      data-visible="true"
      data-busy={busy ? 'true' : 'false'}
      data-endpoint={endpoint ?? ''}
      data-purpose={purpose ?? ''}
      data-reason={reasonText ?? ''}
      role="dialog"
      aria-modal="true"
      aria-labelledby="privacy-consent-dialog-title"
      aria-describedby="privacy-consent-dialog-description"
    >
      <h2 id="privacy-consent-dialog-title" className="privacy-consent-dialog-title">
        {resolvedTitle}
      </h2>
      <p id="privacy-consent-dialog-description" className="privacy-consent-dialog-description">
        {resolvedDescription}
      </p>
      {renderEndpoint(endpoint)}
      {renderPurpose(purpose)}
      {renderReason(reasonText)}
      {renderActions({
        busy: busy === true,
        ...(onAgree ? { onAgree } : {}),
        ...(onDecline ? { onDecline } : {}),
        ...(onLearnMore ? { onLearnMore } : {}),
      })}
    </div>
  );
}

function renderEndpoint(endpoint: string | null | undefined): ReactNode {
  if (endpoint === undefined || endpoint === null || endpoint.length === 0) return null;
  return (
    <p className="privacy-consent-dialog-endpoint" data-testid="privacy-consent-dialog-endpoint">
      端点：<code>{endpoint}</code>
    </p>
  );
}

function renderPurpose(purpose: string | null | undefined): ReactNode {
  if (purpose === undefined || purpose === null || purpose.length === 0) return null;
  return (
    <p className="privacy-consent-dialog-purpose" data-testid="privacy-consent-dialog-purpose">
      用途：<code>{purpose}</code>
    </p>
  );
}

function renderReason(reasonText: string | null): ReactNode {
  if (reasonText === null) return null;
  return (
    <p className="privacy-consent-dialog-reason" data-testid="privacy-consent-dialog-reason">
      {reasonText}
    </p>
  );
}

function renderActions(opts: {
  busy: boolean;
  onAgree?: () => void;
  onDecline?: () => void;
  onLearnMore?: () => void;
}): ReactNode {
  return (
    <div className="privacy-consent-dialog-actions">
      <button
        type="button"
        className="zh-primary"
        data-action="agree"
        data-testid="privacy-consent-dialog-agree"
        disabled={opts.busy}
        onClick={opts.onAgree}
      >
        <span className="zh-seal-button-mark" aria-hidden="true">
          允
        </span>
        <span className="zh-seal-button-label">同意</span>
      </button>
      <button
        type="button"
        className="zh-ghost"
        data-action="decline"
        data-testid="privacy-consent-dialog-decline"
        disabled={opts.busy}
        onClick={opts.onDecline}
      >
        暂不开启
      </button>
      {opts.onLearnMore ? (
        <button
          type="button"
          className="zh-ghost"
          data-action="learn-more"
          data-testid="privacy-consent-dialog-learn-more"
          disabled={opts.busy}
          onClick={opts.onLearnMore}
        >
          了解更多
        </button>
      ) : null}
    </div>
  );
}
