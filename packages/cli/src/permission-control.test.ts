import { PassThrough } from 'node:stream';
import type { PermissionDetail, ToolExecutionContext } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { createStdioPermissionBroker } from './permission-control.ts';

const detail: PermissionDetail = {
  toolName: 'run_command',
  tier: 'execute',
  command: 'git status',
  argsSummary: 'git status',
};

const ctx = {
  sessionId: 'session-1',
  runId: 'run-1',
  toolCallId: 'tool-1',
  workspaceRoot: '/tmp/workspace',
} as unknown as ToolExecutionContext;

describe('createStdioPermissionBroker', () => {
  it('emits permission.requested and resolves an allow decision', async () => {
    const input = new PassThrough();
    const events: Array<{ kind: string; data: unknown }> = [];
    const broker = createStdioPermissionBroker({
      input,
      timeoutMs: 0,
      emit: (kind, data) => events.push({ kind, data }),
    });

    const pending = broker.request(detail, ctx);
    expect(events.map((event) => event.kind)).toEqual(['permission.requested']);
    const request = events[0]?.data as { requestId: string };
    input.write(
      `${JSON.stringify({
        type: 'permission.resolve',
        requestId: request.requestId,
        decision: { effect: 'allow', scope: 'once', remembered: false },
      })}\n`,
    );

    await expect(pending).resolves.toMatchObject({ effect: 'allow', scope: 'once' });
    expect(events.map((event) => event.kind)).toEqual([
      'permission.requested',
      'permission.resolved',
    ]);
    broker.close();
  });

  it('「本次任务允许」(scope=run) 绑定到本次 runId', async () => {
    const input = new PassThrough();
    const events: Array<{ kind: string; data: unknown }> = [];
    const broker = createStdioPermissionBroker({
      input,
      timeoutMs: 0,
      emit: (kind, data) => events.push({ kind, data }),
    });

    const pending = broker.request(detail, ctx);
    const request = events[0]?.data as { requestId: string };
    input.write(
      `${JSON.stringify({
        type: 'permission.resolve',
        requestId: request.requestId,
        decision: { effect: 'allow', scope: 'run', remembered: false },
      })}\n`,
    );

    await expect(pending).resolves.toMatchObject({ effect: 'allow', scope: 'run', runId: 'run-1' });
    broker.close();
  });

  it('scope=run 但请求没有 runId → 降级 once（不放权给未知 run）', async () => {
    const input = new PassThrough();
    const events: Array<{ kind: string; data: unknown }> = [];
    const broker = createStdioPermissionBroker({
      input,
      timeoutMs: 0,
      emit: (kind, data) => events.push({ kind, data }),
    });

    const pending = broker.request(detail, {
      sessionId: 'session-1',
      toolCallId: 'tool-1',
    } as unknown as ToolExecutionContext);
    const request = events[0]?.data as { requestId: string };
    input.write(
      `${JSON.stringify({
        type: 'permission.resolve',
        requestId: request.requestId,
        decision: { effect: 'allow', scope: 'run', remembered: false },
      })}\n`,
    );

    await expect(pending).resolves.toMatchObject({ effect: 'allow', scope: 'once' });
    broker.close();
  });

  it('denies when the control channel closes', async () => {
    const input = new PassThrough();
    const broker = createStdioPermissionBroker({
      input,
      timeoutMs: 0,
      emit: () => {},
    });

    const pending = broker.request(detail, ctx);
    input.end();

    await expect(pending).resolves.toMatchObject({ effect: 'deny' });
    broker.close();
  });

  it('denies malformed decisions', async () => {
    const input = new PassThrough();
    const events: Array<{ kind: string; data: unknown }> = [];
    const broker = createStdioPermissionBroker({
      input,
      timeoutMs: 0,
      emit: (kind, data) => events.push({ kind, data }),
    });

    const pending = broker.request(detail, ctx);
    const request = events[0]?.data as { requestId: string };
    input.write(
      `${JSON.stringify({
        type: 'permission.resolve',
        requestId: request.requestId,
        decision: 'maybe',
      })}\n`,
    );

    await expect(pending).resolves.toMatchObject({ effect: 'deny' });
    broker.close();
  });

  it('resolves ask_user answers from human.resolve lines', async () => {
    const input = new PassThrough();
    const events: Array<{ kind: string; data: unknown }> = [];
    const broker = createStdioPermissionBroker({
      input,
      timeoutMs: 0,
      emit: (kind, data) => events.push({ kind, data }),
    });

    const pending = broker.waitForHumanAnswers('question-1');
    input.write(
      `${JSON.stringify({
        type: 'human.resolve',
        requestId: 'question-1',
        answers: { '0': 'Alpha', '1': 'Beta' },
      })}\n`,
    );

    await expect(pending).resolves.toEqual({ '0': 'Alpha', '1': 'Beta' });
    expect(events.map((event) => event.kind)).toEqual(['human.resolved']);
    broker.close();
  });

  it('keeps answers that arrive before the waiter starts', async () => {
    const input = new PassThrough();
    const broker = createStdioPermissionBroker({ input, timeoutMs: 0, emit: () => {} });

    input.write(
      `${JSON.stringify({
        type: 'human.resolve',
        requestId: 'question-early',
        answers: { '0': 'yes' },
      })}\n`,
    );
    await new Promise((resolve) => setImmediate(resolve));

    await expect(broker.waitForHumanAnswers('question-early')).resolves.toEqual({ '0': 'yes' });
    broker.close();
  });

  it('returns null when the control plane cancels the question', async () => {
    const input = new PassThrough();
    const broker = createStdioPermissionBroker({ input, timeoutMs: 0, emit: () => {} });

    const pending = broker.waitForHumanAnswers('question-cancel');
    input.write(`${JSON.stringify({ type: 'human.cancel', requestId: 'question-cancel' })}\n`);

    await expect(pending).resolves.toBeNull();
    broker.close();
  });

  it('returns null when the answer times out', async () => {
    const input = new PassThrough();
    const broker = createStdioPermissionBroker({ input, timeoutMs: 0, emit: () => {} });

    await expect(broker.waitForHumanAnswers('question-timeout', 20)).resolves.toBeNull();
    broker.close();
  });

  it('returns null for unanswered questions when the channel closes', async () => {
    const input = new PassThrough();
    const broker = createStdioPermissionBroker({ input, timeoutMs: 0, emit: () => {} });

    const pending = broker.waitForHumanAnswers('question-closed');
    broker.close();

    await expect(pending).resolves.toBeNull();
  });
});
