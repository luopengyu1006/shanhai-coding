/**
 * 规则作用域（session / project / global / run）与持久化的回归测试。
 *
 *   背景：v1.93 之前 Guard.matchesRule 不看 scope 绑定，`本会话允许` 在进程内
 *   等价于全局；规则也只存在内存里，重启即丢。这里锁定两条不变量：
 *     1) 规则只在其绑定范围内生效（缺绑定 fail-closed）
 *     2) session / project / global 规则可落盘并在新进程恢复
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AuthorizeRequest,
  PermissionDetail,
  PermissionTier,
  RunId,
  SessionId,
} from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Guard } from './guard.ts';
import { FilePermissionRuleStore } from './rule-store.ts';

const SID_A = 'sess-a' as unknown as SessionId;
const SID_B = 'sess-b' as unknown as SessionId;
const RUN_1 = 'run-1' as unknown as RunId;
const RUN_2 = 'run-2' as unknown as RunId;

function detail(tool: string, tier: PermissionTier, args: unknown): PermissionDetail {
  return { tool, toolName: tool, tier, args: args as Record<string, unknown> };
}

interface ReqExtra {
  sessionId?: SessionId;
  workspaceRoot?: string;
}

function req(
  tool: string,
  tier: PermissionTier,
  args: unknown,
  extra: ReqExtra = {},
): AuthorizeRequest {
  return {
    detail: detail(tool, tier, args),
    ...(extra.sessionId !== undefined ? { sessionId: extra.sessionId } : {}),
    ...(extra.workspaceRoot !== undefined ? { workspaceRoot: extra.workspaceRoot } : {}),
  };
}

const writeReq = (extra: ReqExtra = {}): AuthorizeRequest =>
  req('write_file', 'write', { path: 'src/x.ts' }, extra);

const readReq = (extra: ReqExtra = {}): AuthorizeRequest =>
  req('read_file', 'read', { path: 'src/x.ts' }, extra);

let rootA: string;
let rootB: string;
let dataDir: string;

beforeEach(() => {
  rootA = mkdtempSync(join(tmpdir(), 'shanhai-scope-a-'));
  rootB = mkdtempSync(join(tmpdir(), 'shanhai-scope-b-'));
  dataDir = mkdtempSync(join(tmpdir(), 'shanhai-rule-data-'));
});
afterEach(() => {
  for (const dir of [rootA, rootB, dataDir]) rmSync(dir, { recursive: true, force: true });
});

describe('Guard — 规则 scope 绑定', () => {
  it('session 规则只对绑定会话生效（含缓存不串会话）', async () => {
    const g = new Guard({ workspaceRoot: rootA });
    await g.addRule({
      scope: 'session',
      projectKey: null,
      sessionId: SID_A,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });
    const allowed = await g.authorize(writeReq({ sessionId: SID_A }));
    expect(allowed).toMatchObject({ allowed: true, via: 'rule' });

    // 同项目、不同会话：不能复用 A 的允许（缓存键带 sessionId）
    const other = await g.authorize(writeReq({ sessionId: SID_B }));
    expect(other.allowed).toBe('ask');
    // 没有 sessionId 的调用也不能命中
    const anonymous = await g.authorize(writeReq());
    expect(anonymous.allowed).toBe('ask');
  });

  it('project 规则只对绑定项目生效', async () => {
    const g = new Guard({ workspaceRoot: rootA });
    await g.addRule({
      scope: 'project',
      projectKey: g.projectKeyFor(rootA),
      sessionId: null,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });
    expect((await g.authorize(writeReq({ workspaceRoot: rootA }))).allowed).toBe(true);
    expect((await g.authorize(writeReq({ workspaceRoot: rootB }))).allowed).toBe('ask');
  });

  it('global 规则跨会话 / 跨项目生效', async () => {
    const g = new Guard({ workspaceRoot: rootA });
    await g.addRule({
      scope: 'global',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });
    expect((await g.authorize(writeReq())).allowed).toBe(true);
    expect((await g.authorize(writeReq({ sessionId: SID_A }))).allowed).toBe(true);
    expect((await g.authorize(writeReq({ workspaceRoot: rootB }))).allowed).toBe(true);
  });

  it('缺绑定的 session / project 规则一律不生效（fail-closed）', async () => {
    const g = new Guard({ workspaceRoot: rootA });
    await g.addRule({
      scope: 'session',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });
    await g.addRule({
      scope: 'project',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'read_file' },
      effect: 'deny',
      fingerprint: '',
    });
    expect((await g.authorize(writeReq({ sessionId: SID_A }))).allowed).toBe('ask');
    expect((await g.authorize(readReq({ sessionId: SID_A }))).allowed).toBe(true);
  });

  it('deny 规则同样受 scope 限制', async () => {
    const g = new Guard({ workspaceRoot: rootA });
    await g.addRule({
      scope: 'session',
      projectKey: null,
      sessionId: SID_A,
      match: { toolName: 'read_file' },
      effect: 'deny',
      fingerprint: '',
    });
    expect((await g.authorize(readReq({ sessionId: SID_A }))).allowed).toBe(false);
    expect((await g.authorize(readReq({ sessionId: SID_B }))).allowed).toBe(true);
  });

  it('run 规则要求 sessionId + runId 同时匹配', async () => {
    const g = new Guard({ workspaceRoot: rootA });
    await g.addRule({
      scope: 'run',
      projectKey: null,
      sessionId: SID_A,
      runId: RUN_1,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });
    expect((await g.authorize({ ...writeReq({ sessionId: SID_A }), runId: RUN_1 })).allowed).toBe(
      true,
    );
    expect((await g.authorize({ ...writeReq({ sessionId: SID_A }), runId: RUN_2 })).allowed).toBe(
      'ask',
    );
  });
});

describe('Guard — 规则优先级（deny-overrides / ask / scope 具体度）', () => {
  it('deny-overrides：先加 allow 后加 deny 仍然拒绝（不依赖插入顺序）', async () => {
    const g = new Guard({ workspaceRoot: rootA });
    await g.addRule({
      scope: 'global',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });
    await g.addRule({
      scope: 'global',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'write_file' },
      effect: 'deny',
      fingerprint: '',
    });
    const out = await g.authorize(writeReq());
    expect(out).toMatchObject({ allowed: false, reason: 'denied_by_rule' });
  });

  it('open 模式：ask 规则不再弹窗，deny 规则仍然生效', async () => {
    const g = new Guard({ workspaceRoot: rootA, mode: 'open' });
    await g.addRule({
      scope: 'global',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });
    await g.addRule({
      scope: 'global',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'write_file' },
      effect: 'ask',
      fingerprint: '',
    });
    // open = 全部自动放行：历史 ask 规则不能继续打断
    const out = await g.authorize(writeReq());
    expect(out).toMatchObject({ allowed: true, via: 'mode_open' });

    // 显式 deny 仍然优先（拒绝不需要弹窗，也不打断任务）
    await g.addRule({
      scope: 'global',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'write_file' },
      effect: 'deny',
      fingerprint: '',
    });
    expect(await g.authorize(writeReq())).toMatchObject({
      allowed: false,
      reason: 'denied_by_rule',
    });
  });

  it('多条 allow 冲突 → 取 scope 更具体的一条（session > global）', async () => {
    const g = new Guard({ workspaceRoot: rootA });
    const globalRule = await g.addRule({
      scope: 'global',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });
    const sessionRule = await g.addRule({
      scope: 'session',
      projectKey: null,
      sessionId: SID_A,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });
    const out = await g.authorize(writeReq({ sessionId: SID_A }));
    expect(out).toMatchObject({ allowed: true, via: 'rule', ruleId: sessionRule.id });
    // 只对胜出规则累加 hitCount
    const rules = g.listRules();
    expect(rules.find((r) => r.id === sessionRule.id)?.hitCount).toBe(1);
    expect(rules.find((r) => r.id === globalRule.id)?.hitCount).toBe(0);
  });

  it('deny 命中同样累加 hitCount', async () => {
    const g = new Guard({ workspaceRoot: rootA });
    const rule = await g.addRule({
      scope: 'global',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'read_file' },
      effect: 'deny',
      fingerprint: '',
    });
    await g.authorize(readReq());
    expect(g.listRules().find((r) => r.id === rule.id)?.hitCount).toBe(1);
  });
});

describe('Guard — 会话删除级联清理', () => {
  it('removeRulesForSessions 只删绑定该会话的规则，并持久化', async () => {
    const g1 = new Guard({
      workspaceRoot: rootA,
      ruleStore: new FilePermissionRuleStore({ dataDir }),
    });
    await g1.addRule({
      scope: 'session',
      projectKey: null,
      sessionId: SID_A,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });
    await g1.addRule({
      scope: 'session',
      projectKey: null,
      sessionId: SID_B,
      match: { toolName: 'read_file' },
      effect: 'allow',
      fingerprint: '',
    });
    await g1.addRule({
      scope: 'global',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'run_command' },
      effect: 'allow',
      fingerprint: '',
    });

    expect(g1.removeRulesForSessions([SID_A])).toBe(1);
    expect(
      g1
        .listRules()
        .map((r) => r.sessionId ?? 'global')
        .sort(),
    ).toEqual([SID_B, 'global'].sort());

    const g2 = new Guard({
      workspaceRoot: rootA,
      ruleStore: new FilePermissionRuleStore({ dataDir }),
    });
    expect(g2.listRules()).toHaveLength(2);
  });

  it('removeSessionRules 清空 session / run，保留 project / global', async () => {
    const g = new Guard({ workspaceRoot: rootA });
    await g.addRule({
      scope: 'session',
      projectKey: null,
      sessionId: SID_A,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });
    await g.addRule({
      scope: 'run',
      projectKey: null,
      sessionId: SID_A,
      runId: RUN_1,
      match: { toolName: 'run_command' },
      effect: 'allow',
      fingerprint: '',
    });
    await g.addRule({
      scope: 'project',
      projectKey: g.projectKeyFor(rootA),
      sessionId: null,
      match: { toolName: 'read_file' },
      effect: 'allow',
      fingerprint: '',
    });
    await g.addRule({
      scope: 'global',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });

    expect(g.removeSessionRules()).toBe(2);
    expect(
      g
        .listRules()
        .map((r) => r.scope)
        .sort(),
    ).toEqual(['global', 'project']);
  });

  it('规则增删触发 onRulesChanged（供 renderer 实时刷新）', async () => {
    const onRulesChanged = vi.fn();
    const g = new Guard({ workspaceRoot: rootA, onRulesChanged });
    const rule = await g.addRule({
      scope: 'session',
      projectKey: null,
      sessionId: SID_A,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });
    expect(onRulesChanged).toHaveBeenCalledTimes(1);
    await g.removeRule(rule.id);
    expect(onRulesChanged).toHaveBeenCalledTimes(2);
    // 无变化的级联清理不触发
    g.removeRulesForSessions([SID_A]);
    expect(onRulesChanged).toHaveBeenCalledTimes(2);
  });
});

describe('Guard — 规则持久化', () => {
  it('addRule → 新 Guard 恢复（session / project / global）', async () => {
    const g1 = new Guard({
      workspaceRoot: rootA,
      ruleStore: new FilePermissionRuleStore({ dataDir }),
    });
    await g1.addRule({
      scope: 'session',
      projectKey: null,
      sessionId: SID_A,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });
    await g1.addRule({
      scope: 'project',
      projectKey: g1.projectKeyFor(rootA),
      sessionId: null,
      match: { toolName: 'run_command' },
      effect: 'allow',
      fingerprint: '',
    });

    const g2 = new Guard({
      workspaceRoot: rootA,
      ruleStore: new FilePermissionRuleStore({ dataDir }),
    });
    expect(
      g2
        .listRules()
        .map((r) => r.scope)
        .sort(),
    ).toEqual(['project', 'session']);
    expect((await g2.authorize(writeReq({ sessionId: SID_A }))).allowed).toBe(true);
    // 持久化后重新计算 projectKey 仍能命中（不依赖进程内状态）
    expect(g2.listRules('project')[0]?.projectKey).toBe(g1.projectKeyFor(rootA));
  });

  it('removeRule 后新 Guard 不再看到该规则', async () => {
    const g1 = new Guard({
      workspaceRoot: rootA,
      ruleStore: new FilePermissionRuleStore({ dataDir }),
    });
    const rule = await g1.addRule({
      scope: 'global',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });
    await g1.removeRule(rule.id);

    const g2 = new Guard({
      workspaceRoot: rootA,
      ruleStore: new FilePermissionRuleStore({ dataDir }),
    });
    expect(g2.listRules()).toEqual([]);
  });

  it('hitCount 经 flush 落盘并恢复', async () => {
    const g1 = new Guard({
      workspaceRoot: rootA,
      ruleStore: new FilePermissionRuleStore({ dataDir }),
    });
    await g1.addRule({
      scope: 'global',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });
    expect((await g1.authorize(writeReq())).allowed).toBe(true);
    g1.flushRuleStore();

    const g2 = new Guard({
      workspaceRoot: rootA,
      ruleStore: new FilePermissionRuleStore({ dataDir }),
    });
    expect(g2.listRules()[0]?.hitCount).toBe(1);
  });

  it('once / run 规则不落盘', async () => {
    const g1 = new Guard({
      workspaceRoot: rootA,
      ruleStore: new FilePermissionRuleStore({ dataDir }),
    });
    await g1.addRule({
      scope: 'run',
      projectKey: null,
      sessionId: SID_A,
      runId: RUN_1,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });
    await g1.addRule({
      scope: 'once',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'read_file' },
      effect: 'allow',
      fingerprint: '',
    });
    const g2 = new Guard({
      workspaceRoot: rootA,
      ruleStore: new FilePermissionRuleStore({ dataDir }),
    });
    expect(g2.listRules()).toEqual([]);
  });
});
