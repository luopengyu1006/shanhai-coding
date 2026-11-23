// BrowserPreviewPanel 测试 —— Wave 3c / ADR-0092
//
//   面板拆为 Panel（接 hook）+ View（纯视图）两层：node 测试环境无 window，
//   用 fake controller 直接渲染 View（与 CheckpointPanel 的 props-only 惯例一致）。
//   覆盖：不支持降级 / 空态 / 帧镜像 + 「让 Agent 看这一屏」/ 错误条 / 下载事件 /
//   点帧放大按钮（闭合态不渲染浮层）/ BrowserPreviewOverlay 直挂（SSR fallback）。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { BrowserPreviewController } from '../../hooks/useBrowserPreview.ts';
import { BrowserPreviewOverlay, BrowserPreviewView } from './BrowserPreviewPanel.tsx';

function controller(overrides: Partial<BrowserPreviewController> = {}): BrowserPreviewController {
  return {
    supported: true,
    running: false,
    busy: false,
    error: null,
    frame: null,
    lastAck: null,
    activeDevice: null,
    downloads: [],
    onStart: () => undefined,
    onStop: () => undefined,
    onClearError: () => undefined,
    ...overrides,
  };
}

const onAskAgent = () => undefined;

describe('BrowserPreviewView (Wave 3c / ADR-0092)', () => {
  it('不支持（旧 preload）→ 显示降级提示，不渲染开关与设备预设', () => {
    const html = renderToStaticMarkup(
      <BrowserPreviewView preview={controller({ supported: false })} onAskAgent={onAskAgent} />,
    );
    expect(html).toContain('投屏通道不可用');
    expect(html).not.toContain('browser-preview-toggle');
    expect(html).not.toContain('browser-preview-devices');
  });

  it('支持但未开启 → 只留一行简短提示 + 启停开关（设备预设与详细说明全部隐藏）', () => {
    const html = renderToStaticMarkup(
      <BrowserPreviewView preview={controller()} onAskAgent={onAskAgent} />,
    );
    expect(html).toContain('预览未开启');
    expect(html).toContain('data-testid="browser-preview-toggle"');
    expect(html).toContain('启');
    // §mirror-collapse：未启用 → 详细区不渲染（设备预设 / 说明 / 下载列表）
    expect(html).not.toContain('桌面');
    expect(html).not.toContain('平板');
    expect(html).not.toContain('手机');
    expect(html).not.toContain('真实改变浏览器视口');
    expect(html).not.toContain('browser-preview-detail');
    // 无帧 → 不出现「让 Agent 看这一屏」
    expect(html).not.toContain('browser-preview-ask');
  });

  it('开启中未收到帧 → 等待画面提示', () => {
    const html = renderToStaticMarkup(
      <BrowserPreviewView preview={controller({ running: true })} onAskAgent={onAskAgent} />,
    );
    expect(html).toContain('投屏已开启，等待浏览器画面');
    expect(html).toContain('data-running="on"');
  });

  // §mirror-collapse：未启用时视口收起（data-running=off → CSS 高度归零），
  //   只留一行简短提示；启用后才展开详细区。
  it('未启用 → 视口 data-running=off（收起）+ 一行简短提示 + 无详细区', () => {
    const html = renderToStaticMarkup(
      <BrowserPreviewView preview={controller()} onAskAgent={onAskAgent} />,
    );
    expect(html).toContain('data-running="off"');
    expect(html).toContain('browser-preview-hint--collapsed');
    expect(html).toContain('预览未开启');
    expect(html).not.toContain('browser-preview-detail');
  });

  it('已启用 → 视口 data-running=on（展开）+ 详细区出现 + 收起提示消失', () => {
    const html = renderToStaticMarkup(
      <BrowserPreviewView preview={controller({ running: true })} onAskAgent={onAskAgent} />,
    );
    expect(html).toContain('data-running="on"');
    expect(html).toContain('browser-preview-detail');
    expect(html).not.toContain('browser-preview-hint--collapsed');
  });

  it('有帧 → 镜像 img（data URL）+ 尺寸 + 「让 Agent 看这一屏」按钮', () => {
    const html = renderToStaticMarkup(
      <BrowserPreviewView
        preview={controller({
          running: true,
          frame: { src: 'data:image/jpeg;base64,ZnJhbWU=', width: 390, height: 844, at: 1 },
        })}
        onAskAgent={onAskAgent}
      />,
    );
    expect(html).toContain('src="data:image/jpeg;base64,ZnJhbWU="');
    expect(html).toContain('390×844');
    expect(html).toContain('data-testid="browser-preview-ask"');
    expect(html).toContain('让 Agent 看这一屏');
  });

  it('有帧（闭合态）→ 帧包进「放大」按钮；浮层不渲染', () => {
    const html = renderToStaticMarkup(
      <BrowserPreviewView
        preview={controller({
          running: true,
          frame: { src: 'data:image/jpeg;base64,ZnJhbWU=', width: 390, height: 844, at: 1 },
        })}
        onAskAgent={onAskAgent}
      />,
    );
    expect(html).toContain('data-testid="browser-preview-expand"');
    expect(html).toContain('aria-label="放大浏览器预览"');
    expect(html).not.toContain('browser-preview-overlay');
  });

  it('控制失败 → 错误条展示（显式降级，不静默）', () => {
    const html = renderToStaticMarkup(
      <BrowserPreviewView
        preview={controller({ error: 'browser mcp server 未连接（预览面板不可用）' })}
        onAskAgent={onAskAgent}
      />,
    );
    expect(html).toContain('browser-preview-error');
    expect(html).toContain('browser mcp server 未连接');
  });

  it('下载事件按状态渲染（completed 着色 / 中断与取消错误色）', () => {
    const html = renderToStaticMarkup(
      <BrowserPreviewView
        preview={controller({
          // §mirror-collapse：下载列表在详细区内 → 需已启用才渲染
          running: true,
          downloads: [
            {
              kind: 'download',
              sessionId: 's-session-a',
              state: 'completed',
              guid: 'g1',
              totalBytes: 100,
              seq: 1,
            },
            { kind: 'download', sessionId: 's-session-a', state: 'interrupted', seq: 2 },
          ],
        })}
        onAskAgent={onAskAgent}
      />,
    );
    expect(html).toContain('下载完成');
    expect(html).toContain('已中断');
    expect(html).toContain('data-state="completed"');
    expect(html).toContain('data-state="interrupted"');
  });

  it('busy 时开关与设备预设禁用（防止并发控制请求）', () => {
    const html = renderToStaticMarkup(
      <BrowserPreviewView preview={controller({ busy: true })} onAskAgent={onAskAgent} />,
    );
    expect(html).toContain('disabled');
  });

  it('当前生效预设高亮（data-active）；无预设时全部不亮', () => {
    const active = renderToStaticMarkup(
      <BrowserPreviewView
        preview={controller({ running: true, activeDevice: 'mobile' })}
        onAskAgent={onAskAgent}
      />,
    );
    expect(active).toContain('data-device="mobile" data-active="true"');
    expect(active).not.toContain('data-device="desktop" data-active="true"');
    expect(active).not.toContain('data-device="tablet" data-active="true"');

    const none = renderToStaticMarkup(
      <BrowserPreviewView preview={controller()} onAskAgent={onAskAgent} />,
    );
    expect(none).not.toContain('data-active');
  });
});

describe('BrowserPreviewOverlay（放大浮层 / 2026-11-17）', () => {
  const frame: NonNullable<BrowserPreviewController['frame']> = {
    src: 'data:image/jpeg;base64,ZnJhbWU=',
    width: 390,
    height: 844,
    at: 1,
  };

  it('SSR fallback 直挂 → 大图 + 头部尺寸/关闭 + 让 Agent 看这一屏 + 背景点击层', () => {
    const html = renderToStaticMarkup(
      <BrowserPreviewOverlay
        frame={frame}
        running
        onAskAgent={onAskAgent}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('data-testid="browser-preview-overlay"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('data-testid="browser-preview-overlay-frame"');
    expect(html).toContain('src="data:image/jpeg;base64,ZnJhbWU="');
    expect(html).toContain('390×844 · 实时');
    expect(html).toContain('data-testid="browser-preview-overlay-close"');
    expect(html).toContain('data-testid="browser-preview-overlay-backdrop"');
    expect(html).toContain('data-testid="browser-preview-overlay-ask"');
    expect(html).toContain('让 Agent 看这一屏');
    expect(html).toContain('投屏继续实时更新');
  });

  it('running=false → 尺寸不带「实时」角标（footer 提示文案不受影响）', () => {
    const html = renderToStaticMarkup(
      <BrowserPreviewOverlay
        frame={frame}
        running={false}
        onAskAgent={onAskAgent}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('390×844');
    expect(html).not.toContain(' · 实时');
    expect(html).toContain('投屏继续实时更新');
  });
});
