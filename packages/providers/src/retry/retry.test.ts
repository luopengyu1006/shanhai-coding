import { describe, expect, it } from 'vitest';
import { CircuitBreaker } from './circuit-breaker.ts';
import { classifyError, DEFAULT_RETRY_POLICY, parseRetryAfter } from './policy.ts';

describe('retry policy', () => {
  it('does not retry 401/403/400', () => {
    expect(
      classifyError({ attempt: 1, policy: DEFAULT_RETRY_POLICY, status: 401 }).shouldRetry,
    ).toBe(false);
    expect(
      classifyError({ attempt: 1, policy: DEFAULT_RETRY_POLICY, status: 403 }).shouldRetry,
    ).toBe(false);
    expect(
      classifyError({ attempt: 1, policy: DEFAULT_RETRY_POLICY, status: 400 }).shouldRetry,
    ).toBe(false);
  });

  it('retries 429/500/502/503/504/529', () => {
    for (const s of [429, 500, 502, 503, 504, 529]) {
      const d = classifyError({ attempt: 1, policy: DEFAULT_RETRY_POLICY, status: s });
      expect(d.shouldRetry).toBe(true);
      expect(d.reason).toBe('http_status');
      expect(d.delayMs).toBeGreaterThanOrEqual(0);
    }
  });

  it('retries network error codes', () => {
    const d = classifyError({ attempt: 1, policy: DEFAULT_RETRY_POLICY, code: 'ETIMEDOUT' });
    expect(d.shouldRetry).toBe(true);
    expect(d.reason).toBe('network_code');
  });

  it('does not retry when maxAttempts reached', () => {
    const d = classifyError({ attempt: 5, policy: DEFAULT_RETRY_POLICY, status: 500 });
    expect(d.shouldRetry).toBe(false);
    expect(d.reason).toBe('no_attempt_left');
  });

  it('respects Retry-After seconds header', () => {
    const d = classifyError({
      attempt: 1,
      policy: DEFAULT_RETRY_POLICY,
      status: 429,
      retryAfterMs: 30_000,
    });
    expect(d.shouldRetry).toBe(true);
    expect(d.delayMs).toBeGreaterThanOrEqual(30_000);
  });

  it('parseRetryAfter handles seconds and HTTP date', () => {
    expect(parseRetryAfter('5')).toBe(5000);
    const future = new Date(Date.now() + 2000).toUTCString();
    const ms = parseRetryAfter(future);
    expect(ms).not.toBeNull();
    if (ms != null) expect(ms).toBeGreaterThanOrEqual(0);
    expect(parseRetryAfter(null)).toBeNull();
  });
});

describe('circuit breaker', () => {
  it('opens after consecutive failure threshold', () => {
    const cb = new CircuitBreaker({ openDurationMs: 1_000, consecutiveFailThreshold: 3 });
    const k = { providerId: 'p', modelId: 'm' };
    for (let i = 0; i < 3; i += 1) cb.recordFailure(k);
    expect(cb.beforeCall(k).allow).toBe(false);
    expect(cb.beforeCall(k).state.state).toBe('open');
  });

  it('transitions to half_open after openDurationMs', async () => {
    const cb = new CircuitBreaker({ openDurationMs: 50, consecutiveFailThreshold: 3 });
    const k = { providerId: 'p', modelId: 'm' };
    for (let i = 0; i < 3; i += 1) cb.recordFailure(k);
    expect(cb.beforeCall(k).allow).toBe(false);
    await new Promise((r) => setTimeout(r, 70));
    expect(cb.beforeCall(k).allow).toBe(true);
    expect(cb.beforeCall(k).state.state).toBe('half_open');
  });

  it('closes again on success after half_open probe', async () => {
    const cb = new CircuitBreaker({ openDurationMs: 30, consecutiveFailThreshold: 2 });
    const k = { providerId: 'p', modelId: 'm' };
    cb.recordFailure(k);
    cb.recordFailure(k);
    await new Promise((r) => setTimeout(r, 40));
    cb.beforeCall(k);
    cb.recordSuccess(k);
    expect(cb.beforeCall(k).state.state).toBe('closed');
  });

  it('opens via failure rate over a window', () => {
    const cb = new CircuitBreaker({
      consecutiveFailThreshold: 100,
      windowMs: 60_000,
      failureRateThreshold: 0.5,
    });
    const k = { providerId: 'p', modelId: 'm' };
    for (let i = 0; i < 4; i += 1) cb.recordSuccess(k);
    for (let i = 0; i < 7; i += 1) cb.recordFailure(k);
    expect(cb.beforeCall(k).allow).toBe(false);
  });

  it('reset clears state', () => {
    const cb = new CircuitBreaker({ consecutiveFailThreshold: 1 });
    const k = { providerId: 'p', modelId: 'm' };
    cb.recordFailure(k);
    expect(cb.beforeCall(k).allow).toBe(false);
    cb.reset(k);
    expect(cb.beforeCall(k).allow).toBe(true);
  });
});
