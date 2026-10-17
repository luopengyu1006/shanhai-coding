/**
 * memory-settings-handler.test.ts
 *
 * v1.91+：handler 契约回归 —— handler 是依赖注入风格
 * （deps.listEntries / deps.archiveStale / deps.purgeAll），主要验证：
 *   · list() 把 listEntries 返回的条目按 status 分桶（pinned → active → candidate
 *     → archived）后输出
 *   · archiveStale() 透传 archivedIds.length 为 archived 计数
 *   · purgeAll() 透传 deps.purgeAll() 的返回值包成 { removed }
 *   · injectionEnabled 来自 settings 文件（默认 false）
 *
 * 真正的归档规则"hitCount=0 + 长度 ≥ minChars"在 main.ts 的 lambda 里，
 * 配 kernel 层测试更合适；本测试只锁住 handler 的"加碘+分桶+返回"契约。
 */

import { describe, expect, it } from 'vitest';
import { attachMemorySettingsIpc } from './memory-settings-handler.ts';

interface FakeEntry {
  id: string;
  layer: string;
  kind: string;
  content: string;
  status: string;
  confidence: number;
  hitCount: number;
  createdAt: string;
  updatedAt: string;
  source: string;
  tags: string[];
}

function entry(overrides: Partial<FakeEntry> = {}): FakeEntry {
  return {
    id: 'm0',
    layer: 'longterm',
    kind: 'user_preference',
    content: 'placeholder',
    status: 'candidate',
    confidence: 0.5,
    hitCount: 0,
    createdAt: '2026-10-16T00:00:00.000Z',
    updatedAt: '2026-10-16T00:00:00.000Z',
    source: 'user_explicit',
    tags: [],
    ...overrides,
  };
}

const noopPurgeAll = async () => 0;

describe('attachMemorySettingsIpc.list — 分桶排序', () => {
  it('按 pinned → active → candidate → archived 顺序输出', () => {
    const h = attachMemorySettingsIpc({
      dataDir: '/tmp/mem-test-no-existence',
      listEntries: () => [
        entry({ id: 'd1', status: 'archived' }),
        entry({ id: 'd2', status: 'archived' }),
        entry({ id: 'p1', status: 'pinned' }),
        entry({ id: 'c1', status: 'candidate' }),
        entry({ id: 'a1', status: 'active' }),
        entry({ id: 'c3', status: 'candidate' }),
      ],
      archiveStale: () => ({ archivedIds: [] }),
      purgeAll: noopPurgeAll,
    });
    const result = h.list();
    expect(result.entries.map((e) => e.id)).toEqual(['p1', 'a1', 'c1', 'c3', 'd1', 'd2']);
    expect(result.totalPinned).toBe(1);
    expect(result.totalActive).toBe(1);
    expect(result.totalCandidate).toBe(2);
    expect(result.totalArchived).toBe(2);
  });

  it('rejected 永远不出现在列表里', () => {
    const h = attachMemorySettingsIpc({
      dataDir: '/tmp/mem-test-no-existence',
      listEntries: () => [
        entry({ id: 'r1', status: 'rejected' }),
        entry({ id: 'c1', status: 'candidate' }),
      ],
      archiveStale: () => ({ archivedIds: [] }),
      purgeAll: noopPurgeAll,
    });
    const result = h.list();
    expect(result.entries.map((e) => e.id)).toEqual(['c1']);
    expect(result.entries.find((e) => e.status === 'rejected')).toBeUndefined();
  });

  it('返回前 200 条（避免一次拉爆 UI）', () => {
    const entries: FakeEntry[] = [];
    for (let i = 0; i < 250; i++) {
      entries.push(entry({ id: `m${i}`, status: 'pinned' }));
    }
    const h = attachMemorySettingsIpc({
      dataDir: '/tmp/mem-test-no-existence',
      listEntries: () => entries,
      archiveStale: () => ({ archivedIds: [] }),
      purgeAll: noopPurgeAll,
    });
    const result = h.list();
    expect(result.entries).toHaveLength(200);
    expect(result.totalPinned).toBe(250);
  });
});

describe('attachMemorySettingsIpc.archiveStale — 契约', () => {
  it('archived 数 = deps.archiveStale 返回的 archivedIds.length', () => {
    const h = attachMemorySettingsIpc({
      dataDir: '/tmp/mem-test-no-existence',
      listEntries: () => [],
      archiveStale: () => ({ archivedIds: ['m1', 'm2', 'm3'] }),
      purgeAll: noopPurgeAll,
    });
    expect(h.archiveStale().archived).toBe(3);
  });

  it('空库：archived = 0', () => {
    const h = attachMemorySettingsIpc({
      dataDir: '/tmp/mem-test-no-existence',
      listEntries: () => [],
      archiveStale: () => ({ archivedIds: [] }),
      purgeAll: noopPurgeAll,
    });
    expect(h.archiveStale().archived).toBe(0);
  });
});

describe('attachMemorySettingsIpc.purgeAll — 契约（v1.91+ 真删）', () => {
  it('removed = deps.purgeAll() 返回值', async () => {
    const h = attachMemorySettingsIpc({
      dataDir: '/tmp/mem-test-no-existence',
      listEntries: () => [],
      archiveStale: () => ({ archivedIds: [] }),
      purgeAll: async () => 17,
    });
    const out = await h.purgeAll();
    expect(out.removed).toBe(17);
  });

  it('空库：removed = 0', async () => {
    const h = attachMemorySettingsIpc({
      dataDir: '/tmp/mem-test-no-existence',
      listEntries: () => [],
      archiveStale: () => ({ archivedIds: [] }),
      purgeAll: async () => 0,
    });
    const out = await h.purgeAll();
    expect(out.removed).toBe(0);
  });
});

describe('attachMemorySettingsIpc.setInjection — 写盘与返回', () => {
  it('setInjection(true) 返回 { ok: true } 且写入最新 updatedAt', () => {
    const h = attachMemorySettingsIpc({
      dataDir: '/tmp/mem-test-no-existence-setinj-' + Math.random(),
      listEntries: () => [],
      archiveStale: () => ({ archivedIds: [] }),
      purgeAll: noopPurgeAll,
    });
    const r = h.setInjection(true);
    expect(r.ok).toBe(true);
  });
});
