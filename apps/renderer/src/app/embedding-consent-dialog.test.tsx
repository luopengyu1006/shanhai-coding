// SPEC §19 M3-02 v2 / ADR-0060 — PrivacyConsentDialog renderer 单测
//
//   覆盖（renderToStaticMarkup + data-* 断言）：
//     1) visible=false → 不渲染（向后兼容；旧 caller 不挂 dialog）
//     2) visible=true + 最小化 props → 渲染 dialog + 三按钮 + 默认 title/description
//     3) endpoint / purpose 透传 → data-endpoint / data-purpose
//     4) reason 非空 → 渲染 reason 段
//     5) busy=true → 所有按钮 disabled + data-busy="true"
//     6) onLearnMore 缺失 → 第三个按钮不渲染（不强制要求）
//     7) data-action / data-testid 暴露（e2e 选择器）
//     8) i18n 钩子（title / description 自定义）覆盖默认文本
//
//   测试技巧：renderToStaticMarkup 不挂 DOM；按钮 onClick 不会被触发，但能
//   断言 data-* 属性。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { type EmbeddingConsentRecord, PrivacyConsentDialog } from './embedding-consent-dialog.tsx';

const NOOP = (): void => undefined;

describe('PrivacyConsentDialog (M3-02 v2 / ADR-0060)', () => {
  it('1) visible=false → 不渲染', () => {
    const out = renderToStaticMarkup(
      <PrivacyConsentDialog visible={false} onAgree={NOOP} onDecline={NOOP} />,
    );
    expect(out).toBe('');
  });

  it('2) visible=true + 最小 props → 渲染 dialog + 三按钮 + 默认文本', () => {
    const onAgree = vi.fn();
    const onDecline = vi.fn();
    const out = renderToStaticMarkup(
      <PrivacyConsentDialog visible onAgree={onAgree} onDecline={onDecline} />,
    );
    expect(out).toContain('data-testid="privacy-consent-dialog"');
    expect(out).toContain('data-visible="true"');
    expect(out).toContain('data-busy="false"');
    expect(out).toContain('data-action="agree"');
    expect(out).toContain('data-action="decline"');
    // 默认文案（v1 中文；i18n 卡 M6-08 时外置）
    expect(out).toContain('允许使用 API Embedding?');
    expect(out).toContain('API Embedding 会把你输入的文本');
  });

  it('3) endpoint / purpose 透传 → data-endpoint / data-purpose + 端点 / 用途段', () => {
    const record: EmbeddingConsentRecord = {
      granted: true,
      grantedAt: '2026-10-13T00:00:00.000Z',
      endpoint: 'https://api.openai.com/v1/embeddings',
      purpose: 'semantic-search',
    };
    const out = renderToStaticMarkup(
      <PrivacyConsentDialog
        visible
        endpoint={record.endpoint}
        purpose={record.purpose}
        onAgree={NOOP}
        onDecline={NOOP}
      />,
    );
    expect(out).toContain('data-endpoint="https://api.openai.com/v1/embeddings"');
    expect(out).toContain('data-purpose="semantic-search"');
    expect(out).toContain('data-testid="privacy-consent-dialog-endpoint"');
    expect(out).toContain('https://api.openai.com/v1/embeddings');
    expect(out).toContain('data-testid="privacy-consent-dialog-purpose"');
    expect(out).toContain('semantic-search');
  });

  it('4) reason 非空 → 渲染 reason 段 + data-reason', () => {
    const out = renderToStaticMarkup(
      <PrivacyConsentDialog
        visible
        reason="API embedding requires user consent"
        onAgree={NOOP}
        onDecline={NOOP}
      />,
    );
    expect(out).toContain('data-testid="privacy-consent-dialog-reason"');
    expect(out).toContain('data-reason="API embedding requires user consent"');
    expect(out).toContain('API embedding requires user consent');
  });

  it('5) busy=true → 所有按钮 disabled + data-busy="true"', () => {
    const out = renderToStaticMarkup(
      <PrivacyConsentDialog visible busy onAgree={NOOP} onDecline={NOOP} onLearnMore={NOOP} />,
    );
    expect(out).toContain('data-busy="true"');
    // 三按钮均存在且 disabled
    expect(out).toContain('data-action="agree"');
    expect(out).toContain('data-action="decline"');
    expect(out).toContain('data-action="learn-more"');
    expect(out.match(/disabled=""/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
  });

  it('6) onLearnMore 缺失 → 第三个按钮不渲染', () => {
    const out = renderToStaticMarkup(
      <PrivacyConsentDialog visible onAgree={NOOP} onDecline={NOOP} />,
    );
    expect(out).not.toContain('data-action="learn-more"');
    expect(out).not.toContain('data-testid="privacy-consent-dialog-learn-more"');
  });

  it('7) a11y 属性：role=dialog + aria-modal + aria-labelledby/describedby', () => {
    const out = renderToStaticMarkup(
      <PrivacyConsentDialog visible onAgree={NOOP} onDecline={NOOP} />,
    );
    expect(out).toContain('role="dialog"');
    expect(out).toContain('aria-modal="true"');
    expect(out).toContain('aria-labelledby="privacy-consent-dialog-title"');
    expect(out).toContain('aria-describedby="privacy-consent-dialog-description"');
  });

  it('8) i18n 钩子：title / description 自定义覆盖默认', () => {
    const out = renderToStaticMarkup(
      <PrivacyConsentDialog
        visible
        title="Allow API Embedding?"
        description="API embedding will send your text to a third-party model."
        onAgree={NOOP}
        onDecline={NOOP}
      />,
    );
    expect(out).toContain('Allow API Embedding?');
    expect(out).toContain('API embedding will send your text to a third-party model.');
    // 默认中文标题不再出现
    expect(out).not.toContain('允许使用 API Embedding?');
  });
});
