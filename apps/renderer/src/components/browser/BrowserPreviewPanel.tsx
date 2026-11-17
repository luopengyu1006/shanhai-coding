// browser/BrowserPreviewPanel.tsx — 右栏「浏览器预览」投屏面板（Wave 3c / ADR-0092）
//
// 交互设计（ADR-0092 决策 3/4/7）：
//   * 只读镜像：<img> 展示最新投屏帧；面板不向页面注入任何输入（决策 7）
//   * 设备预设 = 真实改浏览器视口（desktop/tablet/mobile，测响应式是特性）；
//     任务运行中切换会扰动程序坐标 → 按钮文案明示「任务运行中勿切」
//   * 「让 Agent 看这一屏」= 注入用户消息（走 App onSend，意图可审计，决策 4），
//     引导模型调 browser_screenshot 进入视觉链路（ADR-0091）
//   * 下载事件 = browser host 的 Page.downloadWillBegin/Progress 归并上报（决策 5）
//
// 风格：沿用 zh 右栏「小节标题 + 细线 + 印章式小按钮」，与 CheckpointPanel 一致。

import type { BrowserPreviewDevice } from '@shanhai/contracts';
import type { ReactNode } from 'react';
import type { BrowserPreviewController } from '../../hooks/useBrowserPreview.ts';
import { useBrowserPreview } from '../../hooks/useBrowserPreview.ts';

export interface BrowserPreviewPanelProps {
  /** 「让 Agent 看这一屏」：注入用户消息（由 App 层接 onSend；决策 4） */
  onAskAgent(text: string): void;
}

const DEVICE_LABEL: Record<BrowserPreviewDevice, string> = {
  desktop: '桌面',
  tablet: '平板',
  mobile: '手机',
};

const DEVICE_ORDER: readonly BrowserPreviewDevice[] = ['desktop', 'tablet', 'mobile'];

const DOWNLOAD_LABEL: Record<'begin' | 'completed' | 'canceled' | 'interrupted', string> = {
  begin: '开始下载',
  completed: '下载完成',
  canceled: '已取消',
  interrupted: '已中断',
};

/** 决策 4：固定文案 —— 意图可审计，模型收到后调 browser_screenshot 走 ADR-0091 视觉链路。 */
const ASK_AGENT_TEXT =
  '请调用 browser_screenshot 截取当前浏览器页面截图，基于截图检查页面状态后继续。';

export function BrowserPreviewPanel({ onAskAgent }: BrowserPreviewPanelProps): ReactNode {
  const preview = useBrowserPreview();
  return <BrowserPreviewView preview={preview} onAskAgent={onAskAgent} />;
}

/**
 * 纯视图层（渲染态由 controller 决定，单测直接构造 fake controller ——
 * 与 CheckpointPanel 的 props-only 惯例一致，node 环境下 renderToStaticMarkup 可测）。
 */
export interface BrowserPreviewViewProps {
  preview: BrowserPreviewController;
  onAskAgent(text: string): void;
}

export function BrowserPreviewView({ preview, onAskAgent }: BrowserPreviewViewProps): ReactNode {
  return (
    <section className="zh-right-section browser-preview-panel" data-testid="browser-preview-panel">
      <div className="zh-right-section-title browser-preview-title">
        <span>浏览器预览 · Mirror</span>
        {preview.supported ? (
          <button
            type="button"
            className="browser-preview-toggle"
            onClick={preview.running ? preview.onStop : () => preview.onStart()}
            disabled={preview.busy}
            data-testid="browser-preview-toggle"
            title={preview.running ? '停止投屏' : '开启页面投屏'}
          >
            {preview.running ? '停' : '启'}
          </button>
        ) : null}
      </div>

      {preview.error ? (
        <div className="browser-preview-error" role="alert" data-testid="browser-preview-error">
          {preview.error}
          <button
            type="button"
            className="browser-preview-error-dismiss"
            onClick={preview.onClearError}
            aria-label="关闭错误提示"
          >
            ×
          </button>
        </div>
      ) : null}

      {!preview.supported ? (
        <p className="browser-preview-empty">
          投屏通道不可用（旧版桌面端 preload，重启新版后可用）。
        </p>
      ) : (
        <>
          <div
            className="browser-preview-viewport"
            data-running={preview.running ? 'on' : 'off'}
            data-testid="browser-preview-viewport"
          >
            {preview.frame !== null ? (
              <img
                className="browser-preview-frame"
                src={preview.frame.src}
                alt="浏览器页面投屏"
                width={preview.frame.width}
                height={preview.frame.height}
                data-testid="browser-preview-frame"
              />
            ) : (
              <p className="browser-preview-empty">
                {preview.running
                  ? '投屏已开启，等待浏览器画面…（浏览器静止时可先操作页面）'
                  : '预览未开启。点「启」开启页面投屏，画面实时镜像到此处。'}
              </p>
            )}
          </div>

          {preview.frame !== null ? (
            <div className="browser-preview-meta">
              <span className="browser-preview-size">
                {preview.frame.width}×{preview.frame.height}
              </span>
              <button
                type="button"
                className="browser-preview-ask"
                onClick={() => onAskAgent(ASK_AGENT_TEXT)}
                data-testid="browser-preview-ask"
                title="把「看这一屏」的请求发给 Agent（注入用户消息）"
              >
                让 Agent 看这一屏
              </button>
            </div>
          ) : null}

          <div className="browser-preview-devices" data-testid="browser-preview-devices">
            <span className="browser-preview-devices-label">视口：</span>
            {DEVICE_ORDER.map((device) => (
              <button
                key={device}
                type="button"
                className="browser-preview-device"
                disabled={preview.busy}
                onClick={() => preview.onStart(device)}
                title="切换设备视口并开始投屏（真实改变浏览器视口；任务运行中切换会扰动程序坐标）"
                data-device={device}
                data-active={preview.activeDevice === device ? 'true' : undefined}
              >
                {DEVICE_LABEL[device]}
              </button>
            ))}
          </div>
          <p className="browser-preview-hint">设备预设会真实改变浏览器视口；任务运行中请勿切换。</p>

          {preview.downloads.length > 0 ? (
            <ul className="browser-preview-downloads" data-testid="browser-preview-downloads">
              {preview.downloads.map((ev) => (
                <li
                  key={ev.guid ?? `dl-${ev.seq}`}
                  className="browser-preview-download"
                  data-state={ev.state}
                >
                  <span className="browser-preview-download-state">{DOWNLOAD_LABEL[ev.state]}</span>
                  {ev.filename ? (
                    <span className="browser-preview-download-name">{ev.filename}</span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </>
      )}
    </section>
  );
}
