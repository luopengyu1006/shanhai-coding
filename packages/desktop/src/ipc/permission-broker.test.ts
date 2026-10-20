import type { PermissionDetail, ToolExecutionContext } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { PermissionBroker, toPermissionDecision } from './permission-broker.ts';

function detail(overrides: Partial<PermissionDetail> = {}): PermissionDetail {
  return {
    toolName: 'run_command',
    tier: 'execute',
    args: { command: 'node build.js' },
    ...overrides,
  };
}

function ctx(): ToolExecutionContext {
  return {
    sessionId: 's-1',
    runId: 'r-1',
    toolCallId: 't-1',
    workspaceRoot: '/proj/alpha',
    signal: new AbortController().signal,
    services: {},
    emit: () => undefined,
    requestPermission: async () => undefined,
    logger: {},
    budget: { remainingTokens: 0, remainingMs: 0 },
    startTime: 0,
  } as unknown as ToolExecutionContext;
}

describe('PermissionBroker', () => {
  it('把请求推给订阅者，resolve 后释放 Promise', async () => {
    const broker = new PermissionBroker({ timeoutMs: 0 });
    const seen: string[] = [];
    broker.onRequest((v) => seen.push(v.requestId));

    const pending = broker.request(detail(), ctx());
    expect(seen).toHaveLength(1);
    expect(broker.listPending()).toHaveLength(1);

    expect(broker.resolve(seen[0] as string, 'allow')).toBe(true);
    const decision = await pending;
    expect(decision.effect).toBe('allow');
    expect(decision.scope).toBe('once');
    expect(broker.listPending()).toHaveLength(0);
  });

  it('critical 敏感项强制降级为 once（不写入规则）', async () => {
    const broker = new PermissionBroker({ timeoutMs: 0 });
    const pending = broker.request(detail({ requiresReview: true }), ctx());
    const id = broker.listPending()[0]?.requestId as string;
    broker.resolve(id, 'allow_project');
    const decision = await pending;
    expect(decision.effect).toBe('allow');
    expect(decision.scope).toBe('once');
    expect(decision.remembered).toBe(false);
  });

  it('超时未答 = 拒绝（不默认放行）', async () => {
    const broker = new PermissionBroker({ timeoutMs: 5 });
    const decision = await broker.request(detail(), ctx());
    expect(decision.effect).toBe('deny');
    expect(decision.reason).toContain('timed out');
  });

  it('cancelAll 拒绝所有挂起请求', async () => {
    const broker = new PermissionBroker({ timeoutMs: 0 });
    const a = broker.request(detail(), ctx());
    const b = broker.request(detail(), ctx());
    broker.cancelAll('window closed');
    expect((await a).effect).toBe('deny');
    expect((await b).effect).toBe('deny');
    expect(broker.listPending()).toHaveLength(0);
  });

  it('resolve 未知 requestId 返回 false', () => {
    const broker = new PermissionBroker({ timeoutMs: 0 });
    expect(broker.resolve('nope', 'allow')).toBe(false);
  });

  it('toPermissionDecision 映射 scope', () => {
    expect(toPermissionDecision({ decision: 'allow_session' }).scope).toBe('session');
    expect(toPermissionDecision({ decision: 'allow_project' }).scope).toBe('project');
    expect(toPermissionDecision({ decision: 'allow_global' }).scope).toBe('global');
    expect(toPermissionDecision({ decision: 'deny' }).effect).toBe('deny');
  });
});
