import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GuardDecisionEvent } from '@shanhai/guard';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PermissionAuditLog } from './permission-audit.ts';

function event(overrides: Partial<GuardDecisionEvent>): GuardDecisionEvent {
  return {
    at: '2026-10-30T00:00:00.000Z',
    toolName: 'run_command',
    tier: 'execute',
    mode: 'balanced',
    outcome: 'ask',
    promptLevel: 'modal',
    ...overrides,
  } as GuardDecisionEvent;
}

describe('权限决策审计', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-audit-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('按 classKey 聚合，并给出高批准率的候选规则', () => {
    const audit = new PermissionAuditLog(join(dir, 'audit.jsonl'));
    audit.record(event({ classKey: 'run_command|cmd:npm test' }));
    audit.record(event({ classKey: 'run_command|cmd:npm test' }));
    audit.recordHuman({
      at: '2026-10-30T00:00:01.000Z',
      toolName: 'run_command',
      classKey: 'run_command|cmd:npm test',
      effect: 'allow',
      scope: 'once',
    });
    audit.recordHuman({
      at: '2026-10-30T00:00:02.000Z',
      toolName: 'run_command',
      classKey: 'run_command|cmd:npm test',
      effect: 'allow',
      scope: 'once',
    });

    const summary = audit.summary();
    expect(summary.total).toBe(4);
    expect(summary.rows[0]?.asks).toBe(2);
    expect(summary.rows[0]?.userAllows).toBe(2);
    expect(summary.ruleCandidates).toEqual([
      {
        classKey: 'run_command|cmd:npm test',
        toolName: 'run_command',
        approvalRate: 1,
        approvals: 2,
      },
    ]);
  });

  it('notice 单独计数，且不进入「被打断」计数', () => {
    const audit = new PermissionAuditLog(join(dir, 'audit.jsonl'));
    audit.record(event({ classKey: 'write_file|dir:src', promptLevel: 'notice' }));
    const row = audit.summary().rows[0];
    expect(row?.notices).toBe(1);
    expect(row?.asks).toBe(0);
  });

  it('JSONL 落盘可读', () => {
    const path = join(dir, 'audit.jsonl');
    const audit = new PermissionAuditLog(path);
    audit.record(event({ classKey: 'x' }));
    expect(readFileSync(path, 'utf8')).toContain('"phase":"guard"');
  });
});
