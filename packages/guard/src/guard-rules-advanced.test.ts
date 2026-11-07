/**
 * 规则可解释性 / 启停 / 试算（设置页排障能力）的回归测试。
 *
 *   锁定三条不变量：
 *     1) addRule 缺省 source=user；远端规则显式 source=remote
 *     2) 命中规则时写 lastHitAt（供「最近命中」展示），停用规则不参与判定
 *     3) preview 与 authorize 走同一条加工链，但 preview 是纯只读（不改 hitCount）
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuthorizeRequest, PermissionDetail, PermissionTier } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Guard } from './guard.ts';

const FIXED_NOW = Date.parse('2026-11-07T10:00:00.000Z');

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'shanhai-guard-adv-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function detail(tool: string, tier: PermissionTier, args: unknown): PermissionDetail {
  return { tool, toolName: tool, tier, args: args as Record<string, unknown> };
}

function writeReq(): AuthorizeRequest {
  return {
    detail: detail('write_file', 'write', { path: join(root, 'src', 'a.ts') }),
  };
}

describe('Guard — 规则来源 / 最近命中 / 启停 / 试算', () => {
  it('addRule 缺省 source=user；显式 source=remote 保留', async () => {
    const g = new Guard({ workspaceRoot: root });
    const mine = await g.addRule({
      scope: 'global',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });
    expect(mine.source).toBe('user');

    const remote = await g.addRule({
      scope: 'global',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'read_file' },
      effect: 'allow',
      fingerprint: '',
      source: 'remote',
    });
    expect(remote.source).toBe('remote');
  });

  it('命中规则 → hitCount+1 且 lastHitAt 写入', async () => {
    const g = new Guard({ workspaceRoot: root, now: () => FIXED_NOW });
    const rule = await g.addRule({
      scope: 'global',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });
    const out = await g.authorize(writeReq());
    expect(out).toMatchObject({ allowed: true, via: 'rule', ruleId: rule.id });
    const listed = g.listRules().find((r) => r.id === rule.id);
    expect(listed?.hitCount).toBe(1);
    expect(listed?.lastHitAt).toBe('2026-11-07T10:00:00.000Z');
  });

  it('setRuleEnabled(false) → 规则不再命中；重新启用后恢复；未知 id 返回 false', async () => {
    const g = new Guard({ workspaceRoot: root });
    const rule = await g.addRule({
      scope: 'global',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });

    expect(g.setRuleEnabled(rule.id, false)).toBe(true);
    const off = await g.authorize(writeReq());
    expect(off.allowed).not.toBe(true);

    expect(g.setRuleEnabled(rule.id, true)).toBe(true);
    const on = await g.authorize(writeReq());
    expect(on).toMatchObject({ allowed: true, via: 'rule', ruleId: rule.id });

    expect(g.setRuleEnabled('pr_missing', true)).toBe(false);
  });

  it('preview 复刻规则层结论（deny-overrides）且不修改 hitCount', async () => {
    const g = new Guard({ workspaceRoot: root });
    const allow = await g.addRule({
      scope: 'global',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });
    const deny = await g.addRule({
      scope: 'global',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'write_file' },
      effect: 'deny',
      fingerprint: '',
    });
    const other = await g.addRule({
      scope: 'global',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'read_file' },
      effect: 'allow',
      fingerprint: '',
    });

    const preview = g.preview(writeReq());
    expect(preview.final).toBe('deny');
    expect(preview.winnerRuleId).toBe(deny.id);
    expect(preview.candidates).toHaveLength(3);
    expect(preview.candidates.find((c) => c.ruleId === deny.id)?.selected).toBe(true);
    expect(preview.candidates.find((c) => c.ruleId === allow.id)?.matched).toBe(true);
    expect(preview.candidates.find((c) => c.ruleId === other.id)?.matched).toBe(false);
    // 只读：命中次数不变
    expect(g.listRules().every((r) => r.hitCount === 0)).toBe(true);
    // 真实判定仍是 deny（与试算一致）
    const out = await g.authorize(writeReq());
    expect(out.allowed).toBe(false);
  });

  it('preview 标记停用 / 范围不适用的候选但不选中', async () => {
    const g = new Guard({ workspaceRoot: root });
    const disabled = await g.addRule({
      scope: 'global',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
      enabled: false,
    });
    const sessionRule = await g.addRule({
      scope: 'session',
      projectKey: null,
      sessionId: 'sess_other' as never,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });
    const preview = g.preview(writeReq());
    expect(preview.final).toBe('none');
    expect(preview.winnerRuleId).toBeNull();
    const d = preview.candidates.find((c) => c.ruleId === disabled.id);
    const s = preview.candidates.find((c) => c.ruleId === sessionRule.id);
    expect(d).toMatchObject({ enabled: false, matched: true, selected: false });
    expect(s).toMatchObject({ enabled: true, applies: false, selected: false });
  });
});
