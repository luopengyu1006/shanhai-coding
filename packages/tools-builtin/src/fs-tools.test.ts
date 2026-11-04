// [PROGRESS §83] / ADR-0065 / §34.4.2 L5.1 — writeFileReadTracker LRU + cleanup 单元测
//
//   覆盖：
//     ① 显式 cleanup：clearReadTracker(sessionId) 真删
//     ② 容量上限：超过 MAX_TRACKER_ENTRIES 触发 LRU 淘汰最旧 25%
//     ③ LRU 命中优先：maxAccess 越大越被保留
//     ④ 跨 session 隔离：sessionA 的 read 不影响 sessionB
//     ⑤ getReadTrackerSize 与 clearReadTracker API 配套
//     ⑥ §19 M5-?：升级为 path→contentHash 追踪后，getReadHash 可查回 hash；
//       多次 markRead 同一 path 时会刷新 hash（覆盖式语义）。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearReadTracker,
  getReadHash,
  getReadState,
  getReadTracker,
  getReadTrackerSize,
  invalidateReadSlices,
  markRead,
} from './fs-tools.ts';

describe('L5.1 · writeFileReadTracker LRU + cleanup', () => {
  let now: number;
  beforeEach(() => {
    // 用 fake timers 控制 Date.now() 精度，让 lastAccess 可预测（按 1ms 步进）
    now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    // 每个 it 后清干净，避免互相影响
    for (const k of [...getReadTracker().keys()]) clearReadTracker(k);
  });

  it('§gate-compaction-fix：invalidateReadSlices 只清 slices，保留 hashes', () => {
    markRead('s1', '/a.ts', 'hash_a', { slice: { offset: 0, limit: 2000 } });
    expect(getReadState('s1', '/a.ts')?.slice).toEqual({ offset: 0, limit: 2000 });

    invalidateReadSlices('s1');

    const st = getReadState('s1', '/a.ts');
    expect(st).toBeDefined();
    // 区间失效 → 压缩后允许重读
    expect(st?.slice).toBeUndefined();
    // hash 保留 → write_file 的 read-first 校验不受影响
    expect(st?.hash).toBe('hash_a');
  });

  it('markRead / getReadHash basic round-trip via getReadTracker', () => {
    markRead('s1', '/a.ts', 'hash_a');
    markRead('s1', '/b.ts', 'hash_b');
    const t = getReadTracker();
    expect(getReadHash('s1', '/a.ts')).toBe('hash_a');
    expect(getReadHash('s1', '/b.ts')).toBe('hash_b');
    expect(t.get('s1')?.lastAccess).toBeGreaterThan(0);
    expect(getReadTrackerSize()).toBe(1);
  });

  it('clearReadTracker removes session entry and returns true on hit, false on miss', () => {
    markRead('s1', '/a.ts', 'h');
    expect(clearReadTracker('s1')).toBe(true);
    expect(getReadTrackerSize()).toBe(0);
    // 二次 clear 返 false（已不存在）
    expect(clearReadTracker('s1')).toBe(false);
  });

  it('cross-session isolation: sessionA markRead does not affect sessionB', () => {
    markRead('sA', '/shared.ts', 'h1');
    markRead('sB', '/other.ts', 'h2');
    expect(getReadHash('sA', '/shared.ts')).toBe('h1');
    expect(getReadHash('sA', '/other.ts')).toBeUndefined();
    expect(getReadHash('sB', '/other.ts')).toBe('h2');
    expect(getReadHash('sB', '/shared.ts')).toBeUndefined();
    expect(getReadTrackerSize()).toBe(2);
  });

  it('repeated markRead on the same path overwrites the stored hash (write_file precondition)', () => {
    markRead('s', '/x.ts', 'old');
    markRead('s', '/x.ts', 'new');
    expect(getReadHash('s', '/x.ts')).toBe('new');
  });

  it('LRU eviction: when size >= MAX_TRACKER_ENTRIES, evict oldest 25%', () => {
    // 第 1025 个 markRead 触发 evict 25% (256) → 剩 768 + 1 = 769
    const MAX = 1024;
    const EVICT_RATIO = 0.25;
    for (let i = 0; i < MAX + 1; i += 1) {
      markRead(`s${i.toString().padStart(4, '0')}`, `/p${i}.ts`, `h${i}`);
    }
    // 1 个新 session 占位 + evict 256 个最旧 = 769
    const expectedSize = Math.floor(MAX * (1 - EVICT_RATIO)) + 1;
    expect(getReadTrackerSize()).toBe(expectedSize);
    // 最早 25% 应被淘汰 —— s0000~s0255 已被删
    expect(getReadTracker().has('s0000')).toBe(false);
    expect(getReadTracker().has('s0255')).toBe(false);
    // 后续 ~ 50% 应保留
    expect(getReadTracker().has('s0300')).toBe(true);
    expect(getReadTracker().has('s1024')).toBe(true);
  });

  it('frequently-touched session survives LRU eviction (lastAccess 刷新)', () => {
    // fake timer — early session 先 markRead（lastAccess = T0）
    //   后续 1024 个 s_early_kill_* markRead（lastAccess 较新），触发 LRU
    //   evict 256 升序排序 — early 在最前，被淘汰
    const earlyId = 's_early';
    markRead(earlyId, '/early.ts', 'h');
    // fake timer 一次性标记 now 推进（不靠 setTimeout 避免时序不稳）
    now += 1;
    for (let i = 0; i < 1024; i += 1) {
      markRead(`s_early_kill_${i}`, `/p${i}.ts`, 'h');
    }
    // early session 已经被淘汰（lastAccess 最早）
    expect(
      getReadTracker().has(earlyId),
      `s_early.lastAccess=${getReadTracker().get(earlyId)?.lastAccess}`,
    ).toBe(false);
    expect(getReadTrackerSize()).toBeGreaterThan(0);
    expect(getReadTrackerSize()).toBeLessThanOrEqual(1024);
  });

  it('repeated markRead refreshes lastAccess (LRU recency)', () => {
    // LRU 语义：淘汰 25% 最旧 entries。要让 sA 保留，需要 sA 的 lastAccess
    //   始终位于「最新 75%」之内。逐个 markRead s_new_ 时穿插 markRead sA，
    //   这样 sA.lastAccess 总是最 current（fake timer 走 +1ms）。
    markRead('sA', '/a.ts', 'h');
    markRead('sB', '/b.ts', 'h');
    // 让 sA 始终排最前（lastAccess 总是最新）—— 每 markRead 一个 s_new_ 就 +1 now
    for (let i = 0; i < 1025; i += 1) {
      markRead(`s_new_${i.toString().padStart(4, '0')}`, `/p${i}.ts`, 'h');
      // 关键：sA 每次都 +1ms refresh，让 sA.lastAccess 总在最末
      if (i % 100 === 99) {
        now += 1;
        markRead('sA', `/a_refresh_${i}.ts`, 'h');
      }
    }
    // sA 排最末（T_now 最大），保留
    expect(
      getReadTracker().has('sA'),
      `sA.lastAccess=${getReadTracker().get('sA')?.lastAccess} size=${getReadTrackerSize()}`,
    ).toBe(true);
    // sB 排在最前（T0 最早），被淘汰
    expect(
      getReadTracker().has('sB'),
      `sB.lastAccess=${getReadTracker().get('sB')?.lastAccess} size=${getReadTrackerSize()}`,
    ).toBe(false);
  });

  it('getReadTrackerSize 准确反映 entry 数', () => {
    expect(getReadTrackerSize()).toBe(0);
    markRead('a', '/a', 'h');
    expect(getReadTrackerSize()).toBe(1);
    markRead('b', '/b', 'h');
    expect(getReadTrackerSize()).toBe(2);
    markRead('a', '/a2', 'h'); // 同 session 第二次 markRead
    expect(getReadTrackerSize()).toBe(2);
    clearReadTracker('a');
    expect(getReadTrackerSize()).toBe(1);
  });
});
