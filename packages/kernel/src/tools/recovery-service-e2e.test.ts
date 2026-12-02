/**
 * §19 M5-05 / §46 — RecoveryService 强杀进程后恢复实证测试（真实 SQLite）
 *
 * §10.4 推进（v1.43）：
 *   §40 已有 3 端到端测试，但都用 in-memory mock（EventStoreLike / SessionRepoLike）；
 *   本卡升级到真实 SQLite on-disk DB：
 *     1) 进程 A：openDb → SessionRepository.create + EventStore.append 写入
 *        → closeDb（模拟进程退出，文件已 flush 到磁盘）
 *     2) 进程 B：openDb（同一 filePath）+ 适配 SessionRepository → SessionRepoLike
 *        → new RecoveryService({ eventStore, sessionRepo, ... }).selfHealOnBoot()
 *        → 验证：session.status === 'interrupted'、dangling tool_calls 已合成、
 *          run.interrupted 事件已 append、message sequence 合法（tool_use/tool_result 配对）
 *     3) resume()：fold 事件流重建 SessionState（不依赖内存残留）
 *   严苛度高于 §40 mock-based 测试：模拟真实 SIGKILL → 文件系统持久化 → 进程重启 → 自愈。
 *
 * §0.1 硬规则 10：失败不阻塞；每个 case 单独 beforeEach / afterEach 隔离
 * §3.2 DI：复用 §40 bootstrap-runtime 中的 duck-type adapter 模式
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  Budget,
  CheckpointReason,
  IsoTimestamp,
  SessionEvent,
  SessionId,
  ToolCallId,
} from '@shanhai/contracts';
import { asProjectKeyId } from '@shanhai/contracts';
import {
  closeDb,
  type DbHandle,
  EventStore,
  openDb,
  runMigrations,
  SessionRepository,
} from '@shanhai/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createRecoveryService,
  type EventStoreLike,
  type RecoveryService,
  type SessionRepoLike,
} from './recovery-service.ts';

const NOW = '2026-09-23T20:00:00.000Z' as IsoTimestamp;
const SID = 'sess_e2e_1' as SessionId;
const SID2 = 'sess_e2e_2' as SessionId;

interface TestEnv {
  tmpDir: string;
  dbPath: string;
}

function setupEnv(): TestEnv {
  const tmpDir = mkdtempSync(join(tmpdir(), 'shanhai-rec-e2e-'));
  return {
    tmpDir,
    dbPath: join(tmpDir, 'shanhai.db'),
  };
}

// §3.2 DI：默认 Budget（让测试不需要全开 budget 配置）
function mkDefaultBudget(): Budget {
  return {
    maxTokensPerRun: null,
    maxCostUsdPerRun: null,
    maxTokensPerSession: null,
    maxCostUsdPerSession: null,
    maxToolCallsPerRun: null,
    maxWallClockMsPerRun: null,
    onExceed: 'warn',
  };
}

function teardownEnv(env: TestEnv): void {
  rmSync(env.tmpDir, { recursive: true, force: true });
}

// §3.2 DI：把真实 SessionRepository 适配成 SessionRepoLike（与 bootstrap-runtime 同型）
function buildSessionRepoLike(db: DbHandle): SessionRepoLike {
  const repo = new SessionRepository(db);
  return {
    getStatus(sid) {
      const s = repo.getById(sid);
      return s ? (s.status as 'idle' | 'running' | 'awaiting_permission') : null;
    },
    setStatus(sid, status) {
      repo.setStatus(sid, status as never);
    },
    listByStatus(status) {
      const list = repo.list(100, status as never);
      return list.map((s) => s.id);
    },
  };
}

// §3.2 DI：把真实 EventStore 适配成 EventStoreLike
function buildEventStoreLike(db: DbHandle): EventStoreLike {
  const store = new EventStore(db);
  return {
    read(sessionId, rOpts) {
      return store.read(sessionId, rOpts ?? {});
    },
    append(sessionId, event) {
      return store.append(sessionId, event);
    },
    lastSeq(sessionId) {
      return store.lastSeq(sessionId);
    },
  };
}

function mkRunStartedEvent(sid: SessionId): SessionEvent {
  return {
    type: 'run.started',
    runId: 'r1' as never,
    sessionId: sid,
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
    input: { path: 'src/x.ts' },
    at: NOW,
  };
}

function mkToolCompleted(tcid: string, isError = false): SessionEvent {
  return {
    type: 'tool.call.completed',
    toolCallId: tcid as ToolCallId,
    // §Run-process：tool.call.completed 现在带 runId（落库 run_id 列不再为 NULL）
    runId: 'r1' as never,
    result: { kind: 'inline', text: isError ? 'interrupted' : 'ok' },
    isError,
    durationMs: 100,
    at: NOW,
  };
}

function mkPermissionRequested(reqId: string): SessionEvent {
  return {
    type: 'permission.requested',
    requestId: reqId,
    toolCallId: 'tc_perm_1' as ToolCallId,
    tier: 'write',
    detail: { tool: 'write_file', toolName: 'write_file', tier: 'write', argsSummary: '' },
    at: NOW,
  };
}

// 创建快照占位（无真实 SnapshotPort，避免 §19 M5-05 + M5-03 跨包耦合）
function noopSnapshot(): {
  backend: 'disabled';
  isReady: (workspaceRoot: string) => Promise<boolean>;
  capture: (
    reason: CheckpointReason,
    targets: string[],
    meta?: Record<string, unknown>,
  ) => Promise<never>;
} {
  return {
    backend: 'disabled' as const,
    async isReady(_workspaceRoot: string) {
      return false;
    },
    async capture(_reason: CheckpointReason, _targets: string[], _meta?: Record<string, unknown>) {
      return 'ckp_never' as never;
    },
  };
}

describe('RecoveryService — §19 M5-05 / §46 真实 SQLite 强杀恢复实证', () => {
  let env: TestEnv;
  beforeEach(() => {
    env = setupEnv();
  });
  afterEach(() => {
    teardownEnv(env);
  });

  // §46.3 端到端：进程 A → SIGKILL → 进程 B 自愈
  it('§10.4 规则 1+2：进程 A 写到一半被 SIGKILL → 进程 B selfHealOnBoot 正确恢复', async () => {
    // 进程 A：openDb → create session → append 事件 → closeDb（模拟退出）
    const dbA = openDb({ readonly: false, filePath: env.dbPath });
    runMigrations(dbA);
    {
      const repo = new SessionRepository(dbA);
      repo.create({
        id: SID,
        title: 'crash-test',
        workspaceRoot: '/tmp/ws',
        projectKey: asProjectKeyId('default'),
        profileId: 'default',
        parentSessionId: null,
        budget: mkDefaultBudget(),
      });
      repo.setStatus(SID, 'running');

      const store = new EventStore(dbA);
      store.append(SID, mkRunStartedEvent(SID));
      store.append(SID, mkToolRequested('tc1'));
      store.append(SID, mkToolRequested('tc2'));
      store.append(SID, mkToolCompleted('tc1')); // tc1 完成；tc2 dangling
    }
    closeDb(dbA); // 进程 A 退出（模拟 SIGKILL：内存清零，但 DB 文件保留）

    // 进程 B：openDb（同一 filePath）→ 自愈
    const dbB = openDb({ readonly: false, filePath: env.dbPath });
    try {
      const sessionRepo = buildSessionRepoLike(dbB);
      const eventStore = buildEventStoreLike(dbB);
      const svc: RecoveryService = createRecoveryService({
        eventStore,
        sessionRepo,
        snapshot: noopSnapshot(),
      });
      const report = await svc.selfHealOnBoot();

      // §10.4 规则 1：扫描到 1 个候选 session
      expect(report.scannedSessions).toBe(1);
      expect(report.healedSessions).toBe(1);
      // §10.4 规则 2：合成 1 个 dangling tool_result（tc2 无 completed）
      expect(report.danglingToolCalls).toBe(1);
      // 第 0 个 detail：action=synthesize_tool_result（因 danglingToolCalls>0）
      expect(report.details[0]?.action).toBe('synthesize_tool_result');

      // §10.4 规则 1：session.status === 'interrupted'
      expect(sessionRepo.getStatus(SID)).toBe('interrupted');

      // §10.4 规则 2：原 tc2 已配对一个合成的 isError:true tool_result
      const events = eventStore.read(SID);
      const tc2Completed = events.filter(
        (e) =>
          e.type === 'tool.call.completed' &&
          (e as { toolCallId: ToolCallId }).toolCallId === 'tc2',
      );
      expect(tc2Completed.length).toBe(1);
      expect((tc2Completed[0] as { isError: boolean }).isError).toBe(true);

      // §10.4 规则 5：run.interrupted 事件已 append
      const interruptedEvents = events.filter((e) => e.type === 'run.interrupted');
      expect(interruptedEvents.length).toBe(1);

      // §10.4 规则 4：消息序列合法（每个 tool.call.requested 后必有 tool.call.completed）
      const requested = events.filter((e) => e.type === 'tool.call.requested').length;
      const completed = events.filter((e) => e.type === 'tool.call.completed').length;
      expect(completed).toBeGreaterThanOrEqual(requested);
    } finally {
      closeDb(dbB);
    }
  });

  it('§10.4 规则 1：干净退出 session（status=archived）→ 进程 B selfHealOnBoot 不动', async () => {
    // 进程 A：完整 run 周期
    const dbA = openDb({ readonly: false, filePath: env.dbPath });
    runMigrations(dbA);
    {
      const repo = new SessionRepository(dbA);
      repo.create({
        id: SID,
        title: 'clean-test',
        workspaceRoot: '/tmp/ws',
        projectKey: asProjectKeyId('default'),
        profileId: 'default',
        parentSessionId: null,
        budget: mkDefaultBudget(),
      });
      repo.setStatus(SID, 'archived'); // 已完成状态（session 完成归位）
    }
    closeDb(dbA);

    // 进程 B
    const dbB = openDb({ readonly: false, filePath: env.dbPath });
    try {
      const svc: RecoveryService = createRecoveryService({
        eventStore: buildEventStoreLike(dbB),
        sessionRepo: buildSessionRepoLike(dbB),
        snapshot: noopSnapshot(),
      });
      const report = await svc.selfHealOnBoot();
      // §10.4 规则 1：archived session 不在 'running'/'awaiting_permission' 候选列表
      expect(report.scannedSessions).toBe(0);
      expect(report.healedSessions).toBe(0);
      expect(report.danglingToolCalls).toBe(0);
    } finally {
      closeDb(dbB);
    }
  });

  it('§10.4 规则 4：resume fold 事件流重建 SessionState（不依赖内存）', async () => {
    // 进程 A：写入 run.started + permission.requested（pending）
    const dbA = openDb({ readonly: false, filePath: env.dbPath });
    runMigrations(dbA);
    {
      const repo = new SessionRepository(dbA);
      repo.create({
        id: SID,
        title: 'pending-test',
        workspaceRoot: '/tmp/ws',
        projectKey: asProjectKeyId('default'),
        profileId: 'default',
        parentSessionId: null,
        budget: mkDefaultBudget(),
      });
      repo.setStatus(SID, 'awaiting_permission');
      const store = new EventStore(dbA);
      store.append(SID, mkRunStartedEvent(SID));
      store.append(SID, mkPermissionRequested('req1'));
    }
    closeDb(dbA);

    // 进程 B：resume 重建
    const dbB = openDb({ readonly: false, filePath: env.dbPath });
    try {
      const svc: RecoveryService = createRecoveryService({
        eventStore: buildEventStoreLike(dbB),
        sessionRepo: buildSessionRepoLike(dbB),
        snapshot: noopSnapshot(),
      });
      const result = await svc.resume(SID);
      // §10.4 规则 4：fold 出正确的 status（awaiting_permission 因有 permission.requested 未决）
      expect(result.foldedState.status).toBe('awaiting_permission');
      expect(result.events.length).toBe(2);
    } finally {
      closeDb(dbB);
    }
  });

  it('§10.4 规则 5：selfHealOnBoot 幂等（重复调用不重复合成）', async () => {
    // 进程 A
    const dbA = openDb({ readonly: false, filePath: env.dbPath });
    runMigrations(dbA);
    {
      const repo = new SessionRepository(dbA);
      repo.create({
        id: SID,
        title: 'idempotent-test',
        workspaceRoot: '/tmp/ws',
        projectKey: asProjectKeyId('default'),
        profileId: 'default',
        parentSessionId: null,
        budget: mkDefaultBudget(),
      });
      repo.setStatus(SID, 'running');
      const store = new EventStore(dbA);
      store.append(SID, mkRunStartedEvent(SID));
      store.append(SID, mkToolRequested('tc1'));
    }
    closeDb(dbA);

    // 进程 B：第一次自愈
    const dbB = openDb({ readonly: false, filePath: env.dbPath });
    try {
      const eventStore = buildEventStoreLike(dbB);
      const svc: RecoveryService = createRecoveryService({
        eventStore,
        sessionRepo: buildSessionRepoLike(dbB),
        snapshot: noopSnapshot(),
      });
      const report1 = await svc.selfHealOnBoot();
      expect(report1.healedSessions).toBe(1);
      expect(report1.danglingToolCalls).toBe(1);

      // 第二次自愈：session.status 已经是 'interrupted'，不再扫描到
      const report2 = await svc.selfHealOnBoot();
      expect(report2.scannedSessions).toBe(0);
      expect(report2.healedSessions).toBe(0);

      // 验证事件只合成了一次：tool.call.completed 仍只有 1 条（不是 2 条）
      const events = eventStore.read(SID);
      const completed = events.filter((e) => e.type === 'tool.call.completed');
      expect(completed.length).toBe(1);
    } finally {
      closeDb(dbB);
    }
  });

  it('§10.4 规则 1：多 session 并发崩溃 → 全部恢复（每个 session 独立合成）', async () => {
    // 进程 A：两个 session 同时崩溃
    const dbA = openDb({ readonly: false, filePath: env.dbPath });
    runMigrations(dbA);
    {
      const repo = new SessionRepository(dbA);
      for (const sid of [SID, SID2]) {
        repo.create({
          id: sid,
          title: `crash-${sid}`,
          workspaceRoot: '/tmp/ws',
          projectKey: asProjectKeyId('default'),
          profileId: 'default',
          parentSessionId: null,
          budget: mkDefaultBudget(),
        });
        repo.setStatus(sid, 'running');
      }
      const store = new EventStore(dbA);
      // SID: 1 个 dangling tool
      store.append(SID, mkRunStartedEvent(SID));
      store.append(SID, mkToolRequested('sid-tc1'));
      // SID2: 2 个 dangling tool
      store.append(SID2, mkRunStartedEvent(SID2));
      store.append(SID2, mkToolRequested('sid2-tc1'));
      store.append(SID2, mkToolRequested('sid2-tc2'));
    }
    closeDb(dbA);

    // 进程 B
    const dbB = openDb({ readonly: false, filePath: env.dbPath });
    try {
      const svc: RecoveryService = createRecoveryService({
        eventStore: buildEventStoreLike(dbB),
        sessionRepo: buildSessionRepoLike(dbB),
        snapshot: noopSnapshot(),
      });
      const report = await svc.selfHealOnBoot();
      // §10.4 规则 1：扫到 2 个候选
      expect(report.scannedSessions).toBe(2);
      expect(report.healedSessions).toBe(2);
      // SID 1 个 dangling + SID2 2 个 = 3
      expect(report.danglingToolCalls).toBe(3);
    } finally {
      closeDb(dbB);
    }
  });

  it('§10.4 规则 6：写入 0 事件就崩溃 → 仍能恢复（status=running）', async () => {
    // 进程 A：session=running 但事件流为空（极端场景：刚 boot 就 SIGKILL）
    const dbA = openDb({ readonly: false, filePath: env.dbPath });
    runMigrations(dbA);
    {
      const repo = new SessionRepository(dbA);
      repo.create({
        id: SID,
        title: 'empty-events',
        workspaceRoot: '/tmp/ws',
        projectKey: asProjectKeyId('default'),
        profileId: 'default',
        parentSessionId: null,
        budget: mkDefaultBudget(),
      });
      repo.setStatus(SID, 'running');
    }
    closeDb(dbA);

    // 进程 B
    const dbB = openDb({ readonly: false, filePath: env.dbPath });
    try {
      const svc: RecoveryService = createRecoveryService({
        eventStore: buildEventStoreLike(dbB),
        sessionRepo: buildSessionRepoLike(dbB),
        snapshot: noopSnapshot(),
      });
      // 不应抛错（§0.1 硬规则 10）
      const report = await svc.selfHealOnBoot();
      // scannedSessions 计数为 1（status=running 在候选）
      expect(report.scannedSessions).toBe(1);
      // danglingToolCalls=0（没事件 → 没 requested → 没 dangling）
      expect(report.danglingToolCalls).toBe(0);
    } finally {
      closeDb(dbB);
    }
  });
});
