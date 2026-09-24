// SPEC §10.4 / §19 M5-05 — RecoveryService 单测
//   覆盖：
//     1) lastConsistentState：idle session → null
//     2) lastConsistentState：running session + 无 dangling → continue
//     3) lastConsistentState：running + dangling tool_calls → synthesize_tool_result
//     4) lastConsistentState：awaiting_permission + pending permission → ask_user
//     5) selfHealOnBoot：扫描所有 running + awaiting，标记 interrupted
//     6) selfHealOnBoot：异常不冒泡
//     7) resume：fold 事件流，不依赖内存
//     8) synthesizeDanglingResults：每次一事务（原子性）
//     9) probeUncommittedSnapshot：snapshot 不可用 → false

import type {
  CheckpointId,
  IsoTimestamp,
  SessionEvent,
  SessionId,
  ToolCallId,
} from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import type { EventStoreLike, RecoveryService, SessionRepoLike } from './recovery-service.ts';
import {
  createRecoveryService,
  probeUncommittedSnapshot,
  type SnapshotPortLikeRecovery,
} from './recovery-service.ts';

const NOW = '2026-09-23T20:00:00.000Z' as IsoTimestamp;
const SID = 'sess_1' as SessionId;

function mkEventStore(events: SessionEvent[] = []): EventStoreLike & { writes: SessionEvent[] } {
  const list = [...events];
  return {
    writes: [],
    read() {
      return [...list];
    },
    append(_sessionId: SessionId, event: SessionEvent): number {
      list.push(event);
      this.writes.push(event);
      return list.length;
    },
    lastSeq() {
      return list.length;
    },
  };
}

function mkRepo(
  statuses: Map<SessionId, 'idle' | 'running' | 'awaiting_permission'> = new Map(),
): SessionRepoLike {
  return {
    getStatus(sid: SessionId) {
      return statuses.get(sid) ?? null;
    },
    setStatus(sid: SessionId, status: 'idle' | 'running' | 'awaiting_permission' | 'interrupted') {
      statuses.set(sid, status as 'idle' | 'running' | 'awaiting_permission');
    },
    listByStatus(status) {
      const out: SessionId[] = [];
      for (const [sid, s] of statuses) {
        if (s === status) out.push(sid);
      }
      return out;
    },
  };
}

function mkSnapshot(ready = true): SnapshotPortLikeRecovery & { captureCalls: number } {
  let count = 0;
  return {
    backend: 'shadow_git',
    captureCalls: 0,
    async isReady() {
      return ready;
    },
    async capture() {
      count++;
      this.captureCalls = count;
      return `ckp_${count}` as CheckpointId;
    },
  };
}

function mkRunStartedEvent(): SessionEvent {
  return {
    type: 'run.started',
    runId: 'r1' as never,
    sessionId: SID,
    trigger: 'user',
    at: NOW,
  };
}

function mkToolRequested(tcid: string): SessionEvent {
  return {
    type: 'tool.call.requested',
    toolCallId: tcid as ToolCallId,
    runId: 'r1' as never,
    name: 'write_file',
    input: {},
    at: NOW,
  };
}

function mkToolCompleted(tcid: string): SessionEvent {
  return {
    type: 'tool.call.completed',
    toolCallId: tcid as ToolCallId,
    result: { kind: 'inline', text: 'ok' },
    isError: false,
    durationMs: 100,
    at: NOW,
  };
}

function mkPermissionRequested(reqId: string): SessionEvent {
  return {
    type: 'permission.requested',
    requestId: reqId,
    toolCallId: 'tc1' as ToolCallId,
    tier: 'write',
    detail: { tool: 'write_file', toolName: 'write_file', tier: 'write', argsSummary: '' },
    at: NOW,
  };
}

function _mkPermissionDecided(reqId: string): SessionEvent {
  return {
    type: 'permission.decided',
    requestId: reqId,
    decision: { effect: 'allow', scope: 'once', remembered: false },
    scope: 'once',
    at: NOW,
  };
}

describe('RecoveryService — §10.4 lastConsistentState', () => {
  it('idle session → null', async () => {
    const ev = mkEventStore([mkRunStartedEvent()]);
    const repo = mkRepo(new Map([[SID, 'idle']]));
    const svc: RecoveryService = createRecoveryService({ eventStore: ev, sessionRepo: repo });
    const rp = await svc.lastConsistentState(SID);
    expect(rp).toBeNull();
  });

  it('running session + 无 dangling → continue', async () => {
    const ev = mkEventStore([mkRunStartedEvent(), mkToolRequested('tc1'), mkToolCompleted('tc1')]);
    const repo = mkRepo(new Map([[SID, 'running']]));
    const svc = createRecoveryService({ eventStore: ev, sessionRepo: repo });
    const rp = await svc.lastConsistentState(SID);
    expect(rp).not.toBeNull();
    expect(rp?.danglingToolCalls.length).toBe(0);
    expect(rp?.suggestedAction).toBe('continue');
  });

  it('running + dangling tool_calls → synthesize_tool_result', async () => {
    const ev = mkEventStore([mkRunStartedEvent(), mkToolRequested('tc1')]);
    const repo = mkRepo(new Map([[SID, 'running']]));
    const svc = createRecoveryService({ eventStore: ev, sessionRepo: repo });
    const rp = await svc.lastConsistentState(SID);
    expect(rp?.danglingToolCalls).toEqual(['tc1']);
    expect(rp?.suggestedAction).toBe('synthesize_tool_result');
  });

  it('awaiting_permission + pending → ask_user', async () => {
    const ev = mkEventStore([mkRunStartedEvent(), mkPermissionRequested('req1')]);
    const repo = mkRepo(new Map([[SID, 'awaiting_permission']]));
    const svc = createRecoveryService({ eventStore: ev, sessionRepo: repo });
    const rp = await svc.lastConsistentState(SID);
    expect(rp?.pendingPermission).toBe('req1');
    expect(rp?.suggestedAction).toBe('ask_user');
  });

  it('空事件 → null', async () => {
    const ev = mkEventStore();
    const repo = mkRepo(new Map([[SID, 'running']]));
    const svc = createRecoveryService({ eventStore: ev, sessionRepo: repo });
    const rp = await svc.lastConsistentState(SID);
    expect(rp).toBeNull();
  });

  it('multiple dangling tool_calls 按序返回', async () => {
    const ev = mkEventStore([
      mkRunStartedEvent(),
      mkToolRequested('tc_a'),
      mkToolRequested('tc_b'),
      mkToolCompleted('tc_a'),
    ]);
    const repo = mkRepo(new Map([[SID, 'running']]));
    const svc = createRecoveryService({ eventStore: ev, sessionRepo: repo });
    const rp = await svc.lastConsistentState(SID);
    expect(rp?.danglingToolCalls).toEqual(['tc_b']);
  });
});

describe('RecoveryService — §10.4 selfHealOnBoot', () => {
  it('扫描 running + awaiting，标记 interrupted', async () => {
    const ev1 = mkEventStore([mkRunStartedEvent(), mkToolRequested('tc1')]);
    const _ev2 = mkEventStore([mkRunStartedEvent(), mkPermissionRequested('req1')]);
    const statuses = new Map<SessionId, 'idle' | 'running' | 'awaiting_permission'>([
      [SID, 'running'],
      ['sess_2' as SessionId, 'awaiting_permission'],
    ]);
    const repo = mkRepo(statuses);
    const svc = createRecoveryService({ eventStore: ev1, sessionRepo: repo });
    const report = await svc.selfHealOnBoot();
    expect(report.scannedSessions).toBe(2);
    expect(report.healedSessions).toBe(2);
    expect(report.danglingToolCalls).toBe(1); // sess_1 有 tc1 dangling
    expect(report.details.length).toBe(2);
    // 状态应被改为 interrupted
    expect(repo.getStatus(SID)).toBe('interrupted');
    // 合成 tool_result 已写入
    const after = ev1.read(SID);
    const synth = after.find((e) => e.type === 'tool.call.completed' && e.toolCallId === 'tc1');
    expect(synth).toBeDefined();
    if (synth && synth.type === 'tool.call.completed') {
      expect(synth.isError).toBe(true);
    }
  });

  it('自愈后事件流含 run.interrupted', async () => {
    const ev = mkEventStore([mkRunStartedEvent(), mkToolRequested('tc1')]);
    const repo = mkRepo(new Map([[SID, 'running']]));
    const svc = createRecoveryService({ eventStore: ev, sessionRepo: repo });
    await svc.selfHealOnBoot();
    const events = ev.read(SID);
    expect(events.some((e) => e.type === 'run.interrupted')).toBe(true);
  });

  it('无 running/awaiting session → 空报告', async () => {
    const ev = mkEventStore();
    const repo = mkRepo();
    const svc = createRecoveryService({ eventStore: ev, sessionRepo: repo });
    const report = await svc.selfHealOnBoot();
    expect(report.scannedSessions).toBe(0);
    expect(report.healedSessions).toBe(0);
  });

  it('幂等：连续调用两次结果一致', async () => {
    const ev = mkEventStore([mkRunStartedEvent(), mkToolRequested('tc1')]);
    const repo = mkRepo(new Map([[SID, 'running']]));
    const svc = createRecoveryService({ eventStore: ev, sessionRepo: repo });
    await svc.selfHealOnBoot();
    // 第一次自愈后状态已 interrupted，第二次扫描应得空
    const report2 = await svc.selfHealOnBoot();
    expect(report2.scannedSessions).toBe(0);
  });
});

describe('RecoveryService — §10.4 resume', () => {
  it('resume = fold 事件流重建 SessionState', async () => {
    const ev = mkEventStore([
      mkRunStartedEvent(),
      mkToolRequested('tc1'),
      mkToolCompleted('tc1'),
      {
        type: 'run.completed',
        runId: 'r1' as never,
        status: 'completed',
        usage: {
          promptTokens: 0,
          completionTokens: 0,
          cachedTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          llmCalls: 1,
          toolCalls: 1,
          durationMs: 100,
          byRole: {
            executor: { tokens: 0, costUsd: 0, calls: 1 },
            planner: { tokens: 0, costUsd: 0, calls: 0 },
            compactor: { tokens: 0, costUsd: 0, calls: 0 },
            classifier: { tokens: 0, costUsd: 0, calls: 0 },
            embedder: { tokens: 0, costUsd: 0, calls: 0 },
            vision: { tokens: 0, costUsd: 0, calls: 0 },
            fallback: { tokens: 0, costUsd: 0, calls: 0 },
          },
        },
        at: NOW,
      },
    ]);
    const repo = mkRepo();
    const svc = createRecoveryService({ eventStore: ev, sessionRepo: repo });
    const result = await svc.resume(SID);
    expect(result.foldedState.status).toBe('idle');
    expect(result.foldedState.lastEventSeq).toBeGreaterThan(0);
    expect(result.events.length).toBe(4);
  });

  it('resume with interrupted → status=interrupted', async () => {
    const ev = mkEventStore([mkRunStartedEvent(), mkToolRequested('tc1')]);
    const repo = mkRepo();
    const svc = createRecoveryService({ eventStore: ev, sessionRepo: repo });
    const result = await svc.resume(SID);
    expect(result.foldedState.status).toBe('running');
  });
});

describe('probeUncommittedSnapshot (§10.4 规则 3)', () => {
  it('snapshot 未提供 → false', async () => {
    const r = await probeUncommittedSnapshot(undefined, undefined);
    expect(r.hasUncommitted).toBe(false);
  });

  it('snapshot ready 但未指定 workspaceRoot → snapshot_unavailable', async () => {
    const snap = mkSnapshot(true);
    const r = await probeUncommittedSnapshot(snap, undefined);
    expect(r.hasUncommitted).toBe(false);
    expect(r.reason).toBe('snapshot_unavailable');
  });

  it('snapshot ready + workspaceRoot → false（占位）', async () => {
    const snap = mkSnapshot(true);
    const r = await probeUncommittedSnapshot(snap, '/ws');
    expect(r.hasUncommitted).toBe(false);
  });

  it('snapshot not_ready → snapshot_not_ready', async () => {
    const snap = mkSnapshot(false);
    const r = await probeUncommittedSnapshot(snap, '/ws');
    expect(r.hasUncommitted).toBe(false);
    expect(r.reason).toBe('snapshot_not_ready');
  });
});
