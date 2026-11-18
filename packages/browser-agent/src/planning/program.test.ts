import { describe, expect, it } from 'vitest';
import { createState, upsertState } from '../memory/graph.ts';
import { emptyMemory } from '../memory/types.ts';
import { normalizeSecretRef, parseProgram, taskSignatureOf } from './program.ts';

function memoryWithState() {
  const memory = emptyMemory('https://app.example.com');
  const state = createState({
    urlPattern: '/login',
    fingerprint: 'aaaaaaaaaaaaaaaa',
    signature: ['i|textbox|Email|A'],
    title: 'Login',
  });
  state.operations.push({
    opId: 'textbox.email',
    action: 'type',
    target: { role: 'textbox', name: 'Email', fallbackSelectors: ['#email'] },
    preconditions: [],
  });
  upsertState(memory, state);
  return { memory, stateId: state.id };
}

describe('program IR', () => {
  it('accepts a valid program referencing memory opIds and states', () => {
    const { memory, stateId } = memoryWithState();
    const result = parseProgram(
      {
        programId: 'p1',
        origin: 'https://app.example.com',
        steps: [
          { op: 'ensureState', targetState: stateId },
          { op: 'fill', opId: 'textbox.email', text: 'a@b.com' },
          { op: 'branch', condition: { state: stateId }, onFalse: 'repair' },
          { op: 'press', key: 'Enter' },
        ],
      },
      { memory, maxSteps: 40 },
    );
    expect(result.program.steps).toHaveLength(4);
    expect(result.warnings).toEqual([]);
  });

  it('rejects unknown opId and state', () => {
    const { memory } = memoryWithState();
    expect(() =>
      parseProgram(
        {
          programId: 'p1',
          origin: 'https://app.example.com',
          steps: [{ op: 'invoke', opId: 'nope' }],
        },
        { memory, maxSteps: 40 },
      ),
    ).toThrowError(expect.objectContaining({ code: 'PROGRAM_INVALID' }));

    expect(() =>
      parseProgram(
        {
          programId: 'p1',
          origin: 'https://app.example.com',
          steps: [{ op: 'ensureState', targetState: 'state:missing' }],
        },
        { memory, maxSteps: 40 },
      ),
    ).toThrowError(expect.objectContaining({ code: 'PROGRAM_INVALID' }));
  });

  it('结构非法时 message 指引导航走 browser_navigate（IR 无 navigate op）', () => {
    const { memory } = memoryWithState();
    expect(() =>
      parseProgram(
        { steps: [{ action: 'navigate', url: 'https://app.example.com/login' }] },
        { memory, maxSteps: 40 },
      ),
    ).toThrowError(/browser_navigate/u);
  });

  it('rejects free-form loops and oversized programs', () => {
    const { memory } = memoryWithState();
    expect(() =>
      parseProgram(
        {
          programId: 'p1',
          origin: 'https://app.example.com',
          steps: [{ op: 'while', condition: {} }],
        },
        { memory, maxSteps: 40 },
      ),
    ).toThrowError(expect.objectContaining({ code: 'PROGRAM_INVALID' }));

    const steps = Array.from({ length: 3 }, () => ({ op: 'press', key: 'Tab' }));
    expect(() =>
      parseProgram(
        { programId: 'p1', origin: 'https://app.example.com', steps },
        { memory, maxSteps: 2 },
      ),
    ).toThrowError(expect.objectContaining({ code: 'PROGRAM_INVALID' }));
  });

  it('validates secret references and fill targets', () => {
    const { memory } = memoryWithState();
    expect(normalizeSecretRef('{{PASSWORD}}')).toBe('PASSWORD');
    expect(normalizeSecretRef('EMAIL')).toBe('EMAIL');
    expect(() => normalizeSecretRef('{{bad name}}')).toThrowError(
      expect.objectContaining({ code: 'PROGRAM_INVALID' }),
    );

    expect(() =>
      parseProgram(
        {
          programId: 'p1',
          origin: 'https://app.example.com',
          steps: [{ op: 'fill', opId: 'textbox.email', text: 'x', secretRef: '{{PASSWORD}}' }],
        },
        { memory, maxSteps: 40 },
      ),
    ).toThrowError(expect.objectContaining({ code: 'PROGRAM_INVALID' }));

    expect(() =>
      parseProgram(
        {
          programId: 'p1',
          origin: 'https://app.example.com',
          steps: [{ op: 'fill', opId: 'textbox.email' }],
        },
        { memory, maxSteps: 40 },
      ),
    ).toThrowError(expect.objectContaining({ code: 'PROGRAM_INVALID' }));
  });

  it('accepts first-run snapshot-driven programs with assert steps (no memory required)', () => {
    const memory = emptyMemory('https://app.example.com'); // 零状态 = 真正的首跑，不应有任何劝导性告警
    const result = parseProgram(
      {
        programId: 'p1',
        origin: 'https://app.example.com',
        steps: [
          { op: 'fill', role: 'textbox', name: 'Email', text: 'a@b.com' },
          { op: 'invoke', role: 'button', name: 'Submit' },
          { op: 'assertNode', role: 'button', name: 'Done', nameIncludes: '完成' },
          { op: 'assertNode', role: 'button', name: 'Legacy', exists: false },
          { op: 'assertNode', role: 'button', name: '提交', minMatches: 2, maxMatches: 2 },
          { op: 'assertUrl', includes: '/orders' },
        ],
      },
      { memory, maxSteps: 40 },
    );
    expect(result.program.steps).toHaveLength(6);
    expect(result.warnings).toEqual([]);
  });

  it('warns about session-scoped refs and hints at anchors when memory already exists', () => {
    const { memory } = memoryWithState();
    const result = parseProgram(
      {
        programId: 'p1',
        origin: 'https://app.example.com',
        steps: [
          { op: 'invoke', role: 'button', name: 'Go' },
          { op: 'invoke', ref: 'e1' },
        ],
      },
      { memory, maxSteps: 40 },
    );
    expect(result.warnings.join('\n')).toContain('opId 锚点');
    expect(result.warnings.join('\n')).toContain('ref 定位');
  });

  it('rejects invalid assert steps', () => {
    const { memory } = memoryWithState();
    const cases: unknown[] = [
      { op: 'assertNode', name: 'NoRoleOrRef' },
      { op: 'assertUrl' },
      { op: 'assertNode', role: 'button', exists: false, minMatches: 1 },
      { op: 'assertNode', role: 'button', minMatches: 3, maxMatches: 1 },
    ];
    for (const step of cases) {
      expect(() =>
        parseProgram(
          { programId: 'p1', origin: 'https://app.example.com', steps: [step] },
          { memory, maxSteps: 40 },
        ),
      ).toThrowError(expect.objectContaining({ code: 'PROGRAM_INVALID' }));
    }
  });

  it('normalizes task signatures by removing parameters', () => {
    const a = taskSignatureOf('Open order 12345 for user@example.com at https://x.test/a');
    const b = taskSignatureOf('open order 99999 for user@example.com at https://y.test/b');
    expect(a).toBe(b);
    expect(taskSignatureOf('different task')).not.toBe(a);
  });
});
