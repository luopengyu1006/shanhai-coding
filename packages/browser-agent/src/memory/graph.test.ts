import { describe, expect, it } from 'vitest';
import {
  createState,
  describeMemory,
  enforceStateLimit,
  findOperation,
  findPath,
  findState,
  recordTransition,
  removeState,
  upsertState,
} from './graph.ts';
import { emptyMemory } from './types.ts';

function addState(
  memory: ReturnType<typeof emptyMemory>,
  fingerprint: string,
  signature: string[],
  urlPattern = '/app',
) {
  const state = createState({ urlPattern, fingerprint, signature, title: 'App' });
  upsertState(memory, state);
  return state;
}

describe('state machine graph', () => {
  it('matches exact fingerprints before similarity', () => {
    const memory = emptyMemory('https://app.example.com');
    const a = addState(memory, 'aaaaaaaaaaaaaaaa', ['i|button|Login|A', 'h|Sign in']);
    const b = addState(memory, 'bbbbbbbbbbbbbbbb', [
      'i|button|Logout|A',
      'h|Dashboard',
      'i|link|Help|A',
    ]);

    expect(
      findState(memory, {
        urlPattern: '/app',
        fingerprint: 'aaaaaaaaaaaaaaaa',
        signature: ['whatever'],
      })?.id,
    ).toBe(a.id);

    const matched = findState(memory, {
      urlPattern: '/app',
      fingerprint: 'cccccccccccccccc',
      signature: ['i|button|Logout|A', 'h|Dashboard', 'i|link|Help|A'],
    });
    expect(matched?.id).toBe(b.id);
  });

  it('does not match across url patterns', () => {
    const memory = emptyMemory('https://app.example.com');
    addState(memory, 'aaaaaaaaaaaaaaaa', ['i|button|Same|A'], '/one');
    expect(
      findState(memory, {
        urlPattern: '/two',
        fingerprint: 'aaaaaaaaaaaaaaaa',
        signature: ['i|button|Same|A'],
      }),
    ).toBeNull();
  });

  it('finds the shortest path and increments transition confidence', () => {
    const memory = emptyMemory('https://app.example.com');
    const a = addState(memory, 'aaaaaaaaaaaaaaaa', ['a']);
    const b = addState(memory, 'bbbbbbbbbbbbbbbb', ['b']);
    const c = addState(memory, 'cccccccccccccccc', ['c']);
    recordTransition(memory, a.id, 'go.b', b.id);
    recordTransition(memory, b.id, 'go.c', c.id);
    recordTransition(memory, a.id, 'go.c.direct', c.id);
    recordTransition(memory, a.id, 'go.b', b.id);

    const path = findPath(memory, a.id, c.id);
    expect(path).toHaveLength(1);
    expect(path?.[0]?.opId).toBe('go.c.direct');
    expect(memory.transitions.find((transition) => transition.opId === 'go.b')?.observedCount).toBe(
      2,
    );
  });

  it('returns null when no path exists', () => {
    const memory = emptyMemory('https://app.example.com');
    const a = addState(memory, 'aaaaaaaaaaaaaaaa', ['a']);
    const b = addState(memory, 'bbbbbbbbbbbbbbbb', ['b']);
    expect(findPath(memory, b.id, a.id)).toBeNull();
  });

  it('finds operations with optional state scope', () => {
    const memory = emptyMemory('https://app.example.com');
    const state = addState(memory, 'aaaaaaaaaaaaaaaa', ['a']);
    state.operations.push({
      opId: 'button.submit',
      action: 'click',
      target: { role: 'button', name: 'Submit', fallbackSelectors: [] },
      preconditions: [],
    });
    expect(findOperation(memory, 'button.submit')?.operation.opId).toBe('button.submit');
    expect(findOperation(memory, 'button.submit', state.id)?.operation.opId).toBe('button.submit');
    expect(findOperation(memory, 'missing')).toBeNull();
  });

  it('evicts oldest unreferenced states above the limit', () => {
    const memory = emptyMemory('https://app.example.com');
    const first = addState(memory, 'aaaaaaaaaaaaaaaa', ['a']);
    const second = addState(memory, 'bbbbbbbbbbbbbbbb', ['b']);
    const third = addState(memory, 'cccccccccccccccc', ['c']);
    recordTransition(memory, first.id, 'op', second.id);
    first.lastSeenAt = '2020-01-01T00:00:00.000Z';
    third.lastSeenAt = '2025-01-01T00:00:00.000Z';

    const removed = enforceStateLimit(memory, 2);
    expect(removed).toBe(1);
    expect(Object.keys(memory.states)).toHaveLength(2);
    expect(memory.states[first.id]).toBeUndefined();
    expect(memory.states[second.id]).toBeDefined();
    expect(memory.states[third.id]).toBeDefined();
  });

  it('removes state and its edges', () => {
    const memory = emptyMemory('https://app.example.com');
    const a = addState(memory, 'aaaaaaaaaaaaaaaa', ['a']);
    const b = addState(memory, 'bbbbbbbbbbbbbbbb', ['b']);
    recordTransition(memory, a.id, 'op', b.id);
    removeState(memory, b.id);
    expect(memory.transitions).toHaveLength(0);
    expect(describeMemory(memory)).toContain('states=1');
  });
});
