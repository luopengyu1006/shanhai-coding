import { asSessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { resolveWorkspaceRoot } from './orchestrator.ts';

const s1 = asSessionId('s-1');
const s2 = asSessionId('s-2');

describe('resolveWorkspaceRoot', () => {
  it('prefers the explicitly supplied workspaceRoot', () => {
    const repo = { getById: () => ({ workspaceRoot: '/bound' }) };
    expect(resolveWorkspaceRoot({ sessionId: s1, workspaceRoot: '/explicit' }, repo)).toBe(
      '/explicit',
    );
  });

  it('falls back to the session-bound root when start/resume omits it', () => {
    const repo = { getById: () => ({ workspaceRoot: '/bound' }) };
    expect(resolveWorkspaceRoot({ sessionId: s1 }, repo)).toBe('/bound');
  });

  it('keeps different sessions on their own roots', () => {
    const repo = {
      getById: (id: typeof s1) => ({
        workspaceRoot: id === s1 ? '/repo/a' : '/repo/b',
      }),
    };
    expect(resolveWorkspaceRoot({ sessionId: s1 }, repo)).toBe('/repo/a');
    expect(resolveWorkspaceRoot({ sessionId: s2 }, repo)).toBe('/repo/b');
  });

  it('returns empty string when no repo or session is available', () => {
    expect(resolveWorkspaceRoot({ sessionId: s1 })).toBe('');
    expect(resolveWorkspaceRoot({ sessionId: s1 }, { getById: () => null })).toBe('');
  });

  it('does not throw when the session lookup fails', () => {
    const repo = {
      getById: () => {
        throw new Error('db unavailable');
      },
    };
    expect(resolveWorkspaceRoot({ sessionId: s1 }, repo)).toBe('');
  });
});
