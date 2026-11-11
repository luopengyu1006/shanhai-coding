// §run-watchdog 单测：首包超时 / 帧间空闲超时 / 用户中断 → 三种退出语义。
//
// 线上背景：上游 SSE 连接还在但不再下发数据时，orchestrator 只会在收到下一个
//   chunk 时才检查 abort → run 永远停在 llm_stream，后续发送全部排队。
//   看门狗必须：超时 → onStall（abort 底层请求）+ 抛 LlmStreamStalledError；
//   用户 abort → 正常结束，不算故障。

import { describe, expect, it } from 'vitest';
import {
  LlmStreamStalledError,
  resolveStreamWatchdogTimeouts,
  withStreamWatchdog,
} from './stream-watchdog.ts';

function neverResolves(): Promise<never> {
  return new Promise<never>(() => undefined);
}

/** 永不产出任何 chunk 的流（模拟上游连上就卡住）。 */
function silentStream(): AsyncIterable<string> {
  return {
    [Symbol.asyncIterator]: () => ({ next: () => neverResolves() }),
  };
}

async function drain(
  gen: AsyncIterable<unknown>,
): Promise<{ error: unknown; count: number; abortedNormally: boolean }> {
  let count = 0;
  try {
    for await (const _ of gen) {
      void _;
      count += 1;
    }
    return { error: undefined, count, abortedNormally: true };
  } catch (e) {
    return { error: e, count, abortedNormally: false };
  }
}

describe('withStreamWatchdog', () => {
  it('首包超时 → onStall + 抛 LlmStreamStalledError', async () => {
    const ac = new AbortController();
    const stalls: LlmStreamStalledError[] = [];
    const gen = withStreamWatchdog(silentStream(), {
      firstChunkMs: 20,
      idleMs: 10_000,
      signal: ac.signal,
      onStall: (e) => stalls.push(e),
    });

    const result = await drain(gen);
    expect(result.error).toBeInstanceOf(LlmStreamStalledError);
    expect((result.error as LlmStreamStalledError).phase).toBe('first_chunk');
    expect(stalls).toHaveLength(1);
  });

  it('已出过 chunk 后长时间无新数据 → idle 阶段超时', async () => {
    async function* oneThenSilent(): AsyncGenerator<string> {
      yield 'hello';
      await neverResolves();
    }
    const ac = new AbortController();
    const stalls: LlmStreamStalledError[] = [];
    const gen = withStreamWatchdog(oneThenSilent(), {
      firstChunkMs: 10_000,
      idleMs: 20,
      signal: ac.signal,
      onStall: (e) => stalls.push(e),
    });

    const result = await drain(gen);
    expect(result.count).toBe(1);
    expect((result.error as LlmStreamStalledError).phase).toBe('idle');
    expect(stalls).toHaveLength(1);
  });

  it('用户 abort → 正常结束，不调用 onStall、不抛错', async () => {
    const ac = new AbortController();
    const stalls: LlmStreamStalledError[] = [];
    const gen = withStreamWatchdog(silentStream(), {
      firstChunkMs: 10_000,
      idleMs: 10_000,
      signal: ac.signal,
      onStall: (e) => stalls.push(e),
    });

    setTimeout(() => ac.abort('user_request'), 10);
    const result = await drain(gen);
    expect(result.error).toBeUndefined();
    expect(result.abortedNormally).toBe(true);
    expect(stalls).toHaveLength(0);
  });

  it('正常结束不触发超时', async () => {
    async function* two(): AsyncGenerator<string> {
      yield 'a';
      yield 'b';
    }
    const ac = new AbortController();
    const gen = withStreamWatchdog(two(), {
      firstChunkMs: 1_000,
      idleMs: 1_000,
      signal: ac.signal,
      onStall: () => {
        throw new Error('should not stall');
      },
    });

    const result = await drain(gen);
    expect(result.error).toBeUndefined();
    expect(result.count).toBe(2);
  });
});

describe('resolveStreamWatchdogTimeouts', () => {
  it('默认值：首包 3min、空闲 2min', () => {
    const t = resolveStreamWatchdogTimeouts({});
    expect(t.firstChunkMs).toBe(180_000);
    expect(t.idleMs).toBe(120_000);
  });

  it('环境变量可覆盖，0 表示关闭该超时', () => {
    const t = resolveStreamWatchdogTimeouts({
      SHANHAI_LLM_FIRST_CHUNK_TIMEOUT_MS: '1500',
      SHANHAI_LLM_STREAM_IDLE_TIMEOUT_MS: '0',
    });
    expect(t.firstChunkMs).toBe(1500);
    expect(t.idleMs).toBe(0);
  });

  it('非法值回退默认', () => {
    const t = resolveStreamWatchdogTimeouts({
      SHANHAI_LLM_FIRST_CHUNK_TIMEOUT_MS: 'abc',
      SHANHAI_LLM_STREAM_IDLE_TIMEOUT_MS: '-1',
    });
    expect(t.firstChunkMs).toBe(180_000);
    expect(t.idleMs).toBe(120_000);
  });
});
