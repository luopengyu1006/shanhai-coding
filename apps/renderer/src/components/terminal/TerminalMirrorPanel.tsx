// terminal/TerminalMirrorPanel.tsx — 右栏「终端镜像」面板（ADR-0094）
//
// 交互设计（ADR-0094 决策 3/4）：
//   * xterm.js 渲染当前终端的原始输出流（含 ANSI 颜色 / 光标序列）—— 与浏览器
//     预览的 <img> 帧 mirror 同型，但终端天然是文本 + 双向；
//   * 接管：attach → owner=user（模型 terminal_send 被拒），键盘经 xterm.onData
//     写回 stdin，Ctrl+C / Tab / 方向键等控制字符原样透传（PTY 真终端语义）；
//     交还 detach → owner=agent，模型恢复写入。接管期间面板边框点亮（视觉状态明确）；
//   * 「让 Agent 看这一屏」= 清洗文本快照随消息注入（走 App onSend steer，意图可审计）
//     —— 与浏览器帧转图片不同，终端快照是文本：更省 token 且无损；
//   * 显式降级（ADR-0018）：preload 未实现订阅 → supported=false 显示「镜像通道不可用」；
//     无会话 → 「等候会话」；无终端 → 提示模型 terminal_create 后出现。
//   * 放大浮层（2026-11-19）：右栏仅 ~300px 宽，点「放」以 88vw×86vh 浮层展示当前
//     选中终端 —— 复用 useTerminalXterm 另开一个 xterm 实例，与面板共享同一份
//     controller 输出流并行实时更新（与浏览器浮层同型）；关闭：× / 点背景 / ESC。
//
// 风格：沿用 zh 右栏「小节标题 + 细线 + 印章式小按钮」（与浏览器预览面板一致）。

import type { ReactNode } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { TerminalMirrorController } from '../../hooks/useTerminalMirror.ts';
import { useTerminalMirror } from '../../hooks/useTerminalMirror.ts';
import { useTerminalXterm } from '../../hooks/useTerminalXterm.ts';

// xterm 基础样式经 styles.css 聚合引入（组件内不 import CSS —— 项目惯例）；
//   vitest 环境下组件模块因此不携带 CSS 依赖。
// xterm 实体采用**惰性动态 import**（见 useTerminalXterm 头注释）。

export interface TerminalMirrorPanelProps {
  /** 当前激活 session（终端 registry 按 session 隔离；无会话时面板显示「等候会话」） */
  sessionId: string | null;
  /** 「让 Agent 看这一屏」：携带清洗文本快照注入消息（App 的 wrappedOnSend；frame 恒 null） */
  onAskAgent(text: string, frame: null): void;
}

/** 「让 Agent 看这一屏」固定文案 —— 意图可审计（同 ADR-0092 决策 4）。 */
const ASK_AGENT_PREFIX =
  '【终端快照】消息附带了当前终端输出的文本快照（清洗 ANSI 后的最近内容），请基于它判断终端状态后继续当前任务。';

export function TerminalMirrorPanel(props: TerminalMirrorPanelProps): ReactNode {
  const controller = useTerminalMirror(props.sessionId);
  return <TerminalMirrorView controller={controller} onAskAgent={props.onAskAgent} />;
}

export interface TerminalMirrorViewProps {
  controller: TerminalMirrorController;
  onAskAgent(text: string, frame: null): void;
}

export function TerminalMirrorView({ controller, onAskAgent }: TerminalMirrorViewProps): ReactNode {
  // 放大浮层（2026-11-19）：右栏仅 ~300px，点「••」全浮层看大终端。
  //   浮层与面板共享同一份 controller —— 输出流/接管态实时同步；
  //   纯 UI 态放 View 内（SSR 测试可直挂 TerminalMirrorOverlay 单测开态）。
  const [expanded, setExpanded] = useState(false);

  const activeId = controller.activeTerminalId;
  // 面板 xterm 实体：输出流持续渲染；尺寸权威仅在浮层关闭时归面板
  //   （ownsResize 唯一化 —— 浮层打开时浮层是唯一 resize/focus/接管权威）
  const { hostRef } = useTerminalXterm(controller, activeId, { ownsResize: !expanded });

  const handleAskAgent = useCallback((): void => {
    if (activeId === null) return;
    const text = controller.snapshotText(activeId);
    const body =
      text.length > 0 ? `${ASK_AGENT_PREFIX}\n${text}` : `${ASK_AGENT_PREFIX}\n（当前无输出内容）`;
    onAskAgent(body, null);
  }, [controller, activeId, onAskAgent]);

  const active = controller.activeTerminal;
  return (
    <section className="zh-right-section terminal-mirror-panel" data-testid="terminal-mirror-panel">
      <div className="zh-right-section-title terminal-mirror-title">
        <span>终端镜像 · Mirror</span>
        <span className="terminal-mirror-actions">
          <button
            type="button"
            className="terminal-mirror-btn"
            onClick={controller.refresh}
            disabled={controller.busy}
            title="刷新终端清单"
          >
            刷
          </button>
          {active?.alive ? (
            <button
              type="button"
              className="terminal-mirror-btn terminal-mirror-expand"
              onClick={() => setExpanded(true)}
              disabled={controller.busy}
              data-testid="terminal-mirror-expand"
              title="放大查看（输出继续实时更新，ESC / 点背景关闭）"
              aria-label="放大终端预览"
            >
              放
            </button>
          ) : null}
          {active?.alive ? (
            <button
              type="button"
              className={`terminal-mirror-btn terminal-mirror-owner ${
                controller.attached ? 'terminal-mirror-owner--user' : ''
              }`}
              onClick={controller.attached ? controller.detach : controller.attach}
              disabled={controller.busy}
              data-testid="terminal-mirror-toggle"
              title={
                controller.attached ? '交还：模型恢复写入' : '接管：键盘直达终端，模型写入被拒绝'
              }
            >
              {controller.attached ? '还' : '接'}
            </button>
          ) : null}
          {active?.alive ? (
            <button
              type="button"
              className="terminal-mirror-btn terminal-mirror-kill"
              onClick={controller.killActive}
              disabled={controller.busy}
              title="终止当前终端（taskkill 整树）"
            >
              杀
            </button>
          ) : null}
        </span>
      </div>

      {controller.error ? (
        <div className="browser-preview-error" role="alert" data-testid="terminal-mirror-error">
          {controller.error}
        </div>
      ) : null}

      {!controller.supported ? (
        <p className="browser-preview-empty">
          镜像通道不可用（旧版桌面端 preload，重启新版后可用）。
        </p>
      ) : controller.terminals.length === 0 ? (
        <p className="browser-preview-empty browser-preview-hint--collapsed">
          无持久终端 · 模型 terminal_create 后在此实时可见
        </p>
      ) : (
        <>
          <div className="terminal-mirror-tabs" role="tablist">
            {controller.terminals.map((t) => (
              <button
                key={t.terminalId}
                type="button"
                role="tab"
                aria-selected={t.terminalId === activeId}
                className={`terminal-mirror-tab ${t.terminalId === activeId ? 'active' : ''}`}
                data-alive={t.alive ? 'on' : 'off'}
                data-owner={t.owner}
                onClick={() => controller.select(t.terminalId)}
                title={t.command}
              >
                {t.alive ? '●' : '○'} {t.terminalId}
                {t.owner === 'user' ? '（已接管）' : ''}
              </button>
            ))}
          </div>
          {/* §mirror-collapse：未启用（无选中终端）→ 只保留一行简短提示，
              终端窗口与详细按钮全部隐藏；选中终端后才展开。 */}
          {activeId === null ? (
            <p className="browser-preview-hint browser-preview-hint--collapsed">
              未选择终端 · 点上方标签查看输出
            </p>
          ) : (
            <div className="terminal-mirror-detail" data-testid="terminal-mirror-detail">
              <div
                className="terminal-mirror-viewport"
                data-attached={controller.attached ? 'on' : 'off'}
                data-open="on"
                data-testid="terminal-mirror-viewport"
              >
                <div
                  ref={hostRef}
                  className="terminal-mirror-host"
                  data-testid="terminal-mirror-host"
                  style={{ height: 220 }}
                />
              </div>
              <div className="terminal-mirror-footer">
                <span className="browser-preview-meta terminal-mirror-meta">
                  {active !== null
                    ? `${active.backend === 'pty' ? 'PTY' : '管道'} · ${active.alive ? '运行中' : `退出 ${active.exitCode ?? '?'}`}`
                    : '未选择终端'}
                </span>
                <button
                  type="button"
                  className="terminal-mirror-btn terminal-mirror-ask"
                  onClick={handleAskAgent}
                  disabled={activeId === null}
                  data-testid="terminal-mirror-ask"
                  title="把当前终端输出快照注入对话（steer）"
                >
                  让 Agent 看这一屏
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {expanded && activeId !== null ? (
        <TerminalMirrorOverlay
          controller={controller}
          onAskAgent={onAskAgent}
          onClose={() => setExpanded(false)}
        />
      ) : null}
    </section>
  );
}

/**
 * 终端放大浮层（2026-11-19）：右栏仅 ~300px，点「放」后以全浮层展示当前选中终端。
 *   - portal 到 document.body（同 BrowserPreviewOverlay：逃离 .zh-app 的 stacking
 *     context，backdrop-filter 才能命中页面像素）；SSR 测试环境无 document →
 *     fallback 直接返回节点（renderToStaticMarkup 可断言）。
 *   - 与面板共享同一份 controller：useTerminalXterm 独立开一个 xterm 实例，
 *     各自订阅输出流 → 实时同步；接管态由 controller 单例统一（一处 attach，
 *     两实例都可键盘写回 —— 键盘只从聚焦实例 onData 触发）。
 *   - 关闭：× 按钮 / 点背景 / ESC（挂载即聚焦 card，keydown 从卡内冒泡到 card 捕获）。
 */
export interface TerminalMirrorOverlayProps {
  controller: TerminalMirrorController;
  onAskAgent(text: string, frame: null): void;
  onClose(): void;
}

export function TerminalMirrorOverlay({
  controller,
  onAskAgent,
  onClose,
}: TerminalMirrorOverlayProps): ReactNode {
  const cardRef = useRef<HTMLDivElement | null>(null);
  // 挂载即聚焦卡片：ESC 依赖「卡内聚焦元素」的 keydown 冒泡到 card ——
  // autofocus 属性对动态插入的 div 在 Chromium 上不可靠，显式 focus() 保证可达。
  // （handler 不放 root：静态 div 挂 keydown 会触发 a11y/noStaticElementInteractions）
  useEffect(() => {
    cardRef.current?.focus();
  }, []);

  const activeId = controller.activeTerminalId;
  const active = controller.activeTerminal;
  // 浮层独立 xterm 实例；浮层打开期间是唯一尺寸/接管权威（PTY 尺寸随浮层大视口，
  //   关闭后由面板重新接管权威 —— 见 useTerminalXterm 尺寸权威唯一化）
  const { hostRef } = useTerminalXterm(controller, activeId, { ownsResize: true });

  const handleAskAgent = useCallback((): void => {
    if (activeId === null) return;
    const text = controller.snapshotText(activeId);
    const body =
      text.length > 0 ? `${ASK_AGENT_PREFIX}\n${text}` : `${ASK_AGENT_PREFIX}\n（当前无输出内容）`;
    onAskAgent(body, null);
  }, [controller, activeId, onAskAgent]);

  const portalRoot = typeof document !== 'undefined' ? document.body : null;
  const node = (
    <div className="browser-preview-overlay" data-open="true" data-testid="terminal-mirror-overlay">
      <div className="browser-preview-overlay-scrim" aria-hidden="true" />
      <button
        type="button"
        className="browser-preview-overlay-backdrop"
        aria-label="关闭终端放大"
        onClick={onClose}
        data-testid="terminal-mirror-overlay-backdrop"
      />
      <div
        ref={cardRef}
        className="browser-preview-overlay-card"
        role="dialog"
        aria-label="终端放大预览"
        aria-modal="true"
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose();
        }}
        data-testid="terminal-mirror-overlay-card"
      >
        <header className="browser-preview-overlay-head">
          <span className="browser-preview-overlay-title">终端镜像 · 放大</span>
          <span className="browser-preview-overlay-size">
            {active !== null
              ? `${active.backend === 'pty' ? 'PTY' : '管道'} · ${active.alive ? '运行中' : `退出 ${active.exitCode ?? '?'}`}${controller.attached ? ' · 已接管' : ''}`
              : ''}
          </span>
          <button
            type="button"
            className="browser-preview-overlay-close"
            onClick={onClose}
            aria-label="关闭终端放大"
            title="关闭（ESC）"
            data-testid="terminal-mirror-overlay-close"
          >
            ×
          </button>
        </header>
        <div className="browser-preview-overlay-viewport">
          <div
            ref={hostRef}
            className="terminal-mirror-overlay-host"
            data-testid="terminal-mirror-overlay-host"
          />
        </div>
        <footer className="browser-preview-overlay-foot">
          {active?.alive ? (
            <button
              type="button"
              className={`terminal-mirror-btn terminal-mirror-owner ${
                controller.attached ? 'terminal-mirror-owner--user' : ''
              }`}
              onClick={controller.attached ? controller.detach : controller.attach}
              disabled={controller.busy}
              data-testid="terminal-mirror-overlay-toggle"
              title={
                controller.attached ? '交还：模型恢复写入' : '接管：键盘直达终端，模型写入被拒绝'
              }
            >
              {controller.attached ? '交还' : '接管'}
            </button>
          ) : null}
          <button
            type="button"
            className="terminal-mirror-btn terminal-mirror-ask"
            onClick={handleAskAgent}
            disabled={activeId === null}
            data-testid="terminal-mirror-overlay-ask"
            title="把当前终端输出快照注入（steer）"
          >
            让 Agent 看这一屏
          </button>
          <span className="browser-preview-overlay-hint">输出继续实时更新 · ESC / 点背景关闭</span>
        </footer>
      </div>
    </div>
  );
  if (!portalRoot) return node;
  return createPortal(node, portalRoot);
}
