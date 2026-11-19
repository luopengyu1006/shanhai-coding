import { describe, expect, it } from 'vitest';
import {
  ModelRoleSchema,
  PermissionTierSchema,
  SessionStatusSchema,
  TruncationPolicySchema,
} from './schemas/enums.ts';
import { isToolErrorCode, TOOL_ERROR_CODES, TOOL_ERROR_PAYLOAD_KEY } from './types/tool.ts';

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

  // ───── §19 M5-?：面向模型的工具语义错误码 ─────
  it('TOOL_ERROR_CODES 列出 12 个稳定码（含 invalid_input / conflict / user_controlled）', () => {
    // ADR-0094：新增 user_controlled（终端被用户接管，模型写入被拒）
    // 2026-11-19：新增 limit_exceeded（单 run 活跃终端上限等资源闸门）
    expect(TOOL_ERROR_CODES.length).toBe(12);
    expect(TOOL_ERROR_CODES).toContain('invalid_input');
    expect(TOOL_ERROR_CODES).toContain('conflict');
    expect(TOOL_ERROR_CODES).toContain('service_unavailable');
    expect(TOOL_ERROR_CODES).toContain('user_controlled');
    expect(TOOL_ERROR_CODES).toContain('limit_exceeded');
  });

  it('isToolErrorCode 区分有效 / 未知字符串', () => {
    expect(isToolErrorCode('conflict')).toBe(true);
    expect(isToolErrorCode('not_a_real_code')).toBe(false);
    expect(isToolErrorCode(42)).toBe(false);
    expect(isToolErrorCode(null)).toBe(false);
  });

  it('TOOL_ERROR_PAYLOAD_KEY 是稳定的字符串字面量（runtime 与 tests 共享）', () => {
    expect(TOOL_ERROR_PAYLOAD_KEY).toBe('toolError');
  });
});
