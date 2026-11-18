// browser-preview-overlay preview（2026-11-17 点帧放大）：
//   放大浮层 SSR fallback 直挂态 —— role="dialog" 大图卡 / 头部尺寸「实时」角标 /
//   「让 Agent 看这一屏」/ 背景点击层。与 panel preview 共用同一帧保证视觉一致。
import type { ReactNode } from 'react';
import { BrowserPreviewOverlay } from '../components/browser/BrowserPreviewPanel.tsx';
import { MOCK_FRAME } from './browser-preview-panel.tsx';

export function BrowserPreviewOverlayPreview(): ReactNode {
  return (
    <BrowserPreviewOverlay
      frame={MOCK_FRAME}
      running
      onAskAgent={() => undefined}
      onClose={() => undefined}
    />
  );
}
