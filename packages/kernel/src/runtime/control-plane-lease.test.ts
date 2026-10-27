import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertWorkspaceFree,
  CONTROL_PLANE_LEASE_REL,
  CONTROL_PLANE_OWN_RUN_ENV,
  readControlPlaneLease,
  WorkspaceBusyError,
} from './control-plane-lease.ts';

let workspace: string;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'shanhai-lease-'));
  delete process.env[CONTROL_PLANE_OWN_RUN_ENV];
});

afterEach(() => {
  delete process.env[CONTROL_PLANE_OWN_RUN_ENV];
  rmSync(workspace, { recursive: true, force: true });
});

function writeLease(payload: Record<string, unknown>): void {
  const path = join(workspace, CONTROL_PLANE_LEASE_REL);
  mkdirSync(join(workspace, '.agenthub'), { recursive: true });
  writeFileSync(path, JSON.stringify(payload), 'utf8');
}

function lease(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    owner: 'agenthub',
    run_id: 'run-1',
    pid: 4242,
    workspace_root: workspace,
    started_at: '2026-10-27T00:00:00.000Z',
    heartbeat_at: Date.now() / 1000,
    ...overrides,
  };
}

describe('readControlPlaneLease', () => {
  it('reports absent when no marker exists', () => {
    expect(readControlPlaneLease(workspace)).toEqual({
      active: false,
      lease: null,
      reason: 'absent',
    });
  });

  it('treats a fresh marker with a live pid as active', () => {
    writeLease(lease());
    const state = readControlPlaneLease(workspace, { isAlive: () => true });
    expect(state.active).toBe(true);
    expect(state.lease?.run_id).toBe('run-1');
  });

  it('ignores a marker whose heartbeat expired', () => {
    writeLease(lease({ heartbeat_at: Date.now() / 1000 - 61 }));
    const state = readControlPlaneLease(workspace, { isAlive: () => true });
    expect(state.active).toBe(false);
    expect(state.reason).toBe('stale');
  });

  it('ignores a marker whose owner pid is gone', () => {
    writeLease(lease());
    const state = readControlPlaneLease(workspace, { isAlive: () => false });
    expect(state.active).toBe(false);
    expect(state.reason).toBe('stale');
  });

  it('ignores a marker that belongs to the run this process was dispatched for', () => {
    writeLease(lease());
    process.env[CONTROL_PLANE_OWN_RUN_ENV] = 'run-1';
    const state = readControlPlaneLease(workspace, { isAlive: () => true });
    expect(state.active).toBe(false);
    expect(state.reason).toBe('owned');

    process.env[CONTROL_PLANE_OWN_RUN_ENV] = 'run-2';
    expect(readControlPlaneLease(workspace, { isAlive: () => true }).active).toBe(true);
  });

  it('ignores malformed markers', () => {
    const path = join(workspace, CONTROL_PLANE_LEASE_REL);
    mkdirSync(join(workspace, '.agenthub'), { recursive: true });
    writeFileSync(path, '{not json', 'utf8');
    expect(readControlPlaneLease(workspace).reason).toBe('invalid');

    writeLease({ owner: 'agenthub' });
    expect(readControlPlaneLease(workspace).reason).toBe('invalid');
  });
});

describe('assertWorkspaceFree', () => {
  it('does nothing without an active lease', () => {
    expect(() => assertWorkspaceFree(workspace)).not.toThrow();
  });

  it('throws WorkspaceBusyError naming the owning run', () => {
    writeLease(lease());
    expect(() => assertWorkspaceFree(workspace, { isAlive: () => true })).toThrow(
      WorkspaceBusyError,
    );
    try {
      assertWorkspaceFree(workspace, { isAlive: () => true });
    } catch (error) {
      expect((error as WorkspaceBusyError).code).toBe('E_WORKSPACE_BUSY');
      expect((error as WorkspaceBusyError).lease.run_id).toBe('run-1');
      expect((error as WorkspaceBusyError).message).toContain('run-1');
    }
  });
});
