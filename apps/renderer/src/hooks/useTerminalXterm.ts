// useTerminalXterm（xterm 实体生命周期）— ADR-0094
//
//  从 TerminalMirrorPanel 抽出的可复用 hook：主面板与放大浮层各持有**独立的
//  xterm 实例**（一个实例只能 open 到一个 DOM），都通过 controller 的同一份
//  输出流并行实时更新 —— onOutputChunk 是多订阅 emitter、controller 是单例，
//  两实例各自订阅即可（与浏览器浮层复用同一份 frame 同型）。
//
//  尺寸权威唯一化（2026-11-19 闪烁/错乱根因修复）：
//    * PTY 只有一组 (cols, rows)，两个尺寸不同的视口若都向它同步 resize，
//      会互踩互搏 —— 远端 TUI 每次 SIGWINCH 全屏重绘，肉眼即「一闪一闪 +
//      排版错乱」。ownsResize=true 的实例（浮层打开时=浮层，否则=面板）是
//      唯一权威：只有它 fit→resize 同步 PTY、挂载即同步（未接管也对齐显示
//      宽度）、响应窗口 resize、接管时 focus + 键盘写回。非权威实例仅持续
//      write 显示。浮层关闭 → 面板重新成为权威 → resize 回面板尺寸。
//    * 接管键盘（onData）只从聚焦实例触发；focus 收敛到权威实例，避免
//      面板在浮层背后抢焦点（键盘写进看不见的实例）。
//
//  deps 稳定化（同根因）：controller 对象每次渲染都是新引用（useTerminalMirror
//    未 memo 返回值），若把 controller 整体放进 deps，任何一次 re-render 都会
//    cleanup+重建 xterm → setXtermReady 再触发渲染 → 自激重建循环（放大浮层
//    里肉眼可见的全量重刷闪烁）。因此 deps 只用 hook 的**稳定函数引用**
//    （fetchSnapshot / onOutputChunk / writeInput / resize 均为 useCallback 产物）
//    + activeId / attached / xtermReady / ownsResize。
//
//  惰性动态 import 的根因（既有）：@xterm/addon-fit 的 UMD 头访问 self，node 测试
//    环境无 self，顶层静态 import 直接炸；生产环境 vite 正常 code-split。
//  测试：renderToStaticMarkup 不跑 effects → 惰性 import 不触发，组件模块零 xterm 依赖。

import type { TerminalOutputEventPayload } from '@shanhai/contracts';
import { type RefObject, useEffect, useRef, useState } from 'react';
import type { TerminalMirrorController } from './useTerminalMirror.ts';

export interface TerminalXtermHost {
  /** 挂载点 ref —— 调用方把它绑到自己的 host <div>（面板固定高 / 浮层撑满） */
  hostRef: RefObject<HTMLDivElement>;
  /** 实体异步加载完成标志（尺寸同步 / 接管键盘依赖实体存在） */
  xtermReady: boolean;
}

export interface UseTerminalXtermOptions {
  /**
   * 本实例是否是 PTY 尺寸权威（浮层打开时浮层为权威，关闭后面板为权威）。
   * 非权威实例：持续渲染输出流，但不 fit→resize 同步、不响应窗口 resize、
   * 不 focus / 不接管键盘 —— 保证 PTY 尺寸与焦点唯一，杜绝双视口互踩。
   */
  ownsResize: boolean;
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
  opts: UseTerminalXtermOptions,
): TerminalXtermHost {
  const hostRef = useRef<HTMLDivElement>(null);
  const xtermRef = useRef<XtermInstance | null>(null);
  const fitRef = useRef<FitInstance | null>(null);
  const [xtermReady, setXtermReady] = useState(false);
  const ownsResize = opts.ownsResize;

  // 稳定函数引用（useCallback 产物，跨渲染不变；controller 对象本身每渲染是新引用，
  //   绝不能整体进 deps —— 见头注释「deps 稳定化」）
  const fetchSnapshot = controller.fetchSnapshot;
  const onOutputChunk = controller.onOutputChunk;
  const writeInput = controller.writeInput;
  const resize = controller.resize;
  const attached = controller.attached;

  // 实体生命周期：active 终端切换 → 异步加载实体 + 重建实例 + snapshot 补齐 + 输出订阅。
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
        // 5000 行（2026-11-19「历史消失」修复）：浮层/面板重连快照最多补 512KB
        //   清洗历史（约数千行），2000 行 scrollback 会把它顶掉大半 —— 调大让
        //   补全的历史真正可回看（面板/浮层两实例同受益）
        scrollback: 5000,
        theme: { background: '#0b0c10' },
      });
      const fit = new FitAddonCtor();
      term.loadAddon(fit);
      term.open(hostRef.current);
      xtermRef.current = term;
      fitRef.current = fit;
      setXtermReady(true);
      // 初始同步：重挂载 / 切换终端时重建内容（清洗文本，丢颜色但内容完整）
      void fetchSnapshot(activeId).then((data) => {
        if (data !== null && xtermRef.current === term) term.write(data);
      });
      // 原始输出流订阅（含 ANSI）
      off = onOutputChunk((e: TerminalOutputEventPayload) => {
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
    // deps：稳定函数引用 + activeId —— 不含 controller 对象（见头注释）
  }, [fetchSnapshot, onOutputChunk, activeId]);

  // 尺寸权威：fit → 把本实例 cols/rows 同步给 PTY（唯一权威实例；未接管也对齐，
  //   浮层打开 / 关闭切换权威时由 ownsResize 变化触发重跑）。
  useEffect(() => {
    if (!xtermReady || activeId === null || !ownsResize) return;
    const term = xtermRef.current;
    if (term === null) return;
    const syncSize = (): void => {
      try {
        fitRef.current?.fit();
        resize(term.cols, term.rows);
      } catch {
        /* ignore */
      }
    };
    // 成为权威即同步（打开浮层 → 大尺寸；浮层关闭 → 面板尺寸恢复）
    syncSize();
    window.addEventListener('resize', syncSize);
    return () => {
      window.removeEventListener('resize', syncSize);
    };
    // resize 为稳定函数引用（useCallback 产物）
  }, [resize, activeId, xtermReady, ownsResize]);

  // 接管键盘（仅权威实例）：focus + onData 写回 stdin。
  //   focus 收敛到权威：浮层打开时面板不 focus，避免键盘写进被 scrim 盖住的实例。
  useEffect(() => {
    if (!xtermReady || activeId === null || !attached || !ownsResize) return;
    const term = xtermRef.current;
    if (term === null) return;
    term.focus();
    const disposer = term.onData((data) => writeInput(data));
    return () => {
      disposer.dispose();
    };
    // writeInput 为稳定函数引用（useCallback 产物；其内部依赖 attached 变化时
    //   attached 已在本 deps 中，行为一致）
  }, [writeInput, attached, activeId, xtermReady, ownsResize]);

  return { hostRef, xtermReady };
}
