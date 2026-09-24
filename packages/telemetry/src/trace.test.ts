import { asRunId, asSessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { Tracer } from './trace.ts';

describe('Tracer', () => {
  it('start/finish produces a span with duration and tokens', async () => {
    const t = new Tracer();
    const span = t.start({
      id: 's1',
      name: 'llm.call',
      kind: 'llm',
      sessionId: asSessionId('sess1'),
      runId: asRunId('run1'),
    });
    await new Promise((r) => setTimeout(r, 5));
    t.finish('s1', 'ok', { tokens: 100, costUsd: 0.001 });
    expect(span.status).toBe('running');
    const finished = t.list()[0];
    expect(finished?.status).toBe('ok');
    expect(finished?.durationMs).not.toBeNull();
    expect(finished?.tokens).toBe(100);
    expect(finished?.costUsd).toBe(0.001);
  });
});
