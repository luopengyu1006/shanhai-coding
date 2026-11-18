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
//
// 风格：沿用 zh 右栏「小节标题 + 细线 + 印章式小按钮」（与浏览器预览面板一致）。

import type { TerminalOutputEventPayload } from '@shanhai/contracts';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import type { TerminalMirrorController } from '../../hooks/useTerminalMirror.ts';
import { useTerminalMirror } from '../../hooks/useTerminalMirror.ts';
// xterm 基础样式经 styles.css 聚合引入（组件内不 import CSS —— 项目惯例）；
//   vitest 环境下组件模块因此不携带 CSS 依赖。
// xterm 实体采用**惰性动态 import**：addon-fit 的 UMD 头部访问 self（node 测试
//   环境无 self，顶层静态 import 直接炸）；renderToStaticMarkup 不跑 effects，
//   测试环境零加载；生产环境 vite 正常 code-split。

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
  const hostRef = useRef<HTMLDivElement | null>(null);
  // xterm 实例与 fit addon 用结构化最小类型面（实体惰性动态 import 后赋值）
  const xtermRef = useRef<{
    write(data: string): void;
    dispose(): void;
    focus(): void;
    onData(cb: (data: string) => void): { dispose(): void };
    readonly cols: number;
    readonly rows: number;
  } | null>(null);
  const fitRef = useRef<{ fit(): void } | null>(null);
  const [xtermReady, setXtermReady] = useState(false);

  const activeId = controller.activeTerminalId;

  // xterm 生命周期：active 终端切换 → 异步加载实体 + 重建实例 + snapshot 补齐 + 输出订阅。
  //   controller 的 fetchSnapshot / onOutputChunk 是 hook 返回的稳定函数属性，
  //   订阅语义由 activeId（终端切换）决定；把属性逐一进 deps 会让每次 render 重建 xterm。
  useEffect(() => {
    if (activeId === null || hostRef.current === null) return;
    let disposed = false;
    let off: (() => void) | null = null;
    void (async () => {
      const [{ Terminal: TerminalCtor }, { FitAddon: FitAddonCtor }] = await Promise.all([
        import('@xterm/xterm'),
        import('@xterm/addon-fit'),
      ]);
      if (disposed || hostRef.current === null) return;
      const term = new TerminalCtor({
        fontSize: 11,
        fontFamily: 'var(--zh-font-mono, monospace)',
        cursorBlink: true,
        convertEol: false,
        scrollback: 2000,
        theme: { background: '#0b0c10' },
      });
      const fit = new FitAddonCtor();
      term.loadAddon(fit);
      term.open(hostRef.current);
      xtermRef.current = term;
      fitRef.current = fit;
      setXtermReady(true);
      // 初始同步：重挂载 / 切换终端时重建内容（清洗文本，丢颜色但内容完整）
      void controller.fetchSnapshot(activeId).then((data) => {
        if (data !== null && xtermRef.current === term) term.write(data);
      });
      // 原始输出流订阅（含 ANSI）
      off = controller.onOutputChunk((e: TerminalOutputEventPayload) => {
        if (e.terminalId !== activeId) return;
        term.write(e.data);
      });
      try {
        fit.fit();
      } catch {
        /* 右栏宽度为 0 时 fit 抛错可忽略 */
      }
    })();
    return () => {
      disposed = true;
      off?.();
      xtermRef.current?.dispose();
      xtermRef.current = null;
      fitRef.current = null;
      setXtermReady(false);
    };
  }, [controller, activeId]);

  // 接管 → 键盘写回 + resize 同步；交还 → 解除。
  //   xtermReady 进依赖：实体异步加载完成前接管不应静默失效。
  //   writeInput / resize 同为 controller 稳定函数属性，不逐一进 deps（同上）。
  useEffect(() => {
    if (!xtermReady) return; // 实体异步加载完成前不接管键盘（加载后由本 state 触发重跑）
    const term = xtermRef.current;
    if (term === null || activeId === null) return;
    if (!controller.attached) return;
    term.focus();
    const disposer = term.onData((data) => controller.writeInput(data));
    const onWindowResize = (): void => {
      try {
        fitRef.current?.fit();
        controller.resize(term.cols, term.rows);
      } catch {
        /* ignore */
      }
    };
    window.addEventListener('resize', onWindowResize);
    // attach 时把面板尺寸同步给 PTY（列行一致，vim/htop 类 TUI 才不花屏）
    controller.resize(term.cols, term.rows);
    return () => {
      disposer.dispose();
      window.removeEventListener('resize', onWindowResize);
    };
  }, [controller, activeId, controller.attached, xtermReady]);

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
        <p className="browser-preview-empty">
          无持久终端。模型 terminal_create（ssh / dev server / REPL）后在此实时可见。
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
          <div
            className="terminal-mirror-viewport"
            data-attached={controller.attached ? 'on' : 'off'}
            data-testid="terminal-mirror-viewport"
          >
            <div
              ref={hostRef}
              className="terminal-mirror-host"
              data-testid="terminal-mirror-host"
              style={{ height: activeId !== null ? 220 : 0 }}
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
        </>
      )}
    </section>
  );
}
