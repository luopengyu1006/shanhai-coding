// SPEC §7.8 + §19 M3-16 — 记忆设置面板（v1.87 增强）
//   顶部：记忆注入开关（受控，瞬时回写 settings.json）
//   中部：当前数据概览（pinned/active/candidate/archived 计数）
//   列表：复用 MemoryPanel 组件，候选/活跃/归档/全部 Tab + 搜索 + 过滤
//   底部：「清库存」按钮（archiveStale，调用即把低质候选一次性归档）
//
//  不引入 store —— panel 内部 useState + useEffect + window.shanhai.invoke，
//  与 mcp-settings-panel 的「store + reducer + hook」范式不同（mcp 数据是 nested
//  + 多操作 + 长列表，记忆这里只读为主，开关/清库存瞬时即用 useState 即可）。
//  副作用全在调用 IPC 处显式 await；失败以 userMessage 文本展示，不抛。

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { MemoryPanel, type MemoryEntryView, type MemoryLayer, type MemoryStatus } from '../components/memory/MemoryPanel.tsx';
import { createWindowBridge, type ShanhaiApi } from '../ipc/bridge.ts';

// ── IPC channel 集中常量（与 desktop 主进程 handler 一致）──
const CH_LIST = 'shanhai.memorySettings.list' as const;
const CH_SET_INJECTION = 'shanhai.memorySettings.setInjection' as const;
const CH_ARCHIVE_STALE = 'shanhai.memorySettings.archiveStale' as const;

// ── list 接口的回包（与 memory-settings-handler.ts 的 MemoryListResult 对应）──
export interface MemoryListResult {
  entries: MemoryEntryView[];
  totalActive: number;
  totalCandidate: number;
  totalPinned: number;
  totalArchived: number;
  injectionEnabled: boolean;
}

export interface MemorySettingsPanelProps {
  /** 是否展示（无 api 时退化到空态） */
  visible: boolean;
}

export function MemorySettingsPanel({ visible }: MemorySettingsPanelProps): ReactNode | null {
  // §7.8：panel 自取 IPC bridge（与 mcp-settings-panel 的「store + reducer」范式不同，
  //   记忆只读为主 + 瞬时开关，不需要 store；直接走 window.shanhai.invoke 即可）。
  //   shanhai.memorySettings.* 三个 channel 不在 IPC_WHITELIST 里、IpcRouter 不会注册，
  //   直接由 desktop 主进程 ipcMain.handle 处理（见 packages/desktop/src/main/main.ts）。
  const api: ShanhaiApi | null = createWindowBridge();

  const [entries, setEntries] = useState<MemoryEntryView[]>([]);
  const [injectionEnabled, setInjectionEnabled] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<MemoryStatus | 'all'>('all');
  const [search, setSearch] = useState<string>('');
  const [layerFilter, setLayerFilter] = useState<MemoryLayer | 'all'>('all');
  // 最近一次 archiveStale 的归档数（用户反馈）
  const [archiveHint, setArchiveHint] = useState<string | null>(null);

  const refresh = useCallback(async (): Promise<void> => {
    if (!api) return;
    setBusy(true);
    setError(null);
    try {
      const env = await api.invoke(
        CH_LIST,
        {},
        `mem-refresh-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      );
      if (!env.ok) {
        setError(env.error?.userMessage ?? '读取记忆失败');
        return;
      }
      const result = env.result as MemoryListResult;
      setEntries(result.entries ?? []);
      setInjectionEnabled(Boolean(result.injectionEnabled));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [api]);

  useEffect(() => {
    if (visible) void refresh();
  }, [visible, refresh]);

  const onToggleInjection = useCallback(
    async (next: boolean): Promise<void> => {
      if (!api) return;
      setBusy(true);
      setError(null);
      try {
        const env = await api.invoke(
          CH_SET_INJECTION,
          { enabled: next },
          `mem-set-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        );
        if (!env.ok) {
          setError(env.error?.userMessage ?? '设置失败');
          return;
        }
        setInjectionEnabled(next);
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setBusy(false);
      }
    },
    [api],
  );

  const onArchiveStale = useCallback(async (): Promise<void> => {
    if (!api) return;
    setBusy(true);
    setError(null);
    try {
      const env = await api.invoke(
        CH_ARCHIVE_STALE,
        {},
        `mem-arc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      );
      if (!env.ok) {
        setError(env.error?.userMessage ?? '清库存失败');
        return;
      }
      const out = env.result as { archived: number };
      setArchiveHint(`已归档 ${out.archived} 条低质候选`);
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [api, refresh]);

  const counts = useMemo(() => {
    const c = { pinned: 0, active: 0, candidate: 0, archived: 0, rejected: 0 } as Record<
      MemoryStatus,
      number
    >;
    for (const e of entries) c[e.status] = (c[e.status] ?? 0) + 1;
    return c;
  }, [entries]);

  if (!visible) {
    return <p className="empty">记忆域未启用（需先注入 IPC bridge）</p>;
  }

  return (
    <section className="memory-settings" data-testid="zh-memory-settings">
      <header className="memory-settings-head">
        <h3>记忆 · Memory</h3>
      </header>

      {/* 注入开关 */}
      <div className="memory-settings-toggle-row" data-testid="zh-memory-toggle-row">
        <label className="memory-settings-toggle">
          <input
            type="checkbox"
            data-testid="zh-memory-injection-toggle"
            checked={injectionEnabled}
            disabled={busy}
            onChange={(e) => void onToggleInjection(e.currentTarget.checked)}
          />
          <span className="memory-settings-toggle-label">
            <strong>注入到 LLM system prompt</strong>
            <small>
              关闭时模型看不到任何长期记忆（默认）。开启后，与你当前问题相关的记忆（pinned 永远注入）会出现在 messages 尾部。
            </small>
          </span>
        </label>
      </div>

      {/* 统计 */}
      <div className="memory-settings-stats" data-testid="zh-memory-stats">
        <span>置顶 <b>{counts.pinned}</b></span>
        <span>生效 <b>{counts.active}</b></span>
        <span>候选 <b>{counts.candidate}</b></span>
        <span>归档 <b>{counts.archived}</b></span>
        <span>拒绝 <b>{counts.rejected}</b></span>
        <button
          type="button"
          data-testid="zh-memory-refresh"
          onClick={() => void refresh()}
          disabled={busy}
        >
          刷新
        </button>
        <button
          type="button"
          data-testid="zh-memory-archive-stale"
          onClick={() => void onArchiveStale()}
          disabled={busy}
          title="把 hit_count=0 且内容 < 16 字符的候选一次性归档"
        >
          清库存
        </button>
      </div>

      {archiveHint ? (
        <p className="memory-settings-hint" data-testid="zh-memory-archive-hint">
          {archiveHint}
        </p>
      ) : null}
      {error ? (
        <p className="memory-settings-error" data-testid="zh-memory-error" role="alert">
          {error}
        </p>
      ) : null}

      {/* 列表：复用 MemoryPanel（read-only 模式：行内 promote/reject/archive/pin/remove 暂未接 IPC，
          本期只展示 + 刷新 + 清库存；行内操作后续 PR 补。by design：现阶段 list IPC 只读） */}
      <MemoryPanel
        visible
        entries={entries}
        tab={tab}
        search={search}
        layerFilter={layerFilter}
        onTabChange={setTab}
        onSearchChange={setSearch}
        onLayerFilterChange={setLayerFilter}
        onPromote={() => undefined}
        onReject={() => undefined}
        onArchive={() => undefined}
        onPin={() => undefined}
        onRemove={() => undefined}
        onClose={() => undefined}
      />
    </section>
  );
}
