// browser-preview-panel preview（Wave 3c / 2026-11-17 点帧放大）：
//   右栏「浏览器预览」面板态 —— 有帧（帧外包「放大」按钮）/ 设备预设（桌面高亮）/
//   下载事件两态。controller 为 fake（与 BrowserPreviewPanel.test.tsx 同构）；
//   投屏帧用 data-URL SVG 模拟浏览器页面，无外部资源，快照跨环境稳定。
import type { ReactNode } from 'react';
import { BrowserPreviewView } from '../components/browser/BrowserPreviewPanel.tsx';
import type { BrowserPreviewController } from '../hooks/useBrowserPreview.ts';

const MOCK_BROWSER_PAGE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="800" viewBox="0 0 1280 800"><rect width="1280" height="800" fill="#f5f2ea"/><rect width="1280" height="56" fill="#2f2f38"/><circle cx="24" cy="28" r="7" fill="#e5796b"/><circle cx="46" cy="28" r="7" fill="#e3b34c"/><circle cx="68" cy="28" r="7" fill="#5ba383"/><rect x="110" y="14" width="360" height="28" rx="14" fill="#494956"/><rect x="126" y="23" width="200" height="10" rx="5" fill="#8d8d99"/><rect x="24" y="88" width="330" height="660" rx="10" fill="#ffffff" stroke="#e2ddcf"/><rect x="252" y="88" width="1004" height="320" rx="10" fill="#ffffff" stroke="#e2ddcf"/><rect x="252" y="428" width="492" height="320" rx="10" fill="#ffffff" stroke="#e2ddcf"/><rect x="764" y="428" width="492" height="320" rx="10" fill="#ffffff" stroke="#e2ddcf"/><rect x="284" y="130" width="240" height="18" rx="9" fill="#3c3c46"/><rect x="284" y="166" width="160" height="10" rx="5" fill="#b8b2a2"/><rect x="284" y="200" width="640" height="120" rx="8" fill="#eef2f6"/><rect x="44" y="130" width="120" height="14" rx="7" fill="#7a6f5c"/><rect x="44" y="170" width="290" height="8" rx="4" fill="#cfc9ba"/><rect x="44" y="192" width="240" height="8" rx="4" fill="#cfc9ba"/></svg>`;

/** 模拟一帧浏览器页面截图（1280×800 桌面视口）—— 供 panel / overlay 两个 preview 共用 */
export const MOCK_FRAME: NonNullable<BrowserPreviewController['frame']> = {
  src: `data:image/svg+xml;utf8,${encodeURIComponent(MOCK_BROWSER_PAGE_SVG)}`,
  width: 1280,
  height: 800,
  at: 1,
};

const controller: BrowserPreviewController = {
  supported: true,
  running: true,
  busy: false,
  error: null,
  frame: MOCK_FRAME,
  lastAck: null,
  activeDevice: 'desktop',
  downloads: [
    {
      kind: 'download',
      sessionId: 's-preview-session',
      state: 'completed',
      guid: 'g1',
      filename: '报表.xlsx',
      totalBytes: 1_048_576,
      seq: 1,
    },
    { kind: 'download', sessionId: 's-preview-session', state: 'interrupted', seq: 2 },
  ],
  onStart: () => undefined,
  onStop: () => undefined,
  onClearError: () => undefined,
};

export function BrowserPreviewPanelPreview(): ReactNode {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 300 }}>
      <BrowserPreviewView preview={controller} onAskAgent={() => undefined} />
    </div>
  );
}
