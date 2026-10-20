// 工作区入口闸门（workspaceGate）的 reducer 行为：
//   setActive（切会话）→ 同步翻转
//   removeSession（删除 activeSessionId）→ 回到 'open'
//   workspaceGate/set（直接翻转）→ 直接同步
import { asSessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { initialSessionState, sessionReducer } from './session-store.ts';

const S1 = asSessionId('s-1');
const S2 = asSessionId('s-2');

describe('sessionReducer — 工作区入口闸门', () => {
  it('初始 = open', () => {
    expect(initialSessionState.workspaceGate).toBe('open');
  });

  it('setActive 非空 → locked', () => {
    const next = sessionReducer(initialSessionState, { type: 'setActive', sessionId: S1 });
    expect(next.workspaceGate).toBe('locked');
  });

  it('setActive 回 null → open', () => {
    const seeded = sessionReducer(initialSessionState, { type: 'setActive', sessionId: S1 });
    expect(seeded.workspaceGate).toBe('locked');
    const back = sessionReducer(seeded, { type: 'setActive', sessionId: null });
    expect(back.workspaceGate).toBe('open');
  });

  it('切换到另一会话 → 仍 locked', () => {
    const seeded = sessionReducer(initialSessionState, { type: 'setActive', sessionId: S1 });
    const moved = sessionReducer(seeded, { type: 'setActive', sessionId: S2 });
    expect(moved.workspaceGate).toBe('locked');
  });

  it('删除 activeSessionId 时 → 自动回到 open', () => {
    const seeded = sessionReducer(initialSessionState, { type: 'setActive', sessionId: S1 });
    const removed = sessionReducer(seeded, { type: 'removeSession', sessionId: S1 });
    expect(removed.workspaceGate).toBe('open');
    expect(removed.activeSessionId).toBeNull();
  });

  it('删除非 activeSessionId → 闸门保持原状', () => {
    const seeded = sessionReducer(initialSessionState, { type: 'setActive', sessionId: S1 });
    const other = sessionReducer(seeded, { type: 'removeSession', sessionId: S2 });
    expect(other.workspaceGate).toBe('locked');
  });

  it('workspaceGate/set → 直接翻转', () => {
    const seeded = sessionReducer(initialSessionState, { type: 'setActive', sessionId: S1 });
    const locked = sessionReducer(seeded, {
      type: 'workspaceGate/set',
      value: 'open',
    });
    expect(locked.workspaceGate).toBe('open');
    expect(locked.activeSessionId).toBe(S1); // 不动 activeSessionId
  });

  it('workspaceGate/set 重复同一值 → noop', () => {
    const flipped = sessionReducer(initialSessionState, {
      type: 'workspaceGate/set',
      value: 'open',
    });
    expect(flipped.lastAction).toBe('workspaceGate/set(noop)');
  });
});
