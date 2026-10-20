// 会话级目录绑定：updateSessionWorkspace → 侧栏 / 顶栏同步
import { asSessionId, type IsoTimestamp } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { initialSessionState, sessionReducer } from './session-store.ts';

const S1 = asSessionId('s-1');
const S2 = asSessionId('s-2');

const seeded = sessionReducer(initialSessionState, {
  type: 'setSessions',
  sessions: [
    { id: S1, title: 'A', updatedAt: '2026-10-20T10:00:00.000Z' as IsoTimestamp },
    { id: S2, title: 'B', updatedAt: '2026-10-20T09:00:00.000Z' as IsoTimestamp },
  ],
});

describe('sessionReducer — 会话级项目目录', () => {
  it('改绑只影响目标会话', () => {
    const next = sessionReducer(seeded, {
      type: 'updateSessionWorkspace',
      patch: { sessionId: S1, workspaceRoot: 'd:/work/alpha' },
    });
    expect(next.sessions.find((s) => s.id === S1)?.workspaceRoot).toBe('d:/work/alpha');
    expect(next.sessions.find((s) => s.id === S2)?.workspaceRoot).toBeUndefined();
  });

  it('会话尚未进列表时 no-op（等下一次 list 同步）', () => {
    const next = sessionReducer(seeded, {
      type: 'updateSessionWorkspace',
      patch: { sessionId: asSessionId('s-missing'), workspaceRoot: 'd:/work/x' },
    });
    expect(next.sessions).toHaveLength(2);
    expect(next.lastAction).toBe('updateSessionWorkspace(orphan)');
  });

  it('历史列表带 workspaceRoot 时原样保留', () => {
    const withRoots = sessionReducer(initialSessionState, {
      type: 'setSessions',
      sessions: [
        {
          id: S1,
          title: 'A',
          updatedAt: '2026-10-20T10:00:00.000Z' as IsoTimestamp,
          workspaceRoot: 'd:/work/alpha',
        },
      ],
    });
    expect(withRoots.sessions[0]?.workspaceRoot).toBe('d:/work/alpha');
  });
});
