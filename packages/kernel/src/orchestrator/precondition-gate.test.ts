// ADR-0085 / P1-4：precondition-gate 单元测试
import { describe, expect, it } from 'vitest';
import { checkPrecondition, buildGateOpts } from './precondition-gate.ts';

describe('precondition-gate / checkPrecondition', () => {
  const stubCtx = {} as Parameters<typeof checkPrecondition>[1];

  it('allows when disabled', () => {
    const decision = checkPrecondition(
      { id: 'tc-1' as never, name: 'read_file', args: { path: '/a' } },
      stubCtx,
      { disabled: true },
    );
    expect(decision.allowed).toBe(true);
  });

  it('blocks duplicate read_file on the same path', () => {
    const decision = checkPrecondition(
      { id: 'tc-1' as never, name: 'read_file', args: { path: '/foo.txt' } },
      stubCtx,
      { readPaths: new Set(['/foo.txt']) },
    );
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.code).toBe('duplicate_read');
      expect(decision.hint).toContain('已在本会话读过');
      expect(decision.hint).toContain('/foo.txt');
    }
  });

  it('blocks duplicate file_info on the same path', () => {
    const decision = checkPrecondition(
      { id: 'tc-1' as never, name: 'file_info', args: { path: '/x.json' } },
      stubCtx,
      { readPaths: new Set(['/x.json']) },
    );
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.code).toBe('duplicate_read');
  });

  it('allows first-time read of a new path', () => {
    const decision = checkPrecondition(
      { id: 'tc-1' as never, name: 'read_file', args: { path: '/new.txt' } },
      stubCtx,
      { readPaths: new Set(['/other.txt']) },
    );
    expect(decision.allowed).toBe(true);
  });

  it('blocks when same (name, argsHash) failed recently', () => {
    const args = { path: '/x', content: '...' };
    const argsHash = String(args).length.toString(36) + ':' + 'o';
    const decision = checkPrecondition(
      { id: 'tc-1' as never, name: 'write_file', args },
      stubCtx,
      { recentFailures: [{ name: 'write_file', argsHash, toolErrorCode: 'conflict' }] },
    );
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.code).toBe('recent_failure');
      expect(decision.hint).toContain('已失败');
      expect(decision.hint).toContain('conflict');
    }
  });

  it('allows when recent failure has different args', () => {
    const decision = checkPrecondition(
      { id: 'tc-1' as never, name: 'write_file', args: { path: '/a', content: 'X' } },
      stubCtx,
      {
        recentFailures: [
          { name: 'write_file', argsHash: '999:o', toolErrorCode: 'conflict' },
        ],
      },
    );
    expect(decision.allowed).toBe(true);
  });

  it('does not affect non-read tools with readPaths set', () => {
    const decision = checkPrecondition(
      { id: 'tc-1' as never, name: 'run_command', args: { command: 'ls' } },
      stubCtx,
      { readPaths: new Set(['/foo.txt']) },
    );
    expect(decision.allowed).toBe(true);
  });

  it('handles missing args gracefully', () => {
    const decision = checkPrecondition(
      { id: 'tc-1' as never, name: 'read_file', args: null },
      stubCtx,
      { readPaths: new Set(['/foo.txt']) },
    );
    expect(decision.allowed).toBe(true);
  });
});

describe('precondition-gate / buildGateOpts', () => {
  it('builds readPaths as Set from iterable', () => {
    const opts = buildGateOpts({
      readPaths: ['/a', '/b', '/c'],
      failures: [],
    });
    expect(opts.readPaths?.size).toBe(3);
    expect(opts.readPaths?.has('/b')).toBe(true);
  });

  it('builds failures array from iterable', () => {
    const opts = buildGateOpts({
      failures: [
        { name: 't1', argsHash: 'h1', toolErrorCode: 'precondition_failed' },
      ],
    });
    expect(opts.recentFailures?.length).toBe(1);
    expect(opts.recentFailures?.[0]?.toolErrorCode).toBe('precondition_failed');
  });

  it('passes through disabled flag', () => {
    expect(buildGateOpts({ disabled: true }).disabled).toBe(true);
    expect(buildGateOpts({}).disabled).toBeUndefined();
  });
});