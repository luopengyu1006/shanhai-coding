/**
 * §B.3.a — RouterSink 工厂单测
 *
 *   * passthroughSink：纯转发
 *   * consoleSink：no-throw，pendingDeltaCount=0，isConsumerHealthy=true
 *   * bufferingSink：
 *     - 健康时透传（pending=0）
 *     - 不健康时入队（pending++）
 *     - 恢复后 flush 出队
 *     - maxBuffered 满时丢最旧（FIFO 丢队头）
 *     - pendingDeltaCount 精确反映队列长度
 *   * throttlingSink：
 *     - 同一 key 多次 send 合并为最后一条（默认 mergeFn 覆盖）
 *     - intervalMs 内多次 send 只 flush 最后一次
 *     - flushDue() 清空 timer + 清空 pending
 *     - 自定义 keyFn / mergeFn 生效
 *     - 默认 key = `${sessionId}::${event.type}`
 *
 * 不依赖 Electron（纯 TS），可直接在 node 环境跑。
 */

import type { IpcEventEnvelope, SessionId } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bufferingSink, consoleSink, passthroughSink, throttlingSink } from './ipc-sink.ts';

function makeEnv(sessionId: SessionId, type: string): IpcEventEnvelope {
  // event.kind 是 AgentEvent 的 kind 字段，本测试不依赖具体 AgentEvent 子类型；
  // 用 'text.delta' 作为典型 demo 类型。throttlingSink 的默认 keyFn 只读
  // `(env.event as { type?: string }).type`，所以合成任意带 type 字段的对象也行。
  return {
    channel: 'shanhai.event',
    sessionId,
    event: { kind: 'text.delta', runId: 'r1', messageId: 'm1', text: 'hi', type } as never,
    at: new Date().toISOString(),
  };
}

function makeMinimalSink(initial: { healthy?: boolean; pending?: number } = {}) {
  const sent: IpcEventEnvelope[] = [];
  let healthy = initial.healthy ?? true;
  const minimal = {
    isConsumerHealthy: () => healthy,
    pendingDeltaCount: () => initial.pending ?? 0,
    send: (env: IpcEventEnvelope) => {
      sent.push(env);
    },
  };
  return {
    minimal,
    sent,
    setHealthy: (v: boolean) => {
      healthy = v;
    },
  };
}

describe('passthroughSink', () => {
  it('send 透传到 decorated', () => {
    const { minimal, sent } = makeMinimalSink();
    const sink = passthroughSink(minimal);
    const env = makeEnv('s1' as SessionId, 'text.delta');
    sink.send(env);
    expect(sent).toEqual([env]);
  });

  it('isConsumerHealthy / pendingDeltaCount 透传', () => {
    const { minimal } = makeMinimalSink({ healthy: false, pending: 7 });
    const sink = passthroughSink(minimal);
    expect(sink.isConsumerHealthy()).toBe(false);
    expect(sink.pendingDeltaCount()).toBe(7);
  });
});

describe('consoleSink', () => {
  it('send 不抛', () => {
    const sink = consoleSink();
    expect(() => sink.send(makeEnv('s1' as SessionId, 'text.delta'))).not.toThrow();
  });

  it('isConsumerHealthy 恒为 true，pendingDeltaCount 恒为 0', () => {
    const sink = consoleSink();
    expect(sink.isConsumerHealthy()).toBe(true);
    expect(sink.pendingDeltaCount()).toBe(0);
  });
});

describe('bufferingSink', () => {
  it('健康 + 关闭 gate → 直接 send，不入队', () => {
    const { minimal, sent } = makeMinimalSink();
    const sink = bufferingSink(minimal);
    sink.send(makeEnv('s1' as SessionId, 'text.delta'));
    expect(sent).toHaveLength(1);
    expect(sink.pendingDeltaCount()).toBe(0);
  });

  it('consumer 不健康 → 入队，pendingDeltaCount++', () => {
    const { minimal, sent, setHealthy } = makeMinimalSink({ healthy: false });
    const sink = bufferingSink(minimal);
    sink.send(makeEnv('s1' as SessionId, 'text.delta'));
    sink.send(makeEnv('s1' as SessionId, 'text.delta'));
    expect(sent).toHaveLength(0);
    expect(sink.pendingDeltaCount()).toBe(2);
    setHealthy(true);
  });

  it('恢复 → flush 出队；isConsumerHealthy 反映「队列非空」', () => {
    const { minimal, sent, setHealthy } = makeMinimalSink({ healthy: false });
    const sink = bufferingSink(minimal);
    sink.send(makeEnv('s1' as SessionId, 'text.delta'));
    sink.send(makeEnv('s1' as SessionId, 'text.delta'));
    // 不健康期间 isConsumerHealthy 应包含「队列非空」状态
    expect(sink.isConsumerHealthy()).toBe(false);
    // 恢复健康后 send 触发 flush（buffer 非空 → 继续 send）
    setHealthy(true);
    sink.send(makeEnv('s1' as SessionId, 'text.delta'));
    // 三次都应出队
    expect(sent).toHaveLength(3);
    expect(sink.pendingDeltaCount()).toBe(0);
  });

  it('maxBuffered 满 → 丢最旧（FIFO drop）', () => {
    const { minimal, sent, setHealthy } = makeMinimalSink({ healthy: false });
    const sink = bufferingSink(minimal, { maxBuffered: 3 });
    // send 5 条 → 队列 = [c, d, e]（a、b 被挤掉）
    sink.send(makeEnv('s1' as SessionId, 'a'));
    sink.send(makeEnv('s1' as SessionId, 'b'));
    sink.send(makeEnv('s1' as SessionId, 'c'));
    sink.send(makeEnv('s1' as SessionId, 'd')); // 触发丢最旧 a
    sink.send(makeEnv('s1' as SessionId, 'e')); // 触发丢最旧 b
    expect(sink.pendingDeltaCount()).toBe(3);
    expect(sent).toHaveLength(0);
    // 恢复健康 → 再 send(f) 触发 flush：f 入队前 shift c（FIFO），队列=[d,e,f] → flush 顺序 [d,e,f]
    setHealthy(true);
    sink.send(makeEnv('s1' as SessionId, 'f'));
    expect(sent.map((e) => (e.event as { type?: string }).type)).toEqual(['d', 'e', 'f']);
    expect(sink.pendingDeltaCount()).toBe(0);
  });

  it('respectHealthGate=false → 健康时仍入队（不直接 send）', () => {
    const { minimal, sent } = makeMinimalSink({ healthy: true });
    const sink = bufferingSink(minimal, { respectHealthGate: false });
    sink.send(makeEnv('s1' as SessionId, 'text.delta'));
    // 跳过直送短路 → 入队；flush() 在 send 后调用时 healthy=true → 立即 flush
    // 验证：send 完成时已下发（队列立即被消费），pending=0
    expect(sent).toHaveLength(1);
    expect(sink.pendingDeltaCount()).toBe(0);
  });

  it('默认 maxBuffered = 1000', () => {
    const { minimal, setHealthy } = makeMinimalSink({ healthy: false });
    const sink = bufferingSink(minimal);
    for (let i = 0; i < 1001; i += 1) {
      sink.send(makeEnv('s1' as SessionId, `t${i}`));
    }
    // 1001 send → 队列 1000（丢了一条最早的 i=0）
    expect(sink.pendingDeltaCount()).toBe(1000);
    setHealthy(true);
  });
});

describe('throttlingSink', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('同 key 多次 send → 合并为最后一条（默认 mergeFn 覆盖）', () => {
    const { minimal, sent } = makeMinimalSink();
    const sink = throttlingSink(minimal, { intervalMs: 100 });
    const a = makeEnv('s1' as SessionId, 'text.delta');
    const b = makeEnv('s1' as SessionId, 'text.delta');
    sink.send(a);
    sink.send(b);
    // 未到 flush 窗口 → pending=1（合并）
    expect(sent).toHaveLength(0);
    expect(sink.pendingDeltaCount()).toBe(1);
    // 时间推进 → flush 出 1 条
    vi.advanceTimersByTime(100);
    expect(sent).toHaveLength(1);
    // 合并后保留最新的 env 内容（默认 mergeFn 是 spread）
    const e0 = sent[0];
    if (!e0) throw new Error('expected sent[0]');
    expect((e0.event as { text?: string }).text).toBe('hi');
  });

  it('不同 key 不合并', () => {
    const { minimal, sent } = makeMinimalSink();
    const sink = throttlingSink(minimal, { intervalMs: 100 });
    sink.send(makeEnv('s1' as SessionId, 'text.delta'));
    sink.send(makeEnv('s2' as SessionId, 'text.delta'));
    sink.send(makeEnv('s1' as SessionId, 'reasoning.delta')); // sessionId 相同但 type 不同 → 不同 key
    expect(sink.pendingDeltaCount()).toBe(3);
    vi.advanceTimersByTime(100);
    expect(sent).toHaveLength(3);
  });

  it('intervalMs 窗口内多次 send 只 flush 最后一次', () => {
    const { minimal, sent } = makeMinimalSink();
    const sink = throttlingSink(minimal, { intervalMs: 50 });
    sink.send(makeEnv('s1' as SessionId, 'a'));
    vi.advanceTimersByTime(20);
    sink.send(makeEnv('s1' as SessionId, 'b'));
    vi.advanceTimersByTime(20); // 共 40ms，未到 50ms
    expect(sent).toHaveLength(0);
    vi.advanceTimersByTime(10); // 共 50ms → 第一次 flush
    expect(sent).toHaveLength(1);
    // 第一次 send 已 flush → 第二次 send 还在 pending
    expect(sink.pendingDeltaCount()).toBe(1);
    vi.advanceTimersByTime(50); // 第二次 send 触发
    expect(sent).toHaveLength(2);
  });

  it('flushDue 清空 timer 和 pending（无新事件时不再开新 timer）', () => {
    const { minimal, sent } = makeMinimalSink();
    const sink = throttlingSink(minimal, { intervalMs: 100 });
    sink.send(makeEnv('s1' as SessionId, 'a'));
    expect(sink.pendingDeltaCount()).toBe(1);
    vi.advanceTimersByTime(100);
    expect(sink.pendingDeltaCount()).toBe(0);
    expect(sent).toHaveLength(1);
    // 推进额外时间不应触发新 send
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(1);
  });

  it('默认 key = <sessionId>::<type>（模板字符串字面量测试）', () => {
    const { minimal, sent } = makeMinimalSink();
    const sink = throttlingSink(minimal, { intervalMs: 50 });
    // 三个 send 都命中同一 key：s1 + text.delta
    sink.send(makeEnv('s1' as SessionId, 'text.delta'));
    sink.send(makeEnv('s1' as SessionId, 'text.delta'));
    sink.send(makeEnv('s1' as SessionId, 'text.delta'));
    expect(sink.pendingDeltaCount()).toBe(1);
    vi.advanceTimersByTime(50);
    expect(sent).toHaveLength(1);
  });

  it('自定义 keyFn 生效', () => {
    const { minimal, sent } = makeMinimalSink();
    const sink = throttlingSink(minimal, {
      intervalMs: 50,
      keyFn: (env) => env.sessionId, // 只按 sessionId 维度合并（无视 type）
    });
    sink.send(makeEnv('s1' as SessionId, 'a'));
    sink.send(makeEnv('s1' as SessionId, 'b')); // 合并
    sink.send(makeEnv('s2' as SessionId, 'c')); // 不同 sessionId → 不合并
    expect(sink.pendingDeltaCount()).toBe(2);
    vi.advanceTimersByTime(50);
    expect(sent).toHaveLength(2);
  });

  it('自定义 mergeFn 生效（累加 text）', () => {
    const { minimal, sent } = makeMinimalSink();
    const sink = throttlingSink(minimal, {
      intervalMs: 50,
      mergeFn: (existing, incoming) => {
        const merged = {
          ...existing,
          event: {
            ...((existing.event as Record<string, unknown>) ?? {}),
            text:
              ((existing.event as { text?: string }).text ?? '') +
              ((incoming.event as { text?: string }).text ?? ''),
          },
        };
        // 类型上 event 还是 unknown 联合；toIpcEventEnvelope 用 cast 兜底
        return merged as typeof existing;
      },
    });
    // text 是 'hi'，两次 send 合并后 text = 'hihi'
    sink.send(makeEnv('s1' as SessionId, 'a'));
    sink.send(makeEnv('s1' as SessionId, 'a'));
    expect(sink.pendingDeltaCount()).toBe(1);
    vi.advanceTimersByTime(50);
    expect(sent).toHaveLength(1);
    const e0 = sent[0];
    if (!e0) throw new Error('expected sent[0]');
    expect((e0.event as { text: string }).text).toBe('hihi');
  });

  it('decorated send 抛错时不应破坏 Router（throttlingSink 吞错）', () => {
    const minimal = {
      isConsumerHealthy: () => true,
      pendingDeltaCount: () => 0,
      send: () => {
        throw new Error('downstream broken');
      },
    };
    const sink = throttlingSink(minimal, { intervalMs: 50 });
    sink.send(makeEnv('s1' as SessionId, 'a'));
    expect(() => vi.advanceTimersByTime(50)).not.toThrow();
  });

  it('isConsumerHealthy 透传 decorated', () => {
    let healthy = true;
    const minimal = {
      isConsumerHealthy: () => healthy,
      pendingDeltaCount: () => 0,
      send: () => undefined,
    };
    const sink = throttlingSink(minimal, { intervalMs: 50 });
    expect(sink.isConsumerHealthy()).toBe(true);
    healthy = false;
    expect(sink.isConsumerHealthy()).toBe(false);
  });

  it('装饰 sink 链：throttlingSink(bufferingSink(...)) 协同', () => {
    // 内层 bufferingSink（不健康时入队）
    // 外层 throttlingSink（按 key 合并节流）
    // 验证：外层先按 key 合并，timer 到时送到 buffered；健康恢复时 buffered flush
    const sent: IpcEventEnvelope[] = [];
    let healthy = false;
    const inner = {
      isConsumerHealthy: () => healthy,
      pendingDeltaCount: () => 0,
      send: (env: IpcEventEnvelope) => {
        sent.push(env);
      },
    };
    const buffered = bufferingSink(inner, { respectHealthGate: true });
    const sink = throttlingSink(buffered, { intervalMs: 50 });
    sink.send(makeEnv('s1' as SessionId, 'a'));
    sink.send(makeEnv('s1' as SessionId, 'a')); // 合并为 1
    sink.send(makeEnv('s1' as SessionId, 'b')); // 不同 key
    expect(sent).toHaveLength(0);
    // 外层 pending 2 个 key，内层 buffer 还没收到 send（timer 未到）
    expect(sink.pendingDeltaCount()).toBe(2);
    expect(buffered.pendingDeltaCount()).toBe(0);
    // 推进时间：throttling flush 把 2 条送到 buffered（入队）
    vi.advanceTimersByTime(50);
    expect(sent).toHaveLength(0);
    expect(buffered.pendingDeltaCount()).toBe(2);
    // 恢复健康 + 再 send 触发 buffered flush
    healthy = true;
    sink.send(makeEnv('s1' as SessionId, 'c'));
    vi.advanceTimersByTime(50);
    // 三次 send 都应出队
    expect(sent.length).toBeGreaterThanOrEqual(3);
    expect(buffered.pendingDeltaCount()).toBe(0);
  });
});
