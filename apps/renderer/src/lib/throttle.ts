/**
 * throttle.ts — 通用节流工具（纯函数，无 React 依赖）
 *
 *  §P1-F：高频 IPC event 节流合并（text.delta / reasoning.delta / tool.call.progress）。
 *  设计原则：
 *    1. 纯函数 + 闭包持有 timer：返回的 wrapped 函数无副作用直到调用；
 *    2. key 函数可选：相同 key 的连续调用合并到最新一次；
 *    3. 合并策略：merge(a, b) 决定如何合成；默认 `(_, b) => b`（latest-wins）。
 *    4. 不抢帧：setTimeout(fn, wait) 而非 requestAnimationFrame（节流周期是 50ms 级，
 *       rAF 16ms 太频繁；且 node test env 没有 rAF）；
 *    5. flush 主动触发：返回的 wrapped.flush() 立刻清空 pending → 适合测试与 unmount 路径。
 *
 *  用例：
 *    const send = throttle(mySend, 50);
 *    send(arg1); send(arg2); send(arg3);  // 只 mySend(arg3) 在 50ms 后被调
 *    send.flush();                            // 立刻调 mySend(arg3)
 *    send.cancel();                          // 取消 pending，不调
 *
 *  与 packages/desktop/src/ipc/ipc-sink.ts throttlingSink 的区别：
 *    - throttlingSink 是包装 RouterSink（main 端 sink 层），用 Map<key, lastEnv> 缓存；
 *    - 本 throttle 是通用 throttle/merge 工具（renderer 端 useThrottledDispatch 复用）。
 */

export interface ThrottleOptions<T> {
  /**
   * 合并函数：默认 `(_, b) => b`（latest-wins，丢弃中间态）。
   *   对于 text.delta 这类累积事件，可传 `(acc, next) => ({ ...next, text: acc.text + next.text })`。
   */
  merge?: (previous: T, next: T) => T;
  /**
   * key 提取函数：相同 key 的连续调用合并到 pending[key]；不同 key 并行调度。
   *   默认 undefined（所有调用合并到单 pending）。
   */
  key?: (arg: T) => string;
  /**
   * 时间函数：默认 Date.now()。测试可注入 fake clock。
   */
  now?: () => number;
  /**
   * 自定义调度：默认 setTimeout / clearTimeout。测试可注入 fake scheduler。
   */
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface Throttled<T> {
  (...args: [T]): void;
  /** 立即 flush 所有 pending（同步触发合并后的回调） */
  flush(): void;
  /** 取消所有 pending（不触发回调） */
  cancel(): void;
  /** 当前 pending 队列长度（测试用） */
  pendingCount(): number;
}

/**
 * 创建 throttled 包装函数。
 *  - `intervalMs` 内多次调用合并为 1 次（按 key 分桶）。
 *  - 合并策略由 options.merge 决定。
 *  - flush()/cancel() 提供测试控制。
 */
export function throttle<T>(
  fn: (arg: T) => void,
  intervalMs: number,
  options: ThrottleOptions<T> = {},
): Throttled<T> {
  const merge = options.merge ?? ((_a: T, b: T) => b);
  const keyFn = options.key;
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer =
    options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));

  // key → { value, lastDispatch, timerHandle }
  const buckets = new Map<string, { value: T; lastDispatch: number; handle: unknown | null }>();
  const hasKey = typeof keyFn === 'function';

  function dispatchValue(value: T): void {
    fn(value);
  }

  function flushKey(key: string): void {
    const bucket = buckets.get(key);
    if (!bucket) return;
    clearTimer(bucket.handle);
    bucket.handle = null;
    bucket.lastDispatch = now();
    const v = bucket.value;
    buckets.delete(key);
    dispatchValue(v);
  }

  function wrapped(arg: T): void {
    const key = hasKey ? (keyFn as (a: T) => string)(arg) : '__default__';
    const existing = buckets.get(key);
    if (existing) {
      existing.value = merge(existing.value, arg);
      // 已有 pending：仅更新 value；不重置 timer
      return;
    }
    const bucket = { value: arg, lastDispatch: 0, handle: null as unknown | null };
    buckets.set(key, bucket);
    if (!hasKey) {
      // 单 bucket 模式：每个 intervalMs 窗口合并一次（latest-wins）
      bucket.handle = setTimer(() => {
        flushKey(key);
      }, intervalMs);
      return;
    }
    // key 模式：每 key 独立 intervalMs 窗口
    bucket.handle = setTimer(() => {
      flushKey(key);
    }, intervalMs);
  }

  function flushAll(): void {
    for (const key of [...buckets.keys()]) {
      flushKey(key);
    }
  }

  function cancel(): void {
    for (const [, bucket] of buckets) {
      clearTimer(bucket.handle);
      bucket.handle = null;
    }
    buckets.clear();
  }

  function pendingCount(): number {
    return buckets.size;
  }

  const throttled = wrapped as Throttled<T>;
  throttled.flush = flushAll;
  throttled.cancel = cancel;
  throttled.pendingCount = pendingCount;
  return throttled;
}
