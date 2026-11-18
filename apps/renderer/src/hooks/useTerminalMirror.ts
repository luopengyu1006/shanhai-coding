// useTerminalMirror（终端镜像）renderer 控制器 — ADR-0094
//
//   - 控制：invoke 'shanhai.terminal.control' 窄通道（list / attach / detach /
//     input / resize / kill / snapshot）；与 useBrowserPreview 的 shanhai.browser.preview 同型
//   - 推送：preload 的 onTerminalEvent（shanhai.terminal.event）
//     - output：原始 ANSI 流（含颜色 / 光标序列），面板 xterm.js 直吃
//     - state：终端 alive / exitCode / owner 变化 → 刷新标签与接管态
//   - 显式降级（ADR-0018）：preload 未实现订阅（旧装配 / 浏览器 dev 环境）→
//     supported=false，面板显示「镜像通道不可用」而非假画面
//   - 「让 Agent 看这一屏」：清洗 ring buffer（stripAnsi，24KB 滚动）供快照取尾部；
//     与浏览器帧转图片附件不同，终端快照是文本 —— 更省 token 且无损
//
//   面板隐藏（右栏折叠）时组件卸载，退订即可 —— 终端清单与接管态由
//   TerminalService 真值决定（list 重挂载后重拉），输出流重挂载后走 snapshot 补齐。

import type {
  IpcResponseEnvelope,
  TerminalControlParams,
  TerminalControlResult,
  TerminalEventPayload,
  TerminalOutputEventPayload,
  TerminalSessionInfo,
} from '@shanhai/contracts';
import { stripAnsi, terminalSnapshotTail } from '@shanhai/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createWindowBridge, type ShanhaiApi } from '../ipc/bridge.ts';

export interface TerminalMirrorController {
  /** preload 是否提供终端事件订阅（旧装配 / 浏览器 dev 环境为 false） */
  supported: boolean;
  /** 当前 session 的全部终端（含已退出；面板按 alive 徽标渲染） */
  terminals: readonly TerminalSessionInfo[];
  activeTerminalId: string | null;
  activeTerminal: TerminalSessionInfo | null;
  /** active 终端是否被用户接管（owner=user；接管期间模型 terminal_send 被拒） */
  attached: boolean;
  /** 控制请求在途 */
  busy: boolean;
  error: string | null;
  refresh(): void;
  select(terminalId: string): void;
  attach(): void;
  detach(): void;
  killActive(): void;
  /** 接管期间的键盘写回（xterm.onData → stdin） */
  writeInput(data: string): void;
  resize(cols: number, rows: number): void;
  /** 面板注册原始输出回调（xterm write）；返回退订 */
  onOutputChunk(handler: (e: TerminalOutputEventPayload) => void): () => void;
  /** 面板重挂载 / 切换终端时的初始同步（清洗后的尾部文本，重建 xterm 内容） */
  fetchSnapshot(terminalId: string): Promise<string | null>;
  /** 「让 Agent 看这一屏」：当前终端清洗输出的尾部文本 */
  snapshotText(terminalId: string): string;
}

/** 每终端清洗 ring buffer 上限（快照取尾部，超出滚动丢弃头部）。 */
const SNAPSHOT_RING_CHARS = 24 * 1024;

/**
 * 重连快照补传上限：与服务端清洗 buffer（terminal-service MAX_BUFFER_CHARS=512KB）
 * 对齐 —— 面板/浮层重挂载时重建**完整历史**（而非默认 8000 尾部，放大浮层
 * 「历史消失」根因）。模型「看这一屏」仍走 8000 节流（快照缺省语义）。
 */
const SNAPSHOT_FETCH_MAX_CHARS = 512 * 1024;

function rid(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

export function useTerminalMirror(activeSessionId: string | null): TerminalMirrorController {
  const [api] = useState<ShanhaiApi | null>(() => createWindowBridge());
  const supported = api?.onTerminalEvent !== undefined;
  const [terminals, setTerminals] = useState<readonly TerminalSessionInfo[]>([]);
  const [activeTerminalId, setActiveTerminalId] = useState<string | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  // 每终端清洗 ring buffer（「让 Agent 看这一屏」快照源）
  const ringsRef = useRef(new Map<string, string[]>());
  const outputHandlersRef = useRef(new Set<(e: TerminalOutputEventPayload) => void>());
  // 控制请求序号：慢响应回来时若已有更新的控制请求，丢弃旧结果
  const controlSeq = useRef(0);

  const activeTerminal = terminals.find((t) => t.terminalId === activeTerminalId) ?? null;
  const attached = activeTerminal?.owner === 'user';

  const applyResult = useCallback((result: TerminalControlResult): void => {
    if (result.terminals !== undefined) {
      const next = result.terminals;
      setTerminals(next);
      // 自动选中：当前选择不在清单里（首次 list / 终端被杀）→ 回落到第一个
      setActiveTerminalId((cur) =>
        cur !== null && next.some((t) => t.terminalId === cur)
          ? cur
          : (next[0]?.terminalId ?? null),
      );
    }
  }, []);

  const control = useCallback(
    async (
      params: Omit<TerminalControlParams, 'sessionId'>,
    ): Promise<TerminalControlResult | null> => {
      if (api === null) {
        setError('桌面 IPC 未就绪');
        return null;
      }
      if (activeSessionId === null) {
        return null;
      }
      const seq = ++controlSeq.current;
      setBusy(true);
      try {
        const env = (await api.invoke(
          'shanhai.terminal.control',
          { ...params, sessionId: activeSessionId } satisfies TerminalControlParams,
          rid('terminal'),
        )) as IpcResponseEnvelope<TerminalControlResult>;
        // 旧响应（已有更新的控制请求）：丢弃
        if (seq !== controlSeq.current) return null;
        if (!env.ok || env.result === undefined) {
          setError(
            (env as { error?: { userMessage?: string } }).error?.userMessage ?? '终端控制失败',
          );
          return null;
        }
        setError(null);
        applyResult(env.result);
        return env.result;
      } catch (e) {
        if (seq === controlSeq.current) setError((e as Error).message);
        return null;
      } finally {
        if (seq === controlSeq.current) setBusy(false);
      }
    },
    [api, activeSessionId, applyResult],
  );

  // 拉取清单：session 切换 / 手动刷新时
  const refresh = useCallback((): void => {
    void control({ action: 'list' });
  }, [control]);

  useEffect(() => {
    setTerminals([]);
    setActiveTerminalId(null);
    if (activeSessionId !== null && supported) refresh();
  }, [activeSessionId, refresh, supported]);

  // 推送订阅：output 分发给面板注册的 handler + 喂清洗 ring；state 合并进清单
  useEffect(() => {
    if (!api || api.onTerminalEvent === undefined) return;
    return api.onTerminalEvent((payload: TerminalEventPayload) => {
      if (payload.kind === 'output') {
        if (payload.sessionId !== activeSessionId) return;
        const ring = ringsRef.current.get(payload.terminalId) ?? [];
        ring.push(stripAnsi(payload.data));
        let joined = ring.join('');
        if (joined.length > SNAPSHOT_RING_CHARS) {
          // 超限滚动：压缩成单元素，避免数组随时间无限增长
          joined = joined.slice(-SNAPSHOT_RING_CHARS);
          ring.length = 0;
          ring.push(joined);
        }
        ringsRef.current.set(payload.terminalId, ring);
        for (const h of outputHandlersRef.current) h(payload);
        return;
      }
      // state：更新清单（面板切 session 过滤）
      if (payload.sessionId !== activeSessionId) return;
      setTerminals((prev) => {
        const next = prev.filter((t) => t.terminalId !== payload.terminal.terminalId);
        return [...next, payload.terminal];
      });
    });
  }, [api, activeSessionId]);

  const select = useCallback((terminalId: string): void => {
    setActiveTerminalId(terminalId);
  }, []);

  const attach = useCallback((): void => {
    if (activeTerminalId === null) return;
    void control({ action: 'attach', terminalId: activeTerminalId });
  }, [activeTerminalId, control]);

  const detach = useCallback((): void => {
    if (activeTerminalId === null) return;
    void control({ action: 'detach', terminalId: activeTerminalId });
  }, [activeTerminalId, control]);

  const killActive = useCallback((): void => {
    if (activeTerminalId === null) return;
    void control({ action: 'kill', terminalId: activeTerminalId });
    setActiveTerminalId(null);
  }, [activeTerminalId, control]);

  const writeInput = useCallback(
    (data: string): void => {
      if (activeTerminalId === null || !attached) return;
      void control({ action: 'input', terminalId: activeTerminalId, data });
    },
    [activeTerminalId, attached, control],
  );

  const resize = useCallback(
    (cols: number, rows: number): void => {
      if (activeTerminalId === null || !attached) return;
      void control({ action: 'resize', terminalId: activeTerminalId, cols, rows });
    },
    [activeTerminalId, attached, control],
  );

  const onOutputChunk = useCallback(
    (handler: (e: TerminalOutputEventPayload) => void): (() => void) => {
      outputHandlersRef.current.add(handler);
      return () => {
        outputHandlersRef.current.delete(handler);
      };
    },
    [],
  );

  const fetchSnapshot = useCallback(
    async (terminalId: string): Promise<string | null> => {
      if (api === null || activeSessionId === null) return null;
      const env = (await api.invoke(
        'shanhai.terminal.control',
        {
          action: 'snapshot',
          sessionId: activeSessionId,
          terminalId,
          // 重连重建完整历史（服务端按此截尾部，行首对齐）
          maxChars: SNAPSHOT_FETCH_MAX_CHARS,
        } satisfies TerminalControlParams,
        rid('terminal-snap'),
      )) as IpcResponseEnvelope<TerminalControlResult>;
      if (!env.ok || env.result === undefined) return null;
      return env.result.snapshot?.data ?? null;
    },
    [api, activeSessionId],
  );

  const snapshotText = useCallback((terminalId: string): string => {
    const ring = ringsRef.current.get(terminalId);
    if (ring === undefined || ring.length === 0) return '';
    return terminalSnapshotTail(ring.join(''));
  }, []);

  return {
    supported,
    terminals,
    activeTerminalId,
    activeTerminal,
    attached,
    busy,
    error,
    refresh,
    select,
    attach,
    detach,
    killActive,
    writeInput,
    resize,
    onOutputChunk,
    fetchSnapshot,
    snapshotText,
  };
}
