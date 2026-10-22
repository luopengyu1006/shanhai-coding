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

import type { ReactNode } from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  type MemoryEntryView,
  type MemoryLayer,
  MemoryPanel,
  type MemoryStatus,
} from '../components/memory/MemoryPanel.tsx';
import { createWindowBridge, type ShanhaiApi } from '../ipc/bridge.ts';

// ── IPC channel 集中常量（与 desktop 主进程 handler 一致）──
const CH_LIST = 'shanhai.memorySettings.list' as const;
const CH_PURGE_ALL = 'shanhai.memorySettings.purgeAll' as const;
const CH_SET_INJECTION = 'shanhai.memorySettings.setInjection' as const;
const _CH_ARCHIVE_STALE = 'shanhai.memorySettings.archiveStale' as const;
// P3：价值闭环
const CH_FEEDBACK = 'shanhai.memorySettings.feedback' as const;
const CH_WHY = 'shanhai.memorySettings.why' as const;
// P4：编辑 / 删除 / 待确认 / 固化 / 提案 / Pack
const CH_UPDATE = 'shanhai.memorySettings.update' as const;
const CH_REMOVE = 'shanhai.memorySettings.remove' as const;
const CH_REVIEW_QUEUE = 'shanhai.memorySettings.reviewQueue' as const;
const CH_RESOLVE_REVIEW = 'shanhai.memorySettings.resolveReview' as const;
const CH_CONSOLIDATE = 'shanhai.memorySettings.consolidate' as const;
const CH_AGENTS_PROPOSAL = 'shanhai.memorySettings.agentsProposal' as const;
const CH_PACK_PREVIEW = 'shanhai.memorySettings.packPreview' as const;
const CH_PACK_REFRESH = 'shanhai.memorySettings.packRefresh' as const;
const CH_PACK_VERSIONS = 'shanhai.memorySettings.packVersions' as const;
const CH_PACK_ROLLBACK = 'shanhai.memorySettings.packRollback' as const;

export interface MemoryReviewItemView {
  id: string;
  kind: string;
  reason: string;
  entryIds: string[];
  suggestedAction: string;
  summary: string;
  status: string;
  createdAt: string;
}

export interface MemoryPackView {
  id: string;
  version: number;
  contentHash: string;
  tokens: number;
  entryCount: number;
  status: string;
  publishedAt: string;
  renderedText: string;
  pinned: boolean;
}

export interface MemoryConsolidationView {
  dryRun: boolean;
  clusters: number;
  merged: number;
  conflicted: number;
  reviewQueued: number;
  archived: number;
  canonicalIds: string[];
  proposals: Array<{ kind: string; support: number; markdown: string }>;
}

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

  // §Settings-redesign（v1.91+）：区分刷新 vs 清库存的忙碌态，让「清库存」
  //   按钮反馈更明显 —— 点击后立刻看到 disabled + 文案变化（"清库存" → "归档中..."），
  //   避免 IPC 太快用户以为没点中。
  const [archiveBusy, setArchiveBusy] = useState<boolean>(false);
  // 上次清库存的归档数；null = 还没操作过；非 null = 上次跑过（即便 0 也归过一遍）
  const [lastArchive, setLastArchive] = useState<number | null>(null);
  // P3：每条记忆的「为什么注入」解释（点击后展开）
  const [whyById, setWhyById] = useState<Record<string, string>>({});
  // P4：待确认队列 / 固化报告 / 提案 / Pack
  const [reviews, setReviews] = useState<MemoryReviewItemView[]>([]);
  const [consolidation, setConsolidation] = useState<MemoryConsolidationView | null>(null);
  const [proposal, setProposal] = useState<string>('');
  const [pack, setPack] = useState<MemoryPackView | null>(null);
  const [packs, setPacks] = useState<MemoryPackView[]>([]);
  const [packBusy, setPackBusy] = useState<boolean>(false);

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

  const loadReviews = useCallback(async (): Promise<void> => {
    if (!api) return;
    try {
      const env = await api.invoke(
        CH_REVIEW_QUEUE,
        {},
        `mem-review-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      );
      if (!env.ok) return;
      const out = env.result as { items?: MemoryReviewItemView[] };
      setReviews(out.items ?? []);
    } catch {
      // 待确认队列是增强项，读取失败不阻断面板
    }
  }, [api]);

  useEffect(() => {
    if (visible) void refresh();
    if (visible) void loadReviews();
  }, [visible, refresh, loadReviews]);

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

  // P3：点赞 / 点踩 → 写入 memory_outcome 并刷新 utility
  const onFeedback = useCallback(
    async (id: string, signal: 'useful' | 'not_useful'): Promise<void> => {
      if (!api) return;
      setError(null);
      try {
        const env = await api.invoke(
          CH_FEEDBACK,
          { id, signal },
          `mem-feedback-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        );
        if (!env.ok) {
          setError(env.error?.userMessage ?? '反馈失败');
          return;
        }
        await refresh();
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [api, refresh],
  );

  // P3：为什么注入 → 最近一次曝光（rank / 通道贡献 / 是否真的注入）
  const onWhy = useCallback(
    async (id: string): Promise<void> => {
      if (!api) return;
      setError(null);
      try {
        const env = await api.invoke(
          CH_WHY,
          { id },
          `mem-why-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        );
        if (!env.ok) {
          setError(env.error?.userMessage ?? '读取曝光记录失败');
          return;
        }
        const out = env.result as {
          exposures?: Array<{
            injected: boolean;
            rank: number;
            score: number;
            createdAt: string;
            channels: { fts: number; vector: number; prior: number };
          }>;
        };
        const first = out.exposures?.[0];
        const text = first
          ? `上次${first.injected ? '注入' : '影子召回'}：rank ${first.rank} · 分数 ${first.score.toFixed(
              3,
            )} · 通道 fts ${first.channels.fts.toFixed(2)} / vector ${first.channels.vector.toFixed(
              2,
            )} / prior ${first.channels.prior.toFixed(2)} · ${first.createdAt}`
          : '还没有曝光记录（可能从未被召回，或记忆注入尚未开启）';
        setWhyById((prev) => ({ ...prev, [id]: text }));
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [api],
  );

  // P4：编辑 / 删除
  const onEdit = useCallback(
    async (id: string, content: string): Promise<void> => {
      if (!api) return;
      setError(null);
      try {
        const env = await api.invoke(
          CH_UPDATE,
          { id, patch: { content } },
          `mem-update-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        );
        if (!env.ok) {
          setError(env.error?.userMessage ?? '保存失败');
          return;
        }
        await refresh();
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [api, refresh],
  );

  const onDelete = useCallback(
    async (id: string): Promise<void> => {
      if (!api) return;
      setError(null);
      try {
        const env = await api.invoke(
          CH_REMOVE,
          { id },
          `mem-remove-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        );
        if (!env.ok) {
          setError(env.error?.userMessage ?? '删除失败');
          return;
        }
        await refresh();
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [api, refresh],
  );

  // P4：待确认队列裁决
  const onResolveReview = useCallback(
    async (id: string, action: string): Promise<void> => {
      if (!api) return;
      setError(null);
      try {
        const env = await api.invoke(
          CH_RESOLVE_REVIEW,
          { id, action },
          `mem-resolve-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        );
        if (!env.ok) {
          setError(env.error?.userMessage ?? '裁决失败');
          return;
        }
        await Promise.all([refresh(), loadReviews()]);
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [api, refresh, loadReviews],
  );

  // P4：固化（dryRun 默认 true；用户再点「执行」才落库）
  const onConsolidate = useCallback(
    async (dryRun: boolean): Promise<void> => {
      if (!api) return;
      setError(null);
      try {
        const env = await api.invoke(
          CH_CONSOLIDATE,
          { dryRun },
          `mem-consolidate-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        );
        if (!env.ok) {
          setError(env.error?.userMessage ?? '固化失败');
          return;
        }
        setConsolidation(env.result as MemoryConsolidationView);
        await Promise.all([refresh(), loadReviews()]);
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [api, refresh, loadReviews],
  );

  const onProposal = useCallback(async (): Promise<void> => {
    if (!api) return;
    setError(null);
    try {
      const env = await api.invoke(
        CH_AGENTS_PROPOSAL,
        {},
        `mem-agents-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      );
      if (!env.ok) {
        setError(env.error?.userMessage ?? '生成提案失败');
        return;
      }
      const out = env.result as { markdown?: string };
      setProposal(out.markdown ?? '');
    } catch (e) {
      setError((e as Error).message);
    }
  }, [api]);

  // P4：Pack 预览 / 刷新 / 版本 / 回滚
  const onPack = useCallback(
    async (
      action: 'preview' | 'refresh' | 'versions' | 'rollback',
      version?: number,
    ): Promise<void> => {
      if (!api) return;
      setPackBusy(true);
      setError(null);
      const channel =
        action === 'preview'
          ? CH_PACK_PREVIEW
          : action === 'refresh'
            ? CH_PACK_REFRESH
            : action === 'versions'
              ? CH_PACK_VERSIONS
              : CH_PACK_ROLLBACK;
      try {
        const env = await api.invoke(
          channel,
          action === 'rollback' ? { version } : {},
          `mem-pack-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        );
        if (!env.ok) {
          setError(env.error?.userMessage ?? 'Pack 操作失败');
          return;
        }
        const out = env.result as { pack?: MemoryPackView | null; packs?: MemoryPackView[] };
        if (action === 'versions') {
          setPacks(out.packs ?? []);
        } else {
          setPack(out.pack ?? null);
        }
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setPackBusy(false);
      }
    },
    [api],
  );

  // §Settings-redesign（v1.91+）：清空全部记忆 → 走 shanhai.memorySettings.purgeAll，
  //   真的从 SQLite + markdown 双写里删掉所有非 rejected 条目，不是归档。
  //   rename 留 onArchiveStale 这个名字为最小破坏；语义切到「硬删」。
  const onArchiveStale = useCallback(async (): Promise<void> => {
    if (!api) return;
    setArchiveBusy(true);
    setError(null);
    try {
      const env = await api.invoke(
        CH_PURGE_ALL,
        {},
        `mem-purge-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      );
      if (!env.ok) {
        setError(env.error?.userMessage ?? '清空失败');
        return;
      }
      const out = env.result as { removed: number };
      // §Settings-redesign：无论删除多少都记录 lastArchive —— 0 也算一次操作
      setLastArchive(out.removed);
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setArchiveBusy(false);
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

      {/* ── 分区 1：注入开关（settings 控件） ─────────────── */}
      <section className="memory-settings-section" aria-label="注入开关">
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
                关闭时模型看不到任何长期记忆（默认）。开启后，与你当前问题相关的记忆（pinned
                永远注入）会出现在 messages 尾部。
              </small>
            </span>
          </label>
        </div>
      </section>

      {/* ── 分区 2：数据概览 + 操作 ───────────────────── */}
      <section className="memory-settings-section" aria-label="数据与操作">
        <div className="memory-settings-stats" data-testid="zh-memory-stats">
          <span>
            置顶 <b>{counts.pinned}</b>
          </span>
          <span>
            生效 <b>{counts.active}</b>
          </span>
          <span>
            候选 <b>{counts.candidate}</b>
          </span>
          <span>
            归档 <b>{counts.archived}</b>
          </span>
          <span>
            拒绝 <b>{counts.rejected}</b>
          </span>
          <button
            type="button"
            data-testid="zh-memory-refresh"
            onClick={() => void refresh()}
            disabled={busy || archiveBusy}
          >
            刷新
          </button>
          {/* §Settings-redesign（v1.91+）：点击真的清空所有记忆（hard delete，不是归档）。
                路径：UI → shanhai.memorySettings.purgeAll IPC → memoryService.purgeAll() →
                对所有非 rejected 条目走 store.remove + markdown 双写同步删。 */}
          <button
            type="button"
            data-testid="zh-memory-archive-stale"
            onClick={() => void onArchiveStale()}
            disabled={busy || archiveBusy}
            title="硬删所有候选 / 生效 / 置顶 / 归档 的记忆条目（rejected 保留）；不可撤销，请确认"
          >
            {archiveBusy ? '清空中...' : '清空所有记忆'}
          </button>
        </div>

        {/* 操作结果 —— 「上次清空删除 X 条」持续可见，区别于"刚操作但什么都没干"的歧义 */}
        <div className="memory-settings-feedback">
          {lastArchive !== null ? (
            <p
              className={
                lastArchive > 0
                  ? 'memory-settings-hint memory-settings-hint--ok'
                  : 'memory-settings-hint'
              }
              data-testid="zh-memory-archive-hint"
            >
              上次清空：硬删 <b>{lastArchive}</b> 条记忆（rejected 已保留）
            </p>
          ) : null}
          {error ? (
            <p className="memory-settings-error" data-testid="zh-memory-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      </section>

      {/* ── 分区 3：固化 / 待确认队列 / AGENTS 提案（P4） ───────────── */}
      <section className="memory-settings-section" aria-label="记忆固化">
        <div className="memory-settings-stats">
          <button
            type="button"
            data-testid="zh-memory-consolidate-dry"
            onClick={() => void onConsolidate(true)}
            disabled={busy || archiveBusy}
            title="只预览会合并/裁决哪些记忆，不写入"
          >
            整理预览
          </button>
          <button
            type="button"
            data-testid="zh-memory-consolidate-run"
            onClick={() => void onConsolidate(false)}
            disabled={busy || archiveBusy}
            title="合并相似记忆、裁决冲突、归档被合并条目（可回滚）"
          >
            整理并写入
          </button>
          <button
            type="button"
            data-testid="zh-memory-agents-proposal"
            onClick={() => void onProposal()}
            disabled={busy}
            title="根据项目级记忆生成 AGENTS.md 提案；不会自动修改仓库文件"
          >
            生成 AGENTS.md 提案
          </button>
        </div>
        {consolidation ? (
          <p className="memory-settings-hint" data-testid="zh-memory-consolidate-report">
            {consolidation.dryRun ? '预览' : '已写入'}：簇 {consolidation.clusters} · 合并{' '}
            {consolidation.merged} · 冲突 {consolidation.conflicted} · 待确认{' '}
            {consolidation.reviewQueued} · 归档 {consolidation.archived}
          </p>
        ) : null}
        {reviews.length > 0 ? (
          <div className="memory-review-queue">
            <h4>待确认（{reviews.length}）</h4>
            <ul>
              {reviews.map((r) => (
                <li key={r.id}>
                  <p>{r.summary}</p>
                  <div className="memory-edit-actions">
                    <button type="button" onClick={() => void onResolveReview(r.id, 'keep_a')}>
                      保留 A
                    </button>
                    <button type="button" onClick={() => void onResolveReview(r.id, 'keep_b')}>
                      保留 B
                    </button>
                    <button type="button" onClick={() => void onResolveReview(r.id, 'merge')}>
                      都保留
                    </button>
                    <button
                      type="button"
                      className="danger"
                      onClick={() => void onResolveReview(r.id, 'discard')}
                    >
                      都归档
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {proposal ? (
          <details className="memory-agents-proposal">
            <summary>AGENTS.md 提案（只读）</summary>
            <pre>{proposal}</pre>
          </details>
        ) : null}
      </section>

      {/* ── 分区 4：Stable Pack 预览 / 刷新 / 回滚（P4） ───────────── */}
      <section className="memory-settings-section" aria-label="稳定记忆包">
        <div className="memory-settings-stats">
          <button
            type="button"
            data-testid="zh-memory-pack-preview"
            onClick={() => void onPack('preview')}
            disabled={packBusy}
            title="预览下一次发布会写进缓存前缀的内容（不落库）"
          >
            预览 Pack
          </button>
          <button
            type="button"
            data-testid="zh-memory-pack-refresh"
            onClick={() => void onPack('refresh')}
            disabled={packBusy}
            title="立即重新编译并发布 Pack（忽略 delta 门槛）"
          >
            {packBusy ? '处理中...' : '刷新 Pack'}
          </button>
          <button
            type="button"
            data-testid="zh-memory-pack-versions"
            onClick={() => void onPack('versions')}
            disabled={packBusy}
          >
            历史版本
          </button>
        </div>
        {pack ? (
          <div className="memory-pack-preview" data-testid="zh-memory-pack-preview-result">
            <p className="memory-settings-hint">
              v{pack.version} · {pack.entryCount} 条 · {pack.tokens} tokens · {pack.status} ·{' '}
              {pack.contentHash.slice(0, 8)}
              {pack.pinned ? ' · 已锁定（点「刷新 Pack」恢复自动发布）' : ''}
            </p>
            <details>
              <summary>查看渲染内容</summary>
              <pre>{pack.renderedText}</pre>
            </details>
          </div>
        ) : null}
        {packs.length > 0 ? (
          <ul className="memory-pack-versions">
            {packs.map((p) => (
              <li key={p.id}>
                <span>
                  v{p.version} · {p.entryCount} 条 · {p.tokens} tokens · {p.status}
                </span>
                {p.status === 'published' ? null : (
                  <button
                    type="button"
                    onClick={() => void onPack('rollback', p.version)}
                    disabled={packBusy}
                    title="把这个历史版本重新设为当前 Pack（下一次 run 生效）"
                  >
                    回滚到此版本
                  </button>
                )}
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      {/* ── 分区 5：记忆条目列表（compact 嵌入，去掉外层 header 与行内按钮） ─ */}
      <section
        className="memory-settings-section memory-settings-section--list"
        aria-label="条目列表"
      >
        <MemoryPanel
          visible
          compact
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
          onFeedback={(id, signal) => void onFeedback(id, signal)}
          onWhy={(id) => void onWhy(id)}
          whyById={whyById}
          onEdit={(id, content) => void onEdit(id, content)}
          onDelete={(id) => void onDelete(id)}
        />
      </section>
    </section>
  );
}
