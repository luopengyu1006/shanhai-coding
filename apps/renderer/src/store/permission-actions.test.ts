/**
 * 装配级回归（Option C / store 方案）：
 *   验证「mount → loadRules / loadHistory」「permission.changed → 重拉」
 *   「启停乐观更新 + 失败回滚」「规则试算 JSON 解析 + 只读回填」。
 *
 *   历史 bug 类型（EMPTY_PROPS 类）：装配层漏接某个 channel，导致设置页永远空表 /
 *   点击无反应。这里用 stub bridge 直接断言 channel 序列，防止回归。
 */
import type { IpcChannel, PermissionRule } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { createStubBridge } from '../ipc/bridge.ts';
import { createPermissionActions } from './permission-actions.ts';
import { createPermissionStore } from './permission-store.ts';

function makeRule(overrides: Partial<PermissionRule> = {}): PermissionRule {
  return {
    id: 'pr_1',
    scope: 'session',
    projectKey: null,
    sessionId: 'sess_1' as never,
    match: { toolName: 'write_file' },
    effect: 'allow',
    fingerprint: '',
    hitCount: 3,
    createdAt: '2026-10-01T00:00:00.000Z',
    source: 'user',
    lastHitAt: '2026-11-07T10:00:00.000Z',
    ...overrides,
  };
}

function ok(channel: IpcChannel, requestId: string, result: unknown) {
  return {
    channel,
    requestId: requestId as never,
    ok: true,
    result: result as never,
    at: new Date().toISOString() as never,
  };
}

function setup() {
  const bridge = createStubBridge();
  const store = createPermissionStore();
  const actions = createPermissionActions({
    api: bridge,
    dispatch: (action) => store.dispatch(action),
    requestId: () => 'rid-test',
    getSessionContext: () => ({ sessionId: 'sess_1', workspaceRoot: '/ws' }),
  });
  return { bridge, store, actions };
}

describe('permission-actions — 装配级回归', () => {
  it('mount 拉取规则 + 历史：channel 序列正确，store 完成投影', async () => {
    const { bridge, store, actions } = setup();
    bridge.setInvokeHandler(async (channel, _params, requestId) => {
      if (channel === 'shanhai.permission.rules.list') {
        return ok(channel, requestId, { rules: [makeRule()] });
      }
      if (channel === 'shanhai.permission.history.list') {
        return ok(channel, requestId, {
          entries: [
            {
              requestId: 'req_1',
              at: '2026-11-07T09:00:00.000Z',
              sessionId: 'sess_1',
              sessionTitle: '写代码',
              runId: null,
              toolName: 'write_file',
              tier: 'write',
              effect: 'allow',
              scope: 'session',
              remembered: true,
            },
          ],
        });
      }
      return ok(channel, requestId, {});
    });

    await actions.loadRules();
    await actions.loadHistory();

    const channels = bridge.invocations.map((i) => i.channel);
    expect(channels).toContain('shanhai.permission.rules.list');
    expect(channels).toContain('shanhai.permission.history.list');

    const state = store.getState();
    expect(state.rules).toHaveLength(1);
    expect(state.rules[0]).toMatchObject({
      id: 'pr_1',
      projectKey: null,
      sessionId: 'sess_1',
      source: 'user',
      lastHitAt: '2026-11-07T10:00:00.000Z',
      hitCount: 3,
    });
    expect(state.history).toHaveLength(1);
    expect(state.history[0]?.toolName).toBe('write_file');
    expect(state.busy).toBe(false);
    expect(state.historyBusy).toBe(false);
  });

  it('permission.changed → 重新拉取规则 + 历史（实时刷新不依赖重开设置）', async () => {
    const { bridge, actions } = setup();
    let rulesCalls = 0;
    let historyCalls = 0;
    bridge.setInvokeHandler(async (channel, _params, requestId) => {
      if (channel === 'shanhai.permission.rules.list') {
        rulesCalls += 1;
        return ok(channel, requestId, { rules: [] });
      }
      if (channel === 'shanhai.permission.history.list') {
        historyCalls += 1;
        return ok(channel, requestId, { entries: [] });
      }
      return ok(channel, requestId, {});
    });

    const unsub = actions.subscribe();
    bridge.__emitPermissionChanged();
    await new Promise((r) => setTimeout(r, 0));

    expect(rulesCalls).toBe(1);
    expect(historyCalls).toBe(1);
    unsub();
    bridge.__emitPermissionChanged();
    await new Promise((r) => setTimeout(r, 0));
    expect(rulesCalls).toBe(1);
  });

  it('setEnabled 失败 → 回滚并展示 userMessage', async () => {
    const { bridge, store, actions } = setup();
    store.dispatch({
      type: 'list/set',
      rules: [
        {
          id: 'pr_1',
          scope: 'session',
          effect: 'allow',
          toolName: 'write_file',
          hitCount: 0,
          createdAt: '2026-10-01T00:00:00.000Z',
          enabled: true,
        },
      ],
    });
    bridge.setInvokeHandler(async (channel, _params, requestId) => ({
      channel,
      requestId: requestId as never,
      ok: false,
      error: { code: 'E_DENIED', userMessage: '磁盘只读', retryable: false } as never,
      at: new Date().toISOString() as never,
    }));

    await actions.setEnabled('pr_1', false);
    const state = store.getState();
    expect(state.rules[0]?.enabled).toBe(true);
    expect(state.error).toBe('磁盘只读');
  });

  it('setEnabled 成功 → 保留停用；found=false → 自动重拉规则', async () => {
    const { bridge, store, actions } = setup();
    store.dispatch({
      type: 'list/set',
      rules: [
        {
          id: 'pr_1',
          scope: 'session',
          effect: 'allow',
          toolName: 'write_file',
          hitCount: 0,
          createdAt: '2026-10-01T00:00:00.000Z',
          enabled: true,
        },
      ],
    });
    let rulesCalls = 0;
    bridge.setInvokeHandler(async (channel, _params, requestId) => {
      if (channel === 'shanhai.permission.rules.setEnabled') {
        return ok(channel, requestId, { ruleId: 'pr_1', enabled: false, found: false });
      }
      if (channel === 'shanhai.permission.rules.list') {
        rulesCalls += 1;
        return ok(channel, requestId, { rules: [] });
      }
      return ok(channel, requestId, {});
    });

    await actions.setEnabled('pr_1', false);
    expect(rulesCalls).toBe(1);
    expect(store.getState().rules).toEqual([]);
  });

  it('preview：非法 JSON 不发 IPC；合法 JSON 带 session/workspace 上下文并回填结果', async () => {
    const { bridge, store, actions } = setup();

    await actions.preview({ toolName: 'write_file', argsText: '{bad' });
    expect(bridge.invocations).toHaveLength(0);
    expect(store.getState().previewError).toBe('参数不是合法 JSON');

    let captured: unknown;
    bridge.setInvokeHandler(async (channel, params, requestId) => {
      if (channel === 'shanhai.permission.rules.preview') {
        captured = params;
        return ok(channel, requestId, {
          toolName: 'write_file',
          classKey: 'write_file|dir:src',
          final: 'allow',
          winnerRuleId: 'pr_1',
          candidates: [],
        });
      }
      return ok(channel, requestId, {});
    });

    await actions.preview({ toolName: 'write_file', argsText: '{"path":"src/a.ts"}' });
    expect(captured).toMatchObject({
      toolName: 'write_file',
      args: { path: 'src/a.ts' },
      sessionId: 'sess_1',
      workspaceRoot: '/ws',
    });
    expect(store.getState().preview).toMatchObject({ final: 'allow', winnerRuleId: 'pr_1' });
    expect(store.getState().previewBusy).toBe(false);
  });
});
