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
});
