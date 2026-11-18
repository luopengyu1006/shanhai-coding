// useTerminalXterm（xterm 实体生命周期）— ADR-0094
//
//  从 TerminalMirrorPanel 抽出的可复用 hook：主面板与放大浮层各持有**独立的
//  xterm 实例**（一个实例只能 open 到一个 DOM），都通过 controller 的同一份
//  输出流并行实时更新 —— onOutputChunk 是多订阅 emitter、controller 是单例，
//  两实例各自订阅即可（与浏览器浮层复用同一份 frame 同型）。
//
//  - 实体：activeId 变化 → 惰性动态 import xterm + fit → 创建实例 open 到 hostRef
//    → fetchSnapshot 补齐历史（重挂载 / 切换不丢内容）→ 订阅原始输出流 → fit。
//  - 接管：attached 时 focus + onData 键盘写回 stdin + 窗口 resize 同步 PTY 列行
//    （vim / htop 类 TUI 不花屏）。activeId / xtermReady 进 deps 防静默失效。
//  - 测试：node 环境 renderToStaticMarkup 不跑 effects → 惰性 import 不触发，
//    组件模块零 xterm 依赖（同 TerminalMirrorPanel 既有约定）。
//
// 惰性动态 import 的根因（既有）：@xterm/addon-fit 的 UMD 头访问 self，node 测试
//  环境无 self，顶层静态 import 直接炸；生产环境 vite 正常 code-split。

import type { TerminalOutputEventPayload } from '@shanhai/contracts';
import { type RefObject, useEffect, useRef, useState } from 'react';
import type { TerminalMirrorController } from './useTerminalMirror.ts';

export interface TerminalXtermHost {
  /** 挂载点 ref —— 调用方把它绑到自己的 host <div>（面板固定高 / 浮层撑满） */
  hostRef: RefObject<HTMLDivElement>;
  /** 实体异步加载完成标志（接管键盘等依赖实体存在） */
  xtermReady: boolean;
}

// xterm 实例与 fit addon 的最小类型面（实体惰性动态 import 后赋值，避免顶层依赖）
interface XtermInstance {
  write(data: string): void;
  dispose(): void;
  focus(): void;
  onData(cb: (data: string) => void): { dispose(): void };
  readonly cols: number;
  readonly rows: number;
}

interface FitInstance {
  fit(): void;
}

export function useTerminalXterm(
  controller: TerminalMirrorController,
  activeId: string | null,
): TerminalXtermHost {
  const hostRef = useRef<HTMLDivElement>(null);
  const xtermRef = useRef<XtermInstance | null>(null);
  const fitRef = useRef<FitInstance | null>(null);
  const [xtermReady, setXtermReady] = useState(false);

  // 实体生命周期：active 终端切换 → 异步加载实体 + 重建实例 + snapshot 补齐 + 输出订阅。
  //   controller 的 fetchSnapshot / onOutput 是稳定函数属性，订阅语义由 activeId
  //   （终端切换）决定；把属性逐一进 deps 会让每次 render 重建 xterm。
  useEffect(() => {
    if (activeId === null || !hostRef.current) return;
    let disposed = false;
    let off: (() => void) | null = null;
    void (async () => {
      const [{ Terminal: TerminalCtor }, { FitAddon: FitAddonCtor }] = await Promise.all([
        import('@xterm/xterm'),
        import('@xterm/addon-fit'),
      ]);
      if (disposed || !hostRef.current) return;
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
        /* 宿主宽度 / 高度为 0 时 fit 抛错可忽略 */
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
    if (!xtermReady) return;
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
    // attach 时把宿主尺寸同步给 PTY（列行一致，vim / htop 类 TUI 才不花屏）
    controller.resize(term.cols, term.rows);
    return () => {
      disposer.dispose();
      window.removeEventListener('resize', onWindowResize);
    };
  }, [controller, activeId, controller.attached, xtermReady]);

  return { hostRef, xtermReady };
}
