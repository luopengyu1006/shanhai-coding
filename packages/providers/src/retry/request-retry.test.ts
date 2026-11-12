// §llm-resilience P1：requestWithRetry 的行为契约。
//
// 这些用例锁死四条红线（改动时必须仍然成立）：
//   1. 连接阶段的可重试错误（UND_ERR_CONNECT_TIMEOUT 等）→ 退避重试，成功后返回；
//   2. 重试用尽 → 返回最后一次 response（不抛错），4xx/5xx 仍走既有 errorFinish 路径；
//   3. 401 / 403 / 400 → 一次都不重试（重试只会推迟错误提示）；
//   4. 用户 abort → 立即抛出，既不重试也不改写错误类型。

import { describe, expect, it } from 'vitest';
import { DEFAULT_RETRY_POLICY, resolveRetryPolicy } from './policy.ts';
import {
  extractErrorCode,
  isAbortError,
  type RetryableResponse,
  requestWithRetry,
} from './request-retry.ts';

const POLICY = { ...DEFAULT_RETRY_POLICY, baseDelayMs: 1, maxDelayMs: 1, jitter: 'none' as const };

const noSleep = async (): Promise<void> => {};

function res(status: number, headers: Record<string, string> = {}): RetryableResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    body: null,
  };
}

function networkError(code: string): Error {
  const err = new Error(`boom: ${code}`);
  (err as unknown as { code: string }).code = code;
  return err;
}

describe('requestWithRetry (§llm-resilience P1)', () => {
  it('连接超时重试后成功，并上报每次重试', async () => {
    let calls = 0;
    const notices: number[] = [];
    const out = await requestWithRetry(
      async () => {
        calls += 1;
        if (calls <= 2) throw networkError('UND_ERR_CONNECT_TIMEOUT');
        return res(200);
      },
      { policy: POLICY, sleep: noSleep, onRetry: (n) => notices.push(n.attempt) },
    );

    expect(calls).toBe(3);
    expect(out.attempts).toBe(3);
    expect(out.res.status).toBe(200);
    // attempt 是「即将开始的第几次尝试」：第 2、3 次
    expect(notices).toEqual([2, 3]);
  });

  it('可重试状态码（503）会重试，且尊重 Retry-After', async () => {
    let calls = 0;
    const delays: number[] = [];
    const out = await requestWithRetry(
      async () => {
        calls += 1;
        return calls === 1 ? res(503, { 'retry-after': '2' }) : res(200);
      },
      { policy: POLICY, sleep: noSleep, onRetry: (n) => delays.push(n.delayMs) },
    );

    expect(calls).toBe(2);
    expect(out.res.status).toBe(200);
    expect(delays[0]).toBeGreaterThanOrEqual(2000);
  });

  it('401 / 403 / 400 一次都不重试', async () => {
    for (const status of [401, 403, 400]) {
      let calls = 0;
      const out = await requestWithRetry(
        async () => {
          calls += 1;
          return res(status);
        },
        { policy: POLICY, sleep: noSleep },
      );
      expect(calls).toBe(1);
      expect(out.res.status).toBe(status);
    }
  });

  it('重试用尽返回最后一次 response（不抛错，保留 errorFinish 路径）', async () => {
    let calls = 0;
    const out = await requestWithRetry(
      async () => {
        calls += 1;
        return res(500);
      },
      { policy: { ...POLICY, maxAttempts: 3 }, sleep: noSleep },
    );

    expect(calls).toBe(3);
    expect(out.attempts).toBe(3);
    expect(out.res.status).toBe(500);
  });

  it('未知异常（没有网络错误码）不重试，原样抛出', async () => {
    let calls = 0;
    await expect(
      requestWithRetry(
        async () => {
          calls += 1;
          throw new TypeError('无法把自身 bug 洗成上游故障');
        },
        { policy: POLICY, sleep: noSleep },
      ),
    ).rejects.toThrow(TypeError);
    expect(calls).toBe(1);
  });

  it('已 abort 的信号：直接抛 AbortError，不发请求', async () => {
    const ac = new AbortController();
    ac.abort();
    let calls = 0;
    const run = requestWithRetry(
      async () => {
        calls += 1;
        return res(200);
      },
      { policy: POLICY, sleep: noSleep, signal: ac.signal },
    );

    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toBe(0);
  });
});

describe('resolveRetryPolicy (§llm-resilience P1)', () => {
  it('环境变量可覆盖尝试次数 / 退避', () => {
    const p = resolveRetryPolicy({
      SHANHAI_LLM_RETRY_MAX_ATTEMPTS: '2',
      SHANHAI_LLM_RETRY_BASE_DELAY_MS: '10',
      SHANHAI_LLM_RETRY_MAX_DELAY_MS: '20',
    } as NodeJS.ProcessEnv);
    expect(p.maxAttempts).toBe(2);
    expect(p.baseDelayMs).toBe(10);
    expect(p.maxDelayMs).toBe(20);
  });

  it('非法值回落默认，maxAttempts 至少为 1', () => {
    const p = resolveRetryPolicy({
      SHANHAI_LLM_RETRY_MAX_ATTEMPTS: 'abc',
    } as NodeJS.ProcessEnv);
    expect(p.maxAttempts).toBe(DEFAULT_RETRY_POLICY.maxAttempts);
    expect(
      resolveRetryPolicy({ SHANHAI_LLM_RETRY_MAX_ATTEMPTS: '0' } as NodeJS.ProcessEnv).maxAttempts,
    ).toBe(1);
  });

  it('默认策略覆盖连接阶段错误码（事故根因）', () => {
    expect(DEFAULT_RETRY_POLICY.retryOnCodes).toContain('UND_ERR_CONNECT_TIMEOUT');
  });
});

describe('extractErrorCode / isAbortError', () => {
  it('从 cause 链与 error.name 抽取错误码', () => {
    expect(extractErrorCode(networkError('ECONNRESET'))).toBe('ECONNRESET');
    const wrapped = new Error('wrapped');
    (wrapped as unknown as { cause: unknown }).cause = networkError('UND_ERR_CONNECT_TIMEOUT');
    expect(extractErrorCode(wrapped)).toBe('UND_ERR_CONNECT_TIMEOUT');

    const named = new Error('Connect Timeout Error');
    named.name = 'ConnectTimeoutError';
    expect(extractErrorCode(named)).toBe('UND_ERR_CONNECT_TIMEOUT');
  });

  it('识别 AbortError 与已 abort 的 signal', () => {
    const ac = new AbortController();
    ac.abort();
    expect(isAbortError(new Error('x'), ac.signal)).toBe(true);
    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    expect(isAbortError(abortErr)).toBe(true);
    expect(isAbortError(new Error('real failure'))).toBe(false);
  });
});
