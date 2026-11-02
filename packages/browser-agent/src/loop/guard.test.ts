import { describe, expect, it } from 'vitest';
import { actionHash, LoopGuard } from './guard.ts';

const config = {
  repeatActionWarn: 3,
  repeatActionAbort: 5,
  stallSnapshotCount: 2,
  programStepStuck: 3,
};

describe('LoopGuard', () => {
  it('warns at threshold and aborts later for repeated actions', () => {
    const guard = new LoopGuard(config);
    const hash = actionHash('click', 'button:Submit', '  submit  ');
    expect(guard.recordAction(hash)).toBeNull();
    expect(guard.recordAction(hash)?.severity).toBeUndefined();
    expect(guard.recordAction(hash)?.severity).toBe('warn');
    guard.recordAction(hash);
    const abort = guard.recordAction(hash);
    expect(abort?.severity).toBe('abort');
    expect(abort?.kind).toBe('action-repeat');
    expect(abort?.suggestion).not.toContain('业务');
  });

  it('normalizes timestamps and whitespace in action hashes', () => {
    const a = actionHash('click', 'button:Submit', '2026-01-01T10:00:00Z hello');
    const b = actionHash('click', 'button:Submit', '2026-02-02T11:00:00Z hello');
    expect(a).toBe(b);
  });

  it('aborts on stalled semantic fingerprint', () => {
    const guard = new LoopGuard(config);
    expect(guard.recordFingerprint('same')).toBeNull();
    const signal = guard.recordFingerprint('same');
    expect(signal?.kind).toBe('page-stalled');
    expect(signal?.severity).toBe('abort');
    expect(guard.recordFingerprint('changed')).toBeNull();
  });

  it('detects program step stuck and resets on progress', () => {
    const guard = new LoopGuard(config);
    expect(guard.recordStep(1, false)).toBeNull();
    expect(guard.recordStep(1, false)).toBeNull();
    const stuck = guard.recordStep(1, false);
    expect(stuck?.kind).toBe('program-stuck');
    expect(guard.recordStep(1, true)).toBeNull();
    expect(guard.snapshot().stepAttempts).toBe(0);
  });
});
