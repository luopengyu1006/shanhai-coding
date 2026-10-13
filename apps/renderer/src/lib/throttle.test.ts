/**
 * throttle.test.ts — throttle 工具单测
 *
 *  §P1-F：覆盖 6 个核心场景（节流窗口 / key 分桶 / 合并 / flush / cancel / 边界）。
 */
import { describe, expect, it, vi } from 'vitest';
import { throttle } from './throttle.ts';

describe('lib/throttle — 节流合并', () => {
  it('intervalMs 内多次调用合并为 1 次（latest-wins）', () => {
    const fn = vi.fn();
    const t = throttle(fn, 50);
    t(1);
    t(2);
    t(3);
    // 50ms 内不立即触发
    expect(fn).not.toHaveBeenCalled();
    expect(t.pendingCount()).toBe(1);
  });

  it('intervalMs 之后 flush 触发（默认 merge = latest-wins）', () => {
    vi.useFakeTimers();
    try {
      const fn = vi.fn();
      const t = throttle(fn, 50);
      t(1);
      t(2);
      t(3);
      vi.advanceTimersByTime(50);
      expect(fn).toHaveBeenCalledTimes(1);
      expect(fn).toHaveBeenCalledWith(3); // latest-wins
      expect(t.pendingCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('显式 flush 立即触发（不等定时器）', () => {
    const fn = vi.fn();
    const t = throttle(fn, 50);
    t('a');
    t('b');
    expect(fn).not.toHaveBeenCalled();
    t.flush();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith('b');
    expect(t.pendingCount()).toBe(0);
  });

  it('cancel 取消 pending 不触发', () => {
    const fn = vi.fn();
    const t = throttle(fn, 50);
    t(1);
    t(2);
    expect(t.pendingCount()).toBe(1);
    t.cancel();
    expect(t.pendingCount()).toBe(0);
    expect(fn).not.toHaveBeenCalled();
  });

  it('merge 选项：text 累积合并（text.delta 场景）', () => {
    vi.useFakeTimers();
    try {
      const fn = vi.fn();
      const t = throttle<{ kind: 'text.delta'; text: string }>(fn, 50, {
        merge: (a, b) => ({ kind: 'text.delta', text: a.text + b.text }),
      });
      t({ kind: 'text.delta', text: 'hello ' });
      t({ kind: 'text.delta', text: 'world' });
      t({ kind: 'text.delta', text: '!' });
      vi.advanceTimersByTime(50);
      expect(fn).toHaveBeenCalledTimes(1);
      expect(fn).toHaveBeenCalledWith({ kind: 'text.delta', text: 'hello world!' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('key 选项：不同 key 并行调度', () => {
    vi.useFakeTimers();
    try {
      const fn = vi.fn();
      const t = throttle<{ sessionId: string; text: string }>(fn, 50, {
        key: (e) => e.sessionId,
        merge: (a, b) => ({ sessionId: a.sessionId, text: a.text + b.text }),
      });
      t({ sessionId: 's1', text: 'a' });
      t({ sessionId: 's1', text: 'b' });
      t({ sessionId: 's2', text: 'x' });
      t({ sessionId: 's2', text: 'y' });
      expect(t.pendingCount()).toBe(2);
      vi.advanceTimersByTime(50);
      expect(fn).toHaveBeenCalledTimes(2);
      expect(fn).toHaveBeenNthCalledWith(1, { sessionId: 's1', text: 'ab' });
      expect(fn).toHaveBeenNthCalledWith(2, { sessionId: 's2', text: 'xy' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('key 模式下：两个不同 key 调度相互独立', () => {
    vi.useFakeTimers();
    try {
      const fn = vi.fn();
      const t = throttle<{ k: string; v: number }>(fn, 50, { key: (e) => e.k });
      t({ k: 'a', v: 1 });
      t({ k: 'b', v: 1 });
      expect(t.pendingCount()).toBe(2);
      vi.advanceTimersByTime(50);
      expect(fn).toHaveBeenCalledTimes(2);
      // 第二次同 key：仍走 50ms 节流
      t({ k: 'a', v: 2 });
      expect(t.pendingCount()).toBe(1);
      vi.advanceTimersByTime(50);
      expect(fn).toHaveBeenCalledTimes(3);
      expect(fn).toHaveBeenNthCalledWith(3, { k: 'a', v: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('flush 后立即可再次调度（不卡 pendingCount）', () => {
    const fn = vi.fn();
    const t = throttle(fn, 50);
    t(1);
    t.flush();
    expect(t.pendingCount()).toBe(0);
    t(2);
    t(3);
    expect(t.pendingCount()).toBe(1);
  });
});
