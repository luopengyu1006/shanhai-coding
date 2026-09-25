import type { LoopGuardObservation } from '@shanhai/contracts';
import { asRunId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { LoopGuard, makeNudgeMessage } from './loop-guard.ts';

function obs(
  args: Partial<LoopGuardObservation> & { kind: LoopGuardObservation['kind']; turn: number },
): LoopGuardObservation {
  return args as LoopGuardObservation;
}

describe('LoopGuard (M2-08)', () => {
  it('returns null on first observation', () => {
    const g = new LoopGuard();
    expect(
      g.observe(
        obs({
          kind: 'tool_call',
          turn: 0,
          name: 'read_file',
          argsHash: 'a',
          resultHash: 'b',
          isError: false,
        }),
      ),
    ).toBeNull();
  });

  it('nudges on 3rd identical call', () => {
    const g = new LoopGuard();
    g.observe(
      obs({
        kind: 'tool_call',
        turn: 0,
        name: 'read_file',
        argsHash: 'a',
        resultHash: 'b',
        isError: false,
      }),
    );
    g.observe(
      obs({
        kind: 'tool_call',
        turn: 1,
        name: 'read_file',
        argsHash: 'a',
        resultHash: 'b',
        isError: false,
      }),
    );
    const v = g.observe(
      obs({
        kind: 'tool_call',
        turn: 2,
        name: 'read_file',
        argsHash: 'a',
        resultHash: 'b',
        isError: false,
      }),
    );
    expect(v).not.toBeNull();
    expect(v?.action).toBe('nudge');
    expect(v?.type).toBe('repeat_tool_call');
  });

  it('strategy_switch on 4th', () => {
    const g = new LoopGuard();
    // §10.3：第 4 次相同调用 → strategy_switch（先观察 3 次，第 4 次取判定）
    for (let i = 0; i < 3; i += 1)
      g.observe(
        obs({
          kind: 'tool_call',
          turn: i,
          name: 'x',
          argsHash: 'a',
          resultHash: 'b',
          isError: false,
        }),
      );
    const v = g.observe(
      obs({
        kind: 'tool_call',
        turn: 3,
        name: 'x',
        argsHash: 'a',
        resultHash: 'b',
        isError: false,
      }),
    );
    expect(v?.action).toBe('strategy_switch');
  });

  it('ask_user on 5th', () => {
    const g = new LoopGuard();
    // §10.3：第 5 次相同调用 → ask_user（先观察 4 次，第 5 次取判定）
    for (let i = 0; i < 4; i += 1)
      g.observe(
        obs({
          kind: 'tool_call',
          turn: i,
          name: 'x',
          argsHash: 'a',
          resultHash: 'b',
          isError: false,
        }),
      );
    const v = g.observe(
      obs({
        kind: 'tool_call',
        turn: 4,
        name: 'x',
        argsHash: 'a',
        resultHash: 'b',
        isError: false,
      }),
    );
    expect(v?.action).toBe('ask_user');
  });

  it('flags 3 consecutive failed edits to same path', () => {
    const g = new LoopGuard();
    g.observe(
      obs({ kind: 'file_write', turn: 0, path: 'a.ts', contentHash: 'h1', resultHash: 'r' }),
    );
    g.observe(
      obs({ kind: 'file_write', turn: 1, path: 'a.ts', contentHash: 'h2', resultHash: 'r' }),
    );
    const v = g.observe(
      obs({
        kind: 'file_write',
        turn: 2,
        path: 'a.ts',
        contentHash: 'h3',
        resultHash: 'r',
        isError: true,
      }),
    );
    expect(v?.type).toBe('repeat_failed_edit');
    expect(v?.action).toBe('nudge');
  });

  it('detects oscillation A→B→A', () => {
    const g = new LoopGuard();
    g.observe(
      obs({ kind: 'file_write', turn: 0, path: 'a.ts', contentHash: 'A', resultHash: 'r' }),
    );
    g.observe(
      obs({ kind: 'file_write', turn: 1, path: 'a.ts', contentHash: 'B', resultHash: 'r' }),
    );
    const v = g.observe(
      obs({ kind: 'file_write', turn: 2, path: 'a.ts', contentHash: 'A', resultHash: 'r' }),
    );
    expect(v?.type).toBe('oscillation');
    expect(v?.action).toBe('rollback');
  });

  it('flags no_progress when 8 consecutive turns have no successful write', () => {
    const g = new LoopGuard();
    for (let i = 0; i < 9; i += 1) {
      g.observe(
        obs({
          kind: 'tool_call',
          turn: i,
          name: 'read_file',
          argsHash: String(i),
          resultHash: 'r',
          isError: false,
        }),
      );
    }
    const v = g.observe(
      obs({
        kind: 'tool_call',
        turn: 9,
        name: 'read_file',
        argsHash: 'z',
        resultHash: 'r',
        isError: false,
      }),
    );
    expect(v?.type).toBe('no_progress');
  });

  it('flags budget_burn when current token usage > 3x avg', () => {
    const g = new LoopGuard();
    for (let i = 0; i < 5; i += 1) {
      g.observe(
        obs({
          kind: 'tool_call',
          turn: i,
          name: 'x',
          argsHash: String(i),
          resultHash: 'r',
          isError: false,
          promptTokens: 100,
          completionTokens: 0,
        }),
      );
    }
    const v = g.observe(
      obs({
        kind: 'tool_call',
        turn: 5,
        name: 'x',
        argsHash: 'z',
        resultHash: 'r',
        isError: false,
        promptTokens: 1000,
        completionTokens: 0,
      }),
    );
    expect(v?.type).toBe('budget_burn');
  });

  it('flags turn_limit_soft at >=80% of maxTurns', () => {
    const g = new LoopGuard({ turnLimitMax: 10 });
    g.observe(
      obs({
        kind: 'tool_call',
        turn: 8,
        name: 'x',
        argsHash: 'a',
        resultHash: 'b',
        isError: false,
      }),
    );
    const v = g.observe(
      obs({
        kind: 'tool_call',
        turn: 8,
        name: 'y',
        argsHash: 'b',
        resultHash: 'c',
        isError: false,
      }),
    );
    expect(v?.type).toBe('turn_limit_soft');
    expect(v?.action).toBe('nudge');
  });

  it('subscribe emits verdicts', () => {
    const g = new LoopGuard();
    const rid = asRunId('r');
    const events: unknown[] = [];
    g.subscribe((v, _runId) => events.push(v));
    g.observe(
      obs({
        kind: 'tool_call',
        turn: 0,
        name: 'x',
        argsHash: 'a',
        resultHash: 'b',
        isError: false,
      }),
    );
    g.observe(
      obs({
        kind: 'tool_call',
        turn: 1,
        name: 'x',
        argsHash: 'a',
        resultHash: 'b',
        isError: false,
      }),
    );
    g.observe(
      obs({
        kind: 'tool_call',
        turn: 2,
        name: 'x',
        argsHash: 'a',
        resultHash: 'b',
        isError: false,
      }),
    );
    g.emit(
      {
        triggered: true,
        observation: null,
        type: 'repeat_tool_call',
        evidence: 'x',
        action: 'nudge',
      },
      rid,
    );
    expect(events.length).toBeGreaterThan(0);
  });

  it('makeNudgeMessage tags injectedFrom=loop_guard', () => {
    const m = makeNudgeMessage('hi');
    expect(m.role).toBe('user');
    expect(m.meta.injectedFrom?.[0]?.layer).toBe('loop_guard');
  });
});
