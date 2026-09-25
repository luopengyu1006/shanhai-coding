import { describe, expect, it } from 'vitest';
import { ERROR_CODE_COUNT, isErrorCode } from './codes.ts';
import { err, map, ok } from './result.ts';
import { GenericError, PermissionDeniedError } from './shanhai-error.ts';

describe('@shanhai/contracts errors', () => {
  it('exposes >=40 error codes', () => {
    expect(ERROR_CODE_COUNT).toBeGreaterThanOrEqual(40);
  });

  it('isErrorCode narrows correctly', () => {
    expect(isErrorCode('E_GENERIC')).toBe(true);
    expect(isErrorCode('E_NOT_A_REAL_CODE')).toBe(false);
  });

  it('Result helpers', () => {
    const a = ok(42);
    expect(a.ok).toBe(true);
    if (a.ok) expect(a.value).toBe(42);

    const e = err(new GenericError({ message: 'oops' }));
    expect(e.ok).toBe(false);

    const m = map(ok(2), (n) => n * 3);
    expect(m.ok && m.value).toBe(6);
    // map 语义：成功值只经过映射函数一次（ok(2) → 2 * 3 = 6），失败值原样透传
    const mErr = map(err(new GenericError({ message: 'boom' })), (n: number) => n * 3);
    expect(mErr.ok).toBe(false);
  });

  it('concrete error carries code/retryable/userMessage', () => {
    const e = new PermissionDeniedError({
      message: 'nope',
      userMessage: '拒绝',
      details: { tool: 'rm' },
    });
    expect(e.code).toBe('E_PERMISSION_DENIED');
    expect(e.retryable).toBe(false);
    expect(e.userMessage).toBe('拒绝');
    expect(e.details).toEqual({ tool: 'rm' });
  });

  it('toJSON includes structured fields', () => {
    const e = new GenericError({ message: 'x' });
    const j = e.toJSON();
    expect(j.code).toBe('E_GENERIC');
    expect(j.retryable).toBe(false);
  });
});
