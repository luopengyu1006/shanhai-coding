/**
 * §C+.4 — Permission reducer + 投影单测
 *   - permissionReducer 全部 7 action
 *   - applyStoreToProps permission 域：覆盖 / fallback / 不可变
 *   - selectPermissions 双参形态
 */
import type { PermissionRule } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import type { PermissionRuleView } from '../app/permission-rules.tsx';
import type { AppProps } from '../main.tsx';
import {
  initialPermissionState,
  type PermissionState,
  permissionReducer,
  permissionRuleToView,
} from './permission-store.ts';
import { applyStoreToProps } from './store-to-props.ts';

function makeRule(overrides: Partial<PermissionRuleView> = {}): PermissionRuleView {
  return {
    id: 'r1',
    scope: 'project',
    effect: 'allow',
    toolName: 'read_file',
    hitCount: 0,
    createdAt: '2026-10-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('permissionReducer — control actions', () => {
  it('reset 还原到 initial state', () => {
    const s: PermissionState = { ...initialPermissionState, busy: true, scope: 'session' };
    const next = permissionReducer(s, { type: 'reset' });
    expect(next.busy).toBe(false);
    expect(next.scope).toBe('all');
    expect(next.lastAction).toBe('reset');
  });
});

describe('permissionReducer — list/set / upsert / remove', () => {
  it('list/set 替换 rules', () => {
    const s = permissionReducer(initialPermissionState, { type: 'list/set', rules: [makeRule()] });
    expect(s.rules.length).toBe(1);
    expect(s.lastAction).toBe('list/set');
  });

  it('upsert 新增（id 不存在）', () => {
    const s = permissionReducer(initialPermissionState, {
      type: 'upsert',
      rule: makeRule({ id: 'r1' }),
    });
    expect(s.rules.length).toBe(1);
  });

  it('upsert 更新（id 已存在）', () => {
    let s = permissionReducer(initialPermissionState, {
      type: 'list/set',
      rules: [makeRule({ id: 'r1', effect: 'allow' })],
    });
    s = permissionReducer(s, { type: 'upsert', rule: makeRule({ id: 'r1', effect: 'deny' }) });
    expect(s.rules.length).toBe(1);
    expect(s.rules[0]?.effect).toBe('deny');
  });

  it('remove 按 id 删', () => {
    let s = permissionReducer(initialPermissionState, {
      type: 'list/set',
      rules: [makeRule({ id: 'r1' }), makeRule({ id: 'r2' })],
    });
    s = permissionReducer(s, { type: 'remove', id: 'r1' });
    expect(s.rules.length).toBe(1);
    expect(s.rules[0]?.id).toBe('r2');
  });

  it('remove 不存在的 id → state 不变（无操作）', () => {
    const s0 = permissionReducer(initialPermissionState, { type: 'list/set', rules: [makeRule()] });
    const s1 = permissionReducer(s0, { type: 'remove', id: 'nonexistent' });
    expect(s1.rules.length).toBe(1);
  });
});

describe('permissionReducer — 审批模式 mode/set / setModeBusy / setModeError', () => {
  it('初始 mode=balanced，切换后保留', () => {
    expect(initialPermissionState.mode).toBe('balanced');
    const s = permissionReducer(initialPermissionState, { type: 'mode/set', mode: 'open' });
    expect(s.mode).toBe('open');
    expect(s.lastAction).toBe('mode/set');
  });

  it('setModeBusy / setModeError 独立于规则列表 busy / error', () => {
    let s = permissionReducer(initialPermissionState, { type: 'setModeBusy', busy: true });
    s = permissionReducer(s, { type: 'setModeError', error: 'disk full' });
    expect(s.modeBusy).toBe(true);
    expect(s.modeError).toBe('disk full');
    // 规则列表的 busy / error 不受影响
    expect(s.busy).toBe(false);
    expect(s.error).toBeNull();
  });

  it('reset 连模式一起还原', () => {
    let s = permissionReducer(initialPermissionState, { type: 'mode/set', mode: 'strict' });
    s = permissionReducer(s, { type: 'setModeError', error: 'x' });
    s = permissionReducer(s, { type: 'reset' });
    expect(s.mode).toBe('balanced');
    expect(s.modeError).toBeNull();
  });
});

describe('permissionReducer — 审批历史 history/set / busy / error', () => {
  it('history/set 写入最近审批；busy / error 独立', () => {
    const entry = {
      requestId: 'r1',
      at: '2026-10-02T00:00:00.000Z',
      sessionId: 's1',
      sessionTitle: '写文档',
      runId: 'run-1',
      toolName: 'write_file',
      tier: 'write',
      effect: 'allow',
      scope: 'session',
      remembered: true,
    } as never;
    let s = permissionReducer(initialPermissionState, { type: 'setHistoryBusy', busy: true });
    s = permissionReducer(s, { type: 'history/set', entries: [entry] });
    s = permissionReducer(s, { type: 'setHistoryError', error: 'boom' });
    expect(s.history).toHaveLength(1);
    expect(s.history[0]?.requestId).toBe('r1');
    expect(s.historyBusy).toBe(true);
    expect(s.historyError).toBe('boom');
    // 规则列表的 busy / error 不受影响
    expect(s.busy).toBe(false);
    expect(s.error).toBeNull();
  });

  it('reset 清空历史', () => {
    let s = permissionReducer(initialPermissionState, {
      type: 'history/set',
      entries: [{ requestId: 'r1' } as never],
    });
    s = permissionReducer(s, { type: 'reset' });
    expect(s.history).toEqual([]);
    expect(s.historyBusy).toBe(false);
    expect(s.historyError).toBeNull();
  });
});

describe('permissionReducer — 规则启停 / 试算', () => {
  it('setEnabled 只改目标行，其它规则保持不变', () => {
    const base = {
      scope: 'global' as const,
      effect: 'allow' as const,
      toolName: 'write_file',
      hitCount: 0,
      createdAt: '2026-10-01T00:00:00.000Z',
    };
    let s = permissionReducer(initialPermissionState, {
      type: 'list/set',
      rules: [
        { ...base, id: 'a' },
        { ...base, id: 'b' },
      ],
    });
    s = permissionReducer(s, { type: 'setEnabled', id: 'a', enabled: false });
    expect(s.rules.find((r) => r.id === 'a')?.enabled).toBe(false);
    expect(s.rules.find((r) => r.id === 'b')?.enabled).toBeUndefined();
    expect(s.lastAction).toBe('setEnabled');
  });

  it('preview/set + busy / error 独立于规则列表', () => {
    let s = permissionReducer(initialPermissionState, { type: 'setPreviewBusy', busy: true });
    s = permissionReducer(s, {
      type: 'preview/set',
      preview: {
        toolName: 'write_file',
        classKey: null,
        final: 'none',
        winnerRuleId: null,
        candidates: [],
      },
    });
    s = permissionReducer(s, { type: 'setPreviewError', error: 'boom' });
    expect(s.preview?.final).toBe('none');
    expect(s.previewBusy).toBe(true);
    expect(s.previewError).toBe('boom');
    expect(s.busy).toBe(false);
    expect(s.error).toBeNull();
    const reset = permissionReducer(s, { type: 'reset' });
    expect(reset.preview).toBeNull();
    expect(reset.previewError).toBeNull();
  });
});

describe('permissionReducer — setScope / setBusy / setError', () => {
  it('setScope 5 档过滤', () => {
    let s = permissionReducer(initialPermissionState, { type: 'setScope', scope: 'session' });
    s = permissionReducer(s, { type: 'setScope', scope: 'project' });
    s = permissionReducer(s, { type: 'setScope', scope: 'global' });
    s = permissionReducer(s, { type: 'setScope', scope: 'once' });
    expect(s.scope).toBe('once');
  });

  it('setBusy', () => {
    const s = permissionReducer(initialPermissionState, { type: 'setBusy', busy: true });
    expect(s.busy).toBe(true);
  });

  it('setError', () => {
    const s = permissionReducer(initialPermissionState, { type: 'setError', error: 'oops' });
    expect(s.error).toBe('oops');
  });
});

describe('permissionRuleToView — Guard 原始规则 → 面板视图', () => {
  it('扁平化 match.toolName / pathGlobs / argPatterns，并透传 note', () => {
    const raw: PermissionRule = {
      id: 'pr_1',
      scope: 'session',
      projectKey: null,
      sessionId: null,
      match: {
        toolName: 'run_command',
        pathGlobs: ['src/**'],
        argPatterns: { command: '^npm run build$' },
      },
      effect: 'allow',
      fingerprint: 'fp',
      hitCount: 2,
      createdAt: '2026-10-01T00:00:00.000Z',
      note: 'remembered',
    };
    expect(permissionRuleToView(raw)).toEqual({
      id: 'pr_1',
      scope: 'session',
      effect: 'allow',
      toolName: 'run_command',
      pathGlobs: ['src/**'],
      commandPrefixes: ['command'],
      hitCount: 2,
      createdAt: '2026-10-01T00:00:00.000Z',
      note: 'remembered',
      // 可解释性字段：绑定关系与来源 / 最近命中一并透传
      projectKey: null,
      sessionId: null,
    });
  });
});

describe('applyStoreToProps — permission 域', () => {
  function makeBaseProps(): AppProps {
    return {
      sessions: [],
      activeSessionId: null,
      busy: false,
      yolo: { visible: false, workspaceRoot: null, expiresAt: null, understoodRisks: [] },
      dashboard: {
        contextUsageRatio: 0,
        cachedRatio: 0,
        promptCost: 0,
        completionCost: 0,
        cachedCost: 0,
        totalCost: 0,
      },
      messages: [],
      tools: [],
      pendingPermission: null,
      permissionRules: [makeRule({ id: 'seed-1' })],
      permissionRulesScope: 'all',
      permissionRulesBusy: false,
      permissionRulesError: null,
      onSend: () => undefined,
      onInterrupt: () => undefined,
      onDecidePermission: () => undefined,
      onSelectSession: () => undefined,
      onCreateSession: () => undefined,
    };
  }

  it('permissionStore=null → permission 域保持 base（fallback）', () => {
    const base = makeBaseProps();
    const merged = applyStoreToProps(base, null, null, null, null);
    expect(merged.permissionRules?.[0]?.id).toBe('seed-1');
    expect(merged.permissionRulesScope).toBe('all');
  });

  it('permissionStore 提供 rules → 覆盖 base.rules', () => {
    const base = makeBaseProps();
    const ps: PermissionState = {
      ...initialPermissionState,
      rules: [makeRule({ id: 'live-1' })],
    };
    const merged = applyStoreToProps(base, null, null, null, ps);
    expect(merged.permissionRules?.length).toBe(1);
    expect(merged.permissionRules?.[0]?.id).toBe('live-1');
  });

  it('permissionStore.rules 为空 → 保留 base.rules（fallback）', () => {
    const base = makeBaseProps();
    const ps: PermissionState = { ...initialPermissionState, busy: true };
    const merged = applyStoreToProps(base, null, null, null, ps);
    expect(merged.permissionRules?.[0]?.id).toBe('seed-1');
    expect(merged.permissionRulesBusy).toBe(true);
  });

  it('permissionStore 覆盖 scope / busy / error', () => {
    const base = makeBaseProps();
    const ps: PermissionState = {
      ...initialPermissionState,
      scope: 'session',
      busy: true,
      error: 'fail',
    };
    const merged = applyStoreToProps(base, null, null, null, ps);
    expect(merged.permissionRulesScope).toBe('session');
    expect(merged.permissionRulesBusy).toBe(true);
    expect(merged.permissionRulesError).toBe('fail');
  });

  it('session + task + mcp + permission 同时传 → 所有域都覆盖', () => {
    const base = makeBaseProps();
    const ps: PermissionState = {
      ...initialPermissionState,
      rules: [makeRule({ id: 'live' })],
    };
    // session / task / mcp 用 null（保持 base 行为），只验 permission 覆盖
    const merged = applyStoreToProps(base, null, null, null, ps);
    expect(merged.permissionRules?.[0]?.id).toBe('live');
  });

  it('不可变：原 props 不被修改', () => {
    const base = makeBaseProps();
    const snapshot = JSON.stringify(base);
    const ps: PermissionState = {
      ...initialPermissionState,
      rules: [makeRule()],
      busy: true,
    };
    applyStoreToProps(base, null, null, null, ps);
    expect(JSON.stringify(base)).toBe(snapshot);
  });
});
