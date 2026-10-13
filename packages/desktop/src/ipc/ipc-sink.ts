/**
 * RouterSink — 阶段 §B.3.a
 *
 * Router 把 runtime 事件流送入 sink；sink 决定怎么送到 renderer 端
 * （webContents.send / 内存缓冲 / 节流聚合 / 持久化等）。
 *
 * 本文件只放类型 + 装饰 sink（纯函数），不依赖 Electron；
 * Electron 适配（WebContentsRouterSink）放在 main 装配层（§B.3.c）。
 */
import type { AgentEvent, IpcEventEnvelope, SessionId } from '@shanhai/contracts';

/** 与 contracts.IpcEventEnvelope 等价但用 SessionId 类型 alias */
export type RouterEventEnvelope = IpcEventEnvelope;

export interface RouterSink {
  /**
   * renderer 端是否还活着。Router 在背压策略中读这个字段。
   *  - false → Router 丢弃 *.delta 类高频事件
   */
  isConsumerHealthy(): boolean;
  /** 当前 sink 中待发送事件数（用于测试 + Router 背压） */
  pendingDeltaCount(): number;
  /**
   * 真正送事件。失败不应抛（sink 应自己吸收错误 / 记日志），
   * 否则会中断 Router 的 forward 路径。
   */
  send(env: RouterEventEnvelope): void;
}

/** 装饰 sink 的最小接口（用于 bufferingSink / throttlingSink） */
export interface MinimalSink {
  isConsumerHealthy(): boolean;
  pendingDeltaCount(): number;
  send(env: RouterEventEnvelope): void;
}

/** 透传 sink（最简实现：直接转发） */
export function passthroughSink(decorated: MinimalSink): RouterSink {
  return {
    isConsumerHealthy: () => decorated.isConsumerHealthy(),
    pendingDeltaCount: () => decorated.pendingDeltaCount(),
    send: (env) => decorated.send(env),
  };
}

/** Console sink（仅 dev 模式使用，方便排查） */
export function consoleSink(): RouterSink {
  return {
    isConsumerHealthy: () => true,
    pendingDeltaCount: () => 0,
    send: (env) => {
      // 避免在 SSR / 测试时污染输出：先 minimal 打印
      // eslint-disable-next-line no-console
      console.debug?.(
        `[shanhai.event] session=${env.sessionId} type=${(env.event as { type?: string }).type ?? 'unknown'}`,
      );
    },
  };
}

/** 缓冲 sink：consumer 不健康时本地排队，恢复后批量 flush */
export interface BufferingSinkOptions {
  /** 缓冲上限（事件数）。超过 → 丢弃最旧（保持队列新鲜） */
  maxBuffered?: number;
  /** 是否在 send 之前判断 isConsumerHealthy；false = 总是缓冲 */
  respectHealthGate?: boolean;
}

export function bufferingSink(
  decorated: MinimalSink,
  opts: BufferingSinkOptions = {},
): RouterSink {
  const maxBuffered = opts.maxBuffered ?? 1000;
  const respectHealthGate = opts.respectHealthGate ?? true;
  const buffer: RouterEventEnvelope[] = [];

  function flush(): void {
    while (buffer.length > 0 && decorated.isConsumerHealthy()) {
      const next = buffer.shift()!;
      decorated.send(next);
    }
  }

  return {
    isConsumerHealthy: () => decorated.isConsumerHealthy() || buffer.length === 0,
    pendingDeltaCount: () => buffer.length,
    send: (env) => {
      // 健康 + 关闭 gate + 队列空：直接送（避免无谓入队）
      // respectHealthGate=false 时跳过这个短路，始终走入队路径
      if (
        respectHealthGate &&
        decorated.isConsumerHealthy() &&
        buffer.length === 0
      ) {
        decorated.send(env);
        return;
      }
      // 否则入队；超容丢最旧
      if (buffer.length >= maxBuffered) {
        buffer.shift();
      }
      buffer.push(env);
      // 入队后尝试 flush（可能 consumer 刚好恢复）
      flush();
    },
  };
}

/**
 * 节流 sink：按 (sessionId, event.type) 维度合并事件。
 *
 * 场景：Renderer 来不及消费的 burst（如 text.delta 短时间大量推送），
 * 合并为最后一条避免积压。
 */
export interface ThrottlingSinkOptions {
  /** 同一 key 的两次 send 至少间隔多少 ms；默认 16ms（60fps） */
  intervalMs?: number;
  /** 自定义 key 提取器；默认 sessionId + event.type */
  keyFn?: (env: RouterEventEnvelope) => string;
  /** 合并回调：默认覆盖式（保留最新 env） */
  mergeFn?: (existing: RouterEventEnvelope, incoming: RouterEventEnvelope) => RouterEventEnvelope;
}

export function throttlingSink(
  decorated: MinimalSink,
  opts: ThrottlingSinkOptions = {},
): RouterSink {
  const intervalMs = opts.intervalMs ?? 16;
  const keyFn = opts.keyFn ?? defaultThrottleKey;
  const mergeFn = opts.mergeFn ?? ((existing, incoming) => ({ ...existing, ...incoming }));
  const pending = new Map<string, { env: RouterEventEnvelope; nextAt: number }>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  function flushDue(): void {
    const now = Date.now();
    for (const [k, v] of pending) {
      if (v.nextAt <= now) {
        pending.delete(k);
        try {
          decorated.send(v.env);
        } catch (_e) {
          /* 装饰 sink 错误不应破坏 Router */
        }
      }
    }
    if (pending.size > 0) {
      scheduleTimer();
    } else {
      clearTimer();
    }
  }

  function scheduleTimer(): void {
    if (timer != null) return;
    timer = setTimeout(() => {
      timer = null;
      flushDue();
    }, intervalMs);
  }

  function clearTimer(): void {
    if (timer != null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  return {
    isConsumerHealthy: () => decorated.isConsumerHealthy(),
    pendingDeltaCount: () => pending.size,
    send: (env) => {
      const key = keyFn(env);
      const existing = pending.get(key);
      if (existing) {
        pending.set(key, { env: mergeFn(existing.env, env), nextAt: existing.nextAt });
      } else {
        pending.set(key, { env, nextAt: Date.now() + intervalMs });
        scheduleTimer();
      }
    },
  };
}

function defaultThrottleKey(env: RouterEventEnvelope): string {
  const t = (env.event as { type?: string }).type ?? 'unknown';
  return `${env.sessionId}::${t}`;
}

/** AgentEvent 重导出方便 sink 装饰器引用 */
export type { AgentEvent, SessionId };
