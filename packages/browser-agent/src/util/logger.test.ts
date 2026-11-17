import { describe, expect, it } from 'vitest';
import { createLogger } from './logger.ts';
import { REDACTED, Redactor } from './redact.ts';

describe('logger redaction', () => {
  it('redacts registered secrets in message and meta', () => {
    const lines: string[] = [];
    const redactor = new Redactor();
    redactor.add('super-secret-123');
    const logger = createLogger({
      level: 'info',
      redactor,
      sink: (line) => lines.push(line),
    });

    logger.info('login with super-secret-123', { note: 'value=super-secret-123' });
    const entry = JSON.parse(lines[0] ?? '{}') as {
      message: string;
      meta: Record<string, unknown>;
    };
    expect(entry.message).not.toContain('super-secret-123');
    expect(JSON.stringify(entry.meta)).not.toContain('super-secret-123');
  });

  it('masks secret-named fields even when the value was never registered', () => {
    const lines: string[] = [];
    const logger = createLogger({
      level: 'info',
      redactor: new Redactor(),
      sink: (line) => lines.push(line),
    });

    logger.info('request', {
      password: 'hunter2',
      headers: { authorization: 'Bearer abc', cookie: 'sid=1' },
      count: 3,
    });
    const entry = JSON.parse(lines[0] ?? '{}') as { meta: Record<string, unknown> };
    expect(entry.meta['password']).toBe(REDACTED);
    const headers = entry.meta['headers'] as Record<string, unknown>;
    expect(headers['authorization']).toBe(REDACTED);
    expect(headers['cookie']).toBe(REDACTED);
    expect(entry.meta['count']).toBe(3);
  });

  it('keeps non-secret meta intact', () => {
    const lines: string[] = [];
    const logger = createLogger({
      level: 'info',
      redactor: new Redactor(),
      sink: (line) => lines.push(line),
    });
    logger.warn('step failed', { stepIndex: 2, code: 'PROGRAM_STUCK' });
    const entry = JSON.parse(lines[0] ?? '{}') as { meta: Record<string, unknown> };
    expect(entry.meta['stepIndex']).toBe(2);
    expect(entry.meta['code']).toBe('PROGRAM_STUCK');
  });
});
