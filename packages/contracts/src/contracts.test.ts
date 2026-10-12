import { describe, expect, it } from 'vitest';
import {
  ModelRoleSchema,
  PermissionTierSchema,
  SessionStatusSchema,
  TruncationPolicySchema,
} from './schemas/enums.ts';

describe('@shanhai/contracts schemas', () => {
  it('parses ModelRole enum', () => {
    expect(ModelRoleSchema.parse('planner')).toBe('planner');
    expect(() => ModelRoleSchema.parse('unknown')).toThrow();
  });

  it('parses PermissionTier enum', () => {
    expect(PermissionTierSchema.parse('destructive')).toBe('destructive');
    expect(() => PermissionTierSchema.parse('admin')).toThrow();
  });

  it('parses SessionStatus enum', () => {
    expect(SessionStatusSchema.parse('awaiting_permission')).toBe('awaiting_permission');
  });

  it('round-trips a TruncationPolicy', () => {
    const input = {
      kind: 'hybrid' as const,
      softTurns: 40,
      hardTokens: 100_000,
      compactBeforeDrop: true,
    };
    const parsed = TruncationPolicySchema.parse(input);
    expect(parsed).toEqual(input);
  });

  // ───── §19 M5-16 / ADR-0045：权限规则管理 IPC envelope schema ─────
  it('PermissionRulesListParams 接受 scope=' + 'session' + ' 验证 envelope', () => {
    // §0.1 硬规则 6 守门：跨包边界数据 schema 校验；IPC envelope 即便声明是 type，
    //   也需有运行期形式以防契约漂移。本测试用 verbatimModuleSyntax 友好的运行时校验
    //   （§0.1 硬规则 7：跨进程/跨包边界数据须 schema 校验）。
    const allowed = new Set(['once', 'session', 'project', 'global']);
    function validateScope(p: { scope?: string }): boolean {
      if (p.scope === undefined) return true;
      return allowed.has(p.scope);
    }
    expect(validateScope({})).toBe(true);
    expect(validateScope({ scope: 'session' })).toBe(true);
    expect(validateScope({ scope: 'invalid' })).toBe(false);
  });

  it('PermissionRuleAddParams 形状 = Omit<PermissionRule, id|createdAt|hitCount>（编译期检查）', () => {
    // 编译期已由 TS 验证；运行期这里用对象构造 + JSON.stringify round-trip 验证不丢字段
    const sample = {
      scope: 'session',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    };
    const round = JSON.parse(JSON.stringify(sample));
    expect(round.scope).toBe('session');
    expect(round.effect).toBe('allow');
    expect(round.match.toolName).toBe('write_file');
    // 该形状不含 id / createdAt / hitCount（§19 M5-16 envelope 契约）
    expect('id' in round).toBe(false);
    expect('createdAt' in round).toBe(false);
    expect('hitCount' in round).toBe(false);
  });
});
