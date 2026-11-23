// TerminalMirrorPanel 测试 — ADR-0094
//
//   与 BrowserPreviewPanel 同型：Panel（接 hook）+ View（纯视图）两层；
//   node 测试环境无 window / xterm DOM，用 fake controller 直接渲染 View
//   （xterm 实例化只发生在 useEffect，renderToStaticMarkup 不跑 effects）。
//   覆盖：不支持降级 / 无会话与空态 / 标签与接管态 / 「让 Agent 看这一屏」按钮状态。

import type { TerminalSessionInfo } from '@shanhai/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { TerminalMirrorController } from '../../hooks/useTerminalMirror.ts';
import { TerminalMirrorOverlay, TerminalMirrorView } from './TerminalMirrorPanel.tsx';

function info(overrides: Partial<TerminalSessionInfo> = {}): TerminalSessionInfo {
  return {
    terminalId: 't_1',
    command: 'ssh user@host',
    pid: 1234,
    alive: true,
    exitCode: null,
    owner: 'agent',
    backend: 'pty',
    cols: 120,
    rows: 30,
    bufferedChars: 100,
    unreadChars: 0,
    createdAt: 1,
    ...overrides,
  };
}

function controller(overrides: Partial<TerminalMirrorController> = {}): TerminalMirrorController {
  return {
    supported: true,
    terminals: [],
    activeTerminalId: null,
    activeTerminal: null,
    attached: false,
    busy: false,
    error: null,
    refresh: () => undefined,
    select: () => undefined,
    attach: () => undefined,
    detach: () => undefined,
    killActive: () => undefined,
    writeInput: () => undefined,
    resize: () => undefined,
    onOutputChunk: () => () => undefined,
    fetchSnapshot: () => Promise.resolve(null),
    snapshotText: () => '',
    ...overrides,
  };
}

const onAskAgent = () => undefined;

describe('TerminalMirrorView (ADR-0094)', () => {
  it('不支持（旧 preload）→ 显示降级提示，不渲染终端标签', () => {
    const html = renderToStaticMarkup(
      <TerminalMirrorView controller={controller({ supported: false })} onAskAgent={onAskAgent} />,
    );
    expect(html).toContain('镜像通道不可用');
    expect(html).not.toContain('terminal-mirror-tabs');
  });

  it('支持但无终端 → 空态提示 + 刷新按钮', () => {
    const html = renderToStaticMarkup(
      <TerminalMirrorView controller={controller()} onAskAgent={onAskAgent} />,
    );
    expect(html).toContain('无持久终端');
    expect(html).toContain('terminal_create');
    expect(html).not.toContain('data-testid="terminal-mirror-toggle"');
  });

  it('有终端 → 标签 + 状态行 + 接管按钮 + 「让 Agent 看这一屏」', () => {
    const t = info();
    const html = renderToStaticMarkup(
      <TerminalMirrorView
        controller={controller({
          terminals: [t],
          activeTerminalId: t.terminalId,
          activeTerminal: t,
        })}
        onAskAgent={onAskAgent}
      />,
    );
    expect(html).toContain('data-testid="terminal-mirror-toggle"');
    expect(html).toContain('data-testid="terminal-mirror-ask"');
    expect(html).toContain('让 Agent 看这一屏');
    expect(html).toContain('PTY');
    expect(html).toContain('运行中');
    // 未接管：按钮文案是「接」
    expect(html).toContain('>接</button>');
  });

  it('接管中 → 按钮变「还」+ 视口 data-attached=on + 标签标注已接管', () => {
    const t = info({ owner: 'user' });
    const html = renderToStaticMarkup(
      <TerminalMirrorView
        controller={controller({
          terminals: [t],
          activeTerminalId: t.terminalId,
          activeTerminal: t,
          attached: true,
        })}
        onAskAgent={onAskAgent}
      />,
    );
    expect(html).toContain('>还</button>');
    expect(html).toContain('data-attached="on"');
    expect(html).toContain('已接管');
  });

  it('已退出的终端 → 无接管/终止按钮（alive=false），状态行显示退出码', () => {
    const t = info({ alive: false, exitCode: 0, owner: 'agent' });
    const html = renderToStaticMarkup(
      <TerminalMirrorView
        controller={controller({
          terminals: [t],
          activeTerminalId: t.terminalId,
          activeTerminal: t,
        })}
        onAskAgent={onAskAgent}
      />,
    );
    expect(html).not.toContain('data-testid="terminal-mirror-toggle"');
    expect(html).toContain('退出 0');
  });

  it('错误条展示（terminal-mirror-error）', () => {
    const html = renderToStaticMarkup(
      <TerminalMirrorView
        controller={controller({ error: '终端控制失败' })}
        onAskAgent={onAskAgent}
      />,
    );
    expect(html).toContain('data-testid="terminal-mirror-error"');
    expect(html).toContain('终端控制失败');
  });

  // §mirror-collapse：无选中终端 → 只留一行简短提示，终端窗口与详细按钮全部隐藏；
  //   选中终端后才展开详情区。
  it('未选中终端 → 只留一行简短提示 + 无终端窗口与详情区', () => {
    const t = info();
    const html = renderToStaticMarkup(
      <TerminalMirrorView
        controller={controller({
          terminals: [t],
          activeTerminalId: null,
          activeTerminal: null,
        })}
        onAskAgent={onAskAgent}
      />,
    );
    expect(html).toContain('browser-preview-hint--collapsed');
    expect(html).toContain('未选择终端');
    expect(html).not.toContain('terminal-mirror-viewport');
    expect(html).not.toContain('terminal-mirror-detail');
    expect(html).not.toContain('terminal-mirror-ask');
  });

  it('已选中终端 → 详情区出现 + 终端窗口 data-open=on（展开）', () => {
    const t = info();
    const html = renderToStaticMarkup(
      <TerminalMirrorView
        controller={controller({
          terminals: [t],
          activeTerminalId: t.terminalId,
          activeTerminal: t,
        })}
        onAskAgent={onAskAgent}
      />,
    );
    expect(html).toContain('terminal-mirror-detail');
    expect(html).toContain('data-open="on"');
    expect(html).toContain('terminal-mirror-ask');
  });
});

describe('TerminalMirrorView 放大入口（2026-11-19）', () => {
  it('有存活终端 → 放大按钮可见；闭合态不渲染浮层', () => {
    const t = info();
    const html = renderToStaticMarkup(
      <TerminalMirrorView
        controller={controller({
          terminals: [t],
          activeTerminalId: t.terminalId,
          activeTerminal: t,
        })}
        onAskAgent={onAskAgent}
      />,
    );
    expect(html).toContain('data-testid="terminal-mirror-expand"');
    expect(html).not.toContain('data-testid="terminal-mirror-overlay"');
  });

  it('已退出终端 → 无放大按钮', () => {
    const t = info({ alive: false });
    const html = renderToStaticMarkup(
      <TerminalMirrorView
        controller={controller({
          terminals: [t],
          activeTerminalId: t.terminalId,
          activeTerminal: t,
        })}
        onAskAgent={onAskAgent}
      />,
    );
    expect(html).not.toContain('data-testid="terminal-mirror-expand"');
  });
});

describe('TerminalMirrorOverlay（放大浮层 / 2026-11-19）', () => {
  it('SSR fallback 直挂 → 终端宿主 + 头部状态/关闭 + 接管 + 让 Agent 看这一屏 + 背景点击层', () => {
    const t = info();
    const html = renderToStaticMarkup(
      <TerminalMirrorOverlay
        controller={controller({
          terminals: [t],
          activeTerminalId: t.terminalId,
          activeTerminal: t,
        })}
        onAskAgent={onAskAgent}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('data-testid="terminal-mirror-overlay"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('data-testid="terminal-mirror-overlay-host"');
    expect(html).toContain('data-testid="terminal-mirror-overlay-backdrop"');
    expect(html).toContain('data-testid="terminal-mirror-overlay-close"');
    expect(html).toContain('data-testid="terminal-mirror-overlay-toggle"');
    expect(html).toContain('>接管</button>');
    expect(html).toContain('data-testid="terminal-mirror-overlay-ask"');
    expect(html).toContain('终端镜像 · 放大');
    expect(html).toContain('输出继续实时更新');
  });

  it('已接管 → 按钮变「交还」+ 尺寸角标带「已接管」', () => {
    const t = info({ owner: 'user' });
    const html = renderToStaticMarkup(
      <TerminalMirrorOverlay
        controller={controller({
          terminals: [t],
          activeTerminalId: t.terminalId,
          activeTerminal: t,
          attached: true,
        })}
        onAskAgent={onAskAgent}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('>交还</button>');
    expect(html).toContain('已接管');
  });
});
