// P1 mission 层：过程事件格式化单测

import { describe, expect, it } from 'vitest';
import {
  createMissionEventSink,
  emitMissionEvent,
  formatMissionEvent,
  type MissionEvent,
} from './mission-events.ts';

function event(kind: string, data: Record<string, unknown> = {}, taskId = 'T0.1'): MissionEvent {
  return { kind, ts: '2026-10-24T00:00:00.000Z', taskId, data };
}

describe('formatMissionEvent · text', () => {
  it('attempt 开始/通过/失败带用量', () => {
    expect(
      formatMissionEvent(event('mission.attempt.started', { attempt: 1, model: 'm1' }), 'text'),
    ).toBe('[T0.1] attempt 1 start (model=m1)');

    expect(
      formatMissionEvent(
        event('mission.attempt.finished', {
          attempt: 0,
          outcome: 'passed',
          wallMs: 12_300,
          tokens: 1234,
          costUsd: 0.0012,
        }),
        'text',
      ),
    ).toBe('[T0.1] attempt 0 passed · 12.3s · 1234 tok · $0.0012');

    expect(
      formatMissionEvent(
        event('mission.attempt.finished', {
          attempt: 1,
          outcome: 'acceptance_failed',
          failedCommands: ['node check.js'],
          wallMs: 5000,
          tokens: 10,
          costUsd: 0,
        }),
        'text',
      ),
    ).toBe('[T0.1] attempt 1 acceptance_failed (node check.js) · 5.0s · 10 tok · $0.0000');
  });

  it('门禁、阶段门禁、停止与结束', () => {
    expect(
      formatMissionEvent(
        event('mission.guard.violation', {
          codes: ['E_GUARD_LEDGER_MODIFIED'],
          paths: ['CHANGELOG.md'],
        }),
        'text',
      ),
    ).toBe('[T0.1] guard: E_GUARD_LEDGER_MODIFIED → CHANGELOG.md');

    expect(
      formatMissionEvent(
        event('mission.phase_gate.finished', {
          phase: 'A',
          status: 'failed',
          failedCommands: ['pytest tests/'],
        }),
        'text',
      ),
    ).toBe('[T0.1] phase gate A: failed (pytest tests/)');

    expect(
      formatMissionEvent(
        event('mission.run.stopped', { final: 'awaiting_human', pendingKind: 'phase_gate' }),
        'text',
      ),
    ).toBe('[T0.1] stopped: awaiting_human (phase_gate)');

    expect(
      formatMissionEvent(
        event('mission.run.finished', { final: 'passed', tokens: 100, costUsd: 0.5 }),
        'text',
      ),
    ).toBe('[T0.1] finished: passed · 100 tok · $0.5000');
  });

  it('批次事件', () => {
    expect(
      formatMissionEvent(
        event('mission.batch.started', { phase: 'A', parallel: 2, remaining: 5 }),
        'text',
      ),
    ).toBe('batch start (phase A, parallel 2, remaining 5)');

    expect(formatMissionEvent(event('mission.batch.task', { final: 'passed' }), 'text')).toBe(
      'batch task T0.1: passed',
    );

    expect(
      formatMissionEvent(
        event('mission.batch.finished', { status: 'completed', completed: 3, total: 5 }),
        'text',
      ),
    ).toBe('batch finish: completed (3/5)');
  });
});

describe('formatMissionEvent · ndjson / silent', () => {
  it('ndjson 输出完整事件对象', () => {
    const line = formatMissionEvent(event('mission.run.started', { resumed: false }), 'ndjson');
    expect(line).not.toBeNull();
    expect(JSON.parse(line ?? '{}')).toMatchObject({
      kind: 'mission.run.started',
      taskId: 'T0.1',
      data: { resumed: false },
    });
  });

  it('silent 不输出任何内容', () => {
    expect(formatMissionEvent(event('mission.run.started'), 'silent')).toBeNull();
  });
});

describe('createMissionEventSink', () => {
  it('text 模式逐条写入', () => {
    const lines: string[] = [];
    const sink = createMissionEventSink('text', (line) => lines.push(line));
    emitMissionEvent(sink, 'mission.run.finished', 'T0.1', {
      final: 'passed',
      tokens: 1,
      costUsd: 0,
    });
    emitMissionEvent(sink, 'mission.run.started', 'T0.1', { resumed: false });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('[T0.1] finished: passed · 1 tok · $0.0000');
  });

  it('listener 缺省时安全无事发生', () => {
    expect(() => emitMissionEvent(undefined, 'mission.run.started', 'T0.1')).not.toThrow();
  });
});
