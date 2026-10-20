// 人工审核：permission.requested / permission.resolved → store 投影
//   与 AskUserDialog 同型：per-session 缓存 + 按 activeSessionId 投影。

import { asRunId, asSessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { initialSessionState, sessionReducer } from './session-store.ts';

const S1 = asSessionId('s-1');
const S2 = asSessionId('s-2');
const R1 = asRunId('r-1');

function requested(state = initialSessionState) {
  return sessionReducer(
    { ...state, activeSessionId: S1, busy: true },
    {
      type: 'event',
      sessionId: S1,
      event: {
        kind: 'permission.requested',
        runId: R1,
        requestId: 'perm-1',
        detail: {
          toolName: 'run_command',
          tier: 'execute',
          args: { command: 'node ../outside.js' },
          argsSummary: '{"command":"node ../outside.js"}',
          requiresReview: true,
        },
      },
    },
  );
}

describe('sessionReducer — permission.requested', () => {
  it('写入 active session 的 pendingPermission 并结束 busy', () => {
    const s = requested();
    expect(s.pendingPermission?.requestId).toBe('perm-1');
    expect(s.pendingPermission?.detail.requiresReview).toBe(true);
    expect(s.pendingPermissionsBySession[S1]?.requestId).toBe('perm-1');
    expect(s.busy).toBe(false);
  });

  it('切到别的 session 时不展示别人的审核卡；切回后恢复', () => {
    const s = requested();
    const other = sessionReducer(s, { type: 'setActive', sessionId: S2 });
    expect(other.pendingPermission).toBeNull();
    const back = sessionReducer(other, { type: 'setActive', sessionId: S1 });
    expect(back.pendingPermission?.requestId).toBe('perm-1');
  });

  it('permission.resolved 清掉对应 requestId', () => {
    const s = requested();
    const resolved = sessionReducer(s, {
      type: 'event',
      sessionId: S1,
      event: {
        kind: 'permission.resolved',
        requestId: 'perm-1',
        decision: { effect: 'allow', scope: 'once', remembered: false },
      },
    });
    expect(resolved.pendingPermission).toBeNull();
    expect(resolved.pendingPermissionsBySession[S1]).toBeUndefined();
  });

  it('pendingPermission/clear 只清指定 session', () => {
    const s = requested();
    const cleared = sessionReducer(s, { type: 'pendingPermission/clear', sessionId: S1 });
    expect(cleared.pendingPermission).toBeNull();
  });

  it('删除 session 时清掉其挂起审核', () => {
    const s = requested();
    const removed = sessionReducer(s, { type: 'removeSession', sessionId: S1 });
    expect(removed.pendingPermission).toBeNull();
    expect(removed.pendingPermissionsBySession[S1]).toBeUndefined();
  });
});
