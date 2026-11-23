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
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { BrowserPreviewController } from '../../hooks/useBrowserPreview.ts';
import { useBrowserPreview } from '../../hooks/useBrowserPreview.ts';

export interface BrowserPreviewPanelProps {
  /**
   * 当前活动会话（浏览器预览是**会话级资源**，§browser-session / ADR-0095）。
   *   null = 无活动会话 → 面板不控制投屏，且不展示任何会话的画面。
   */
  sessionId: string | null;
  /**
   * 「让 Agent 看这一屏」：携带当前投屏帧直接注入消息（由 App 层接 onSend）。
   *   2026-11-18：改为把当前帧作为图片附件随消息发出（多模态）——此前只发
   *   文本让模型自己调 browser_screenshot，而截图门控关闭时模型永远看不到图。
   *   frame 为 null（未开启投屏/尚无帧）时回退为纯文本。
   */
  onAskAgent(text: string, frame: BrowserPreviewController['frame']): void;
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

/** 决策 4：固定文案 —— 意图可审计；当前帧已随消息作为图片附件直达（不再依赖
 *   模型自己调 browser_screenshot —— 图片门控关闭时它根本看不到）。 */
const ASK_AGENT_TEXT =
  '【让 Agent 看这一屏】消息附带了当前浏览器画面的截图，请直接基于这张截图检查页面状态后继续当前任务。';

export function BrowserPreviewPanel({
  sessionId,
  onAskAgent,
}: BrowserPreviewPanelProps): ReactNode {
  const preview = useBrowserPreview(sessionId);
  return <BrowserPreviewView preview={preview} onAskAgent={onAskAgent} />;
}

/**
 * 纯视图层（渲染态由 controller 决定，单测直接构造 fake controller ——
 * 与 CheckpointPanel 的 props-only 惯例一致，node 环境下 renderToStaticMarkup 可测）。
 */
export interface BrowserPreviewViewProps {
  preview: BrowserPreviewController;
  onAskAgent(text: string, frame: BrowserPreviewController['frame']): void;
}

export function BrowserPreviewView({ preview, onAskAgent }: BrowserPreviewViewProps): ReactNode {
  // 点帧放大（2026-11-17 用户反馈：右栏仅 ~300px 宽，预览太小）。
  //   浮层与面板共享同一份 controller —— 帧继续实时刷新；
  //   纯 UI 态放 View 内（SSR 测试可直挂 BrowserPreviewOverlay 单测开态）。
  const [expanded, setExpanded] = useState(false);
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
          {/* §mirror-collapse：未启用（投屏未开）→ 视口整体收起（高度归零 + 淡出），
              启用时展开并播放入场动画；内容仍在 DOM 里（可测），只是被裁掉。 */}
          <div
            className="browser-preview-viewport"
            data-running={preview.running ? 'on' : 'off'}
            data-testid="browser-preview-viewport"
          >
            <div className="browser-preview-viewport-inner">
              {preview.frame !== null ? (
                <button
                  type="button"
                  className="browser-preview-frame-btn"
                  onClick={() => setExpanded(true)}
                  data-testid="browser-preview-expand"
                  title="点击放大（投屏继续实时更新，ESC / 点背景关闭）"
                  aria-label="放大浏览器预览"
                >
                  <img
                    className="browser-preview-frame"
                    src={preview.frame.src}
                    alt="浏览器页面投屏"
                    width={preview.frame.width}
                    height={preview.frame.height}
                    data-testid="browser-preview-frame"
                  />
                </button>
              ) : (
                <p className="browser-preview-empty">
                  {preview.running
                    ? '投屏已开启，等待浏览器画面…（浏览器静止时可先操作页面）'
                    : '等待投屏画面…'}
                </p>
              )}
            </div>
          </div>

          {/* §mirror-collapse：未启用 → 只保留一行简短提示，详细说明与按钮全部隐藏；
              启用后才展开下方详情区。 */}
          {!preview.running ? (
            <p className="browser-preview-hint browser-preview-hint--collapsed">
              预览未开启 · 点「启」开启页面投屏
            </p>
          ) : (
            <div className="browser-preview-detail" data-testid="browser-preview-detail">
              {preview.frame !== null ? (
                <div className="browser-preview-meta">
                  <span className="browser-preview-size">
                    {preview.frame.width}×{preview.frame.height}
                  </span>
                  <button
                    type="button"
                    className="browser-preview-ask"
                    onClick={() => onAskAgent(ASK_AGENT_TEXT, preview.frame)}
                    data-testid="browser-preview-ask"
                    title="把当前画面截图作为附件发给 Agent（运行中会插话进当前任务）"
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
              <p className="browser-preview-hint">
                设备预设会真实改变浏览器视口；任务运行中请勿切换。
              </p>

              {preview.downloads.length > 0 ? (
                <ul className="browser-preview-downloads" data-testid="browser-preview-downloads">
                  {preview.downloads.map((ev) => (
                    <li
                      key={ev.guid ?? `dl-${ev.seq}`}
                      className="browser-preview-download"
                      data-state={ev.state}
                    >
                      <span className="browser-preview-download-state">
                        {DOWNLOAD_LABEL[ev.state]}
                      </span>
                      {ev.filename ? (
                        <span className="browser-preview-download-name">{ev.filename}</span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          )}
        </>
      )}
      {expanded && preview.frame !== null ? (
        <BrowserPreviewOverlay
          frame={preview.frame}
          running={preview.running}
          onAskAgent={onAskAgent}
          onClose={() => setExpanded(false)}
        />
      ) : null}
    </section>
  );
}

/**
 * 放大预览浮层（2026-11-17）：右栏仅 ~300px，点帧后以大图浮层展示当前投屏。
 *   - portal 到 document.body（§Settings-portal 同因：逃离 .zh-app 的 stacking
 *     context，backdrop-filter 才能命中页面像素）；SSR 测试环境无 document →
 *     fallback 直接返回节点（renderToStaticMarkup 可断言，SettingsDialog 同型）。
 *   - 帧引用来自 View 的同一份 controller —— 新帧到达时父组件重渲，浮层同步刷新。
 *   - 关闭：× 按钮 / 点背景 / ESC（挂载即聚焦 card，keydown 从卡内冒泡到 card 捕获）。
 */
export interface BrowserPreviewOverlayProps {
  frame: NonNullable<BrowserPreviewController['frame']>;
  running: boolean;
  onAskAgent(text: string, frame: NonNullable<BrowserPreviewController['frame']>): void;
  onClose(): void;
}

export function BrowserPreviewOverlay({
  frame,
  running,
  onAskAgent,
  onClose,
}: BrowserPreviewOverlayProps): ReactNode {
  const cardRef = useRef<HTMLDivElement>(null);
  // 挂载即聚焦卡片：ESC 依赖「卡内聚焦元素」的 keydown 冒泡到 card ——
  // autofocus 属性对动态插入的 div 在 Chromium 上不可靠，显式 focus() 保证可达。
  // （handler 不放 root：静态 div 挂 keydown 会触发 a11y/noStaticElementInteractions）
  useEffect(() => {
    cardRef.current?.focus();
  }, []);
  const portalRoot = typeof document !== 'undefined' ? document.body : null;
  const node = (
    <div className="browser-preview-overlay" data-open="true" data-testid="browser-preview-overlay">
      <div className="browser-preview-overlay-scrim" aria-hidden="true" />
      <button
        type="button"
        className="browser-preview-overlay-backdrop"
        aria-label="关闭放大预览"
        onClick={onClose}
        data-testid="browser-preview-overlay-backdrop"
      />
      <div
        ref={cardRef}
        className="browser-preview-overlay-card"
        role="dialog"
        aria-label="浏览器放大预览"
        aria-modal="true"
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose();
        }}
        data-testid="browser-preview-overlay-card"
      >
        <header className="browser-preview-overlay-head">
          <span className="browser-preview-overlay-title">浏览器预览 · 放大</span>
          <span className="browser-preview-overlay-size">
            {frame.width}×{frame.height}
            {running ? ' · 实时' : ''}
          </span>
          <button
            type="button"
            className="browser-preview-overlay-close"
            onClick={onClose}
            aria-label="关闭放大预览"
            title="关闭（ESC）"
            data-testid="browser-preview-overlay-close"
          >
            ×
          </button>
        </header>
        <div className="browser-preview-overlay-viewport">
          <img
            className="browser-preview-overlay-frame-img"
            src={frame.src}
            alt="浏览器页面投屏（放大）"
            data-testid="browser-preview-overlay-frame"
          />
        </div>
        <footer className="browser-preview-overlay-foot">
          <button
            type="button"
            className="browser-preview-ask"
            onClick={() => onAskAgent(ASK_AGENT_TEXT, frame)}
            data-testid="browser-preview-overlay-ask"
            title="把当前画面截图作为附件发给 Agent（运行中会插话进当前任务）"
          >
            让 Agent 看这一屏
          </button>
          <span className="browser-preview-overlay-hint">投屏继续实时更新 · ESC / 点背景关闭</span>
        </footer>
      </div>
    </div>
  );
  if (!portalRoot) return node;
  return createPortal(node, portalRoot);
}
