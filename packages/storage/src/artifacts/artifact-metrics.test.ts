import { describe, expect, it } from 'vitest';
import { ArtifactMetrics, renderMetrics } from './artifact-metrics.ts';

describe('ArtifactMetrics', () => {
  it('starts empty', () => {
    const s = new ArtifactMetrics().snapshot();
    expect(s.calls).toBe(0);
    expect(s.readBackRatio).toBe(0);
    expect(s.byTool).toEqual([]);
  });

  it('separates inline and externalized output tokens', () => {
    const m = new ArtifactMetrics();
    m.recordOutput('grep', 1000, true);
    m.recordOutput('read_file', 200, false);
    const s = m.snapshot();
    expect(s.calls).toBe(2);
    expect(s.outputTokens).toBe(1200);
    expect(s.externalizedTokens).toBe(1000);
    expect(s.inlineTokens).toBe(200);
  });

  it('computes read-back ratio and saved tokens', () => {
    const m = new ArtifactMetrics();
    m.recordOutput('grep', 1000, true);
    m.recordReadBack(200);
    const s = m.snapshot();
    expect(s.readBackRatio).toBeCloseTo(0.2);
    expect(s.contextSavedTokens).toBe(800);
  });

  it('aggregates per tool and sorts by output tokens', () => {
    const m = new ArtifactMetrics();
    m.recordOutput('grep', 100, true);
    m.recordOutput('grep', 100, true);
    m.recordOutput('run_command', 500, true);
    const s = m.snapshot();
    expect(s.byTool[0]?.toolName).toBe('run_command');
    expect(s.byTool.find((t) => t.toolName === 'grep')).toMatchObject({
      calls: 2,
      outputTokens: 200,
      externalizedCalls: 2,
    });
  });

  it('counts access and integrity events', () => {
    const m = new ArtifactMetrics();
    m.recordStat();
    m.recordFind();
    m.recordSectionRead();
    m.recordStale();
    m.recordDigestMismatch();
    const s = m.snapshot();
    expect(s).toMatchObject({
      statCalls: 1,
      findCalls: 1,
      sectionReads: 1,
      staleHits: 1,
      digestMismatches: 1,
    });
  });

  it('resets all counters', () => {
    const m = new ArtifactMetrics();
    m.recordOutput('grep', 10, true);
    m.recordReadBack(5);
    m.reset();
    expect(m.snapshot()).toMatchObject({ calls: 0, outputTokens: 0, readBackTokens: 0 });
  });

  it('renders a one-line summary plus per-tool rows', () => {
    const m = new ArtifactMetrics();
    m.recordOutput('grep', 1000, true);
    m.recordReadBack(100);
    const text = renderMetrics(m.snapshot());
    expect(text.split('\n')[0]).toContain('calls=1');
    expect(text).toContain('grep|n=1|out=1000|ext=1');
  });
});
