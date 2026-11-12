// TurnCheckpointService 单测：用内存 fake 取代 SQLite（避免本机 better-sqlite3
// ABI 与 Electron 不一致导致测试无法运行），覆盖两条核心不变量：
//   1) 写前懒捕获 + 回退：修改/新增/删除全部恢复，事件流截断到输入之前；
//   2) 跨会话：回退 A 时保留 B 之后的改动（三方合并），不静默覆盖。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asSessionId, type IsoTimestamp, type SessionId } from '@shanhai/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { TurnCheckpointService } from './turn-checkpoint-service.ts';

const cleanup: string[] = [];
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}
function write(root: string, rel: string, content: string): void {
  writeFileSync(join(root, rel), content, 'utf8');
}
function read(root: string, rel: string): string {
  return readFileSync(join(root, rel), 'utf8');
}

afterEach(() => {
  while (cleanup.length > 0) {
    const d = cleanup.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

// ─── 内存 fake（只实现 service 实际用到的方法） ─────────────────────

interface Row {
  id: string;
  session_id: SessionId;
  run_id: string | null;
  project_key: string;
  workspace_root: string;
  pre_commit: string | null;
  pre_tree: string | null;
  post_commit: string | null;
  post_tree: string | null;
  prompt_anchor_seq: number;
  truncate_to_seq: number;
  prompt_message_id: string | null;
  input_preview: string;
  status: string;
  file_count: number;
  error: string | null;
  created_at: string;
  captured_at: string | null;
  finalized_at: string | null;
  kind: string;
  question_json: string | null;
  sessionId: SessionId;
  runId: string | null;
}

function fakeRepo(): {
  rows: Map<string, Row>;
  create(input: {
    id: string;
    sessionId: SessionId;
    runId: string | null;
    projectKey: string;
    workspaceRoot: string;
    promptAnchorSeq: number;
    truncateToSeq: number;
    promptMessageId: string | null;
    inputPreview: string;
    createdAt: string;
  }): Row;
  createAskAnchor(input: {
    id: string;
    sessionId: SessionId;
    runId: string | null;
    projectKey: string;
    workspaceRoot: string;
    preCommit: string;
    preTree: string;
    fileCount: number;
    truncateToSeq: number;
    inputPreview: string;
    questionJson: string;
    createdAt: string;
  }): Row;
  supersedeAfter(sid: SessionId, at: string, exceptId: string): number;
  findLatestPending(sid: SessionId): Row | null;
  settlePendingBySession(sid: SessionId, excludeId: string, at: string): number;
  getById(id: string): Row | null;
  listBySession(sid: SessionId, opts?: { includeInactive?: boolean; limit?: number }): Row[];
  latestWithFiles(sid: SessionId): Row | null;
  listTurnsAtOrAfter(sid: SessionId, at: string): Row[];
  updateCapture(id: string, v: Record<string, unknown>): void;
  updateFinalize(
    id: string,
    v: {
      postCommit: string | null;
      postTree: string | null;
      status: string;
      finalizedAt: string;
      error?: string | null;
    },
  ): void;
  setFileCount(id: string, n: number): void;
  setStatus(id: string, status: string, error?: string | null): void;
  markRolledBack(sid: SessionId, id: string, at: string): void;
  markStalePendingAsInterrupted(at: string): number;
  deleteBySession(sid: SessionId): number;
} {
  const rows = new Map<string, Row>();
  const bySession = (sid: SessionId): Row[] =>
    [...rows.values()]
      .filter((r) => r.session_id === sid)
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  return {
    rows,
    create(input) {
      const row: Row = {
        id: input.id,
        session_id: input.sessionId,
        run_id: input.runId,
        project_key: input.projectKey,
        workspace_root: input.workspaceRoot,
        pre_commit: null,
        pre_tree: null,
        post_commit: null,
        post_tree: null,
        prompt_anchor_seq: input.promptAnchorSeq,
        truncate_to_seq: input.truncateToSeq,
        prompt_message_id: input.promptMessageId,
        input_preview: input.inputPreview,
        status: 'pending',
        file_count: 0,
        error: null,
        created_at: input.createdAt,
        captured_at: null,
        finalized_at: null,
        kind: 'turn',
        question_json: null,
        sessionId: input.sessionId,
        runId: input.runId,
      };
      rows.set(row.id, row);
      return row;
    },
    createAskAnchor(input) {
      const row: Row = {
        id: input.id,
        session_id: input.sessionId,
        run_id: input.runId,
        project_key: input.projectKey,
        workspace_root: input.workspaceRoot,
        pre_commit: input.preCommit,
        pre_tree: input.preTree,
        post_commit: input.preCommit,
        post_tree: input.preTree,
        prompt_anchor_seq: -1,
        truncate_to_seq: input.truncateToSeq,
        prompt_message_id: null,
        input_preview: input.inputPreview,
        status: 'ready',
        file_count: input.fileCount,
        error: null,
        created_at: input.createdAt,
        captured_at: input.createdAt,
        finalized_at: input.createdAt,
        kind: 'ask',
        question_json: input.questionJson,
        sessionId: input.sessionId,
        runId: input.runId,
      };
      rows.set(row.id, row);
      return row;
    },
    supersedeAfter(sid, at, exceptId) {
      let n = 0;
      for (const r of bySession(sid)) {
        if (r.id === exceptId || r.created_at <= at) continue;
        if (r.status === 'superseded' || r.status === 'rolled_back') continue;
        r.status = 'superseded';
        n += 1;
      }
      return n;
    },
    findLatestPending(sid) {
      return (
        bySession(sid)
          .filter((r) => r.status === 'pending' && r.kind === 'turn')
          .slice(-1)[0] ?? null
      );
    },
    settlePendingBySession(sid, excludeId, at) {
      let n = 0;
      for (const r of bySession(sid)) {
        if (r.status !== 'pending' || r.kind !== 'turn' || r.id === excludeId) continue;
        r.status = r.pre_commit === null ? 'ready' : 'partial';
        r.error = 'app_interrupted_before_finalize';
        r.finalized_at = at;
        n += 1;
      }
      return n;
    },
    getById(id) {
      return rows.get(id) ?? null;
    },
    listBySession(sid, opts) {
      const list = bySession(sid);
      const filtered = opts?.includeInactive
        ? list
        : list.filter((r) => r.status !== 'superseded' && r.status !== 'rolled_back');
      const limit = opts?.limit ?? 200;
      return filtered.reverse().slice(0, limit);
    },
    latestWithFiles(sid) {
      return (
        bySession(sid)
          .filter((r) => r.post_commit !== null)
          .slice(-1)[0] ?? null
      );
    },
    listTurnsAtOrAfter(sid, at) {
      return bySession(sid).filter((r) => r.created_at >= at);
    },
    updateCapture(id, v) {
      const row = rows.get(id);
      if (!row) return;
      row.pre_commit = (v['preCommit'] as string) ?? null;
      row.pre_tree = (v['preTree'] as string) ?? null;
      row.file_count = (v['fileCount'] as number) ?? 0;
      row.captured_at = (v['capturedAt'] as string) ?? null;
      // status 保持 pending，等 finalize（与真实 repo 语义一致）
      row.error = null;
    },
    updateFinalize(id, v) {
      const row = rows.get(id);
      if (!row) return;
      row.post_commit = v.postCommit;
      row.post_tree = v.postTree;
      row.status = v.status;
      row.finalized_at = v.finalizedAt;
      row.error = v.error ?? null;
    },
    setFileCount(id, n) {
      const row = rows.get(id);
      if (row) row.file_count = n;
    },
    setStatus(id, status, error) {
      const row = rows.get(id);
      if (!row) return;
      row.status = status;
      row.error = error ?? null;
    },
    markRolledBack(sid, id, at) {
      const target = rows.get(id);
      if (target) target.status = 'rolled_back';
      for (const r of bySession(sid)) {
        if (r.created_at > at && r.status !== 'rolled_back' && r.status !== 'superseded') {
          r.status = 'superseded';
        }
      }
    },
    markStalePendingAsInterrupted(at) {
      let n = 0;
      for (const r of rows.values()) {
        if (r.status !== 'pending') continue;
        r.status = r.pre_commit === null ? 'ready' : 'partial';
        r.error = 'app_interrupted_before_finalize';
        r.finalized_at = at;
        n += 1;
      }
      return n;
    },
    deleteBySession(sid) {
      let n = 0;
      for (const [id, r] of rows) {
        if (r.session_id === sid) {
          rows.delete(id);
          n += 1;
        }
      }
      return n;
    },
  };
}

function fakeEvents(): {
  seq: Map<SessionId, number>;
  data: Map<SessionId, Array<{ seq: number; ev: Record<string, unknown> }>>;
  lastSeq(sid: SessionId): number;
  read(sid: SessionId, opts: { fromSeq?: number; toSeq?: number }): Array<Record<string, unknown>>;
  truncateAfter(sid: SessionId, seq: number): void;
  append(sid: SessionId, ev: Record<string, unknown>): number;
} {
  const seq = new Map<SessionId, number>();
  const data = new Map<SessionId, Array<{ seq: number; ev: Record<string, unknown> }>>();
  return {
    seq,
    data,
    lastSeq(sid) {
      return seq.get(sid) ?? 0;
    },
    read(sid, opts) {
      const from = opts.fromSeq ?? 0;
      const to = opts.toSeq ?? Number.MAX_SAFE_INTEGER;
      return (data.get(sid) ?? []).filter((x) => x.seq >= from && x.seq <= to).map((x) => x.ev);
    },
    truncateAfter(sid, after) {
      const list = (data.get(sid) ?? []).filter((x) => x.seq <= after);
      data.set(sid, list);
      seq.set(sid, list.length > 0 ? (list[list.length - 1] as { seq: number }).seq : 0);
    },
    append(sid, ev) {
      const next = (seq.get(sid) ?? 0) + 1;
      seq.set(sid, next);
      const list = data.get(sid) ?? [];
      list.push({ seq: next, ev });
      data.set(sid, list);
      return next;
    },
  };
}

function appendUser(events: ReturnType<typeof fakeEvents>, sid: SessionId, text: string): number {
  return events.append(sid, {
    type: 'message.appended',
    messageId: `m_${text.length}`,
    message: {
      id: `m_${text.length}`,
      role: 'user',
      parts: [{ type: 'text', text }],
    },
  });
}

function makeService(params: {
  dataDir: string;
  events: ReturnType<typeof fakeEvents>;
  repo?: ReturnType<typeof fakeRepo>;
  /** 注入替代快照存储（模拟 git 缺失等场景） */
  git?: unknown;
}): { service: TurnCheckpointService; repo: ReturnType<typeof fakeRepo> } {
  const repo = params.repo ?? fakeRepo();
  const service = new TurnCheckpointService({
    dataDir: params.dataDir,
    repo: repo as never,
    events: params.events as never,
    sessions: { updateLastEventSeq: () => undefined } as never,
    ...(params.git !== undefined ? { git: params.git as never } : {}),
  });
  return { service, repo };
}

describe('TurnCheckpointService', () => {
  it('写前懒捕获 → 回退：修改/新增/删除全部恢复，事件流截断到输入之前', async () => {
    const ws = temp('sh-turn-ws-');
    const dataDir = temp('sh-turn-data-');
    write(ws, 'a.txt', 'a0');
    write(ws, 'b.txt', 'b0');
    const events = fakeEvents();
    const { service, repo } = makeService({ dataDir, events });
    const sid = asSessionId('s_turn');

    const seqBefore = events.append(sid, {
      type: 'session.created',
      sessionId: sid,
      at: new Date().toISOString(),
    });
    const seqUser = appendUser(events, sid, '把 a 改成 a1，加 c，删 b');
    const cpId = service.beginTurn({
      sessionId: sid,
      workspaceRoot: ws,
      promptAnchorSeq: seqUser,
      truncateToSeq: seqBefore,
      inputText: '把 a 改成 a1，加 c，删 b',
    });
    expect(repo.getById(cpId)?.status).toBe('pending');

    const gate = await service.barrier.beforeWrite({
      sessionId: sid,
      runId: 'r1' as never,
      workspaceRoot: ws,
      toolName: 'write_file',
      permission: 'write',
      args: { path: join(ws, 'a.txt') },
    });
    expect(gate.ok).toBe(true);

    write(ws, 'a.txt', 'a1');
    write(ws, 'c.txt', 'new');
    rmSync(join(ws, 'b.txt'));

    // run_command 类不透明写入 → post 全量扫描
    await service.barrier.beforeWrite({
      sessionId: sid,
      runId: 'r1' as never,
      workspaceRoot: ws,
      toolName: 'run_command',
      permission: 'execute',
      args: { command: 'rm b.txt' },
    });
    await service.finalizeTurn({ sessionId: sid, runId: 'r1' as never, workspaceRoot: ws });

    const plan = await service.plan(sid, cpId);
    expect(plan.canRollback).toBe(true);
    expect(plan.degraded).toBe(false);
    expect(plan.files.map((f) => `${f.path}:${f.action}`).sort()).toEqual([
      'a.txt:restore',
      'b.txt:restore',
      'c.txt:delete',
    ]);
    expect(plan.discardedMessages).toBe(1);
    expect(plan.promptText).toContain('把 a 改成');

    const result = await service.rollback({ sessionId: sid, checkpointId: cpId, confirm: true });
    expect(read(ws, 'a.txt')).toBe('a0');
    expect(read(ws, 'b.txt')).toBe('b0');
    expect(() => read(ws, 'c.txt')).toThrow();
    expect(result.historyLastSeq).toBe(seqBefore + 1);
    expect(events.lastSeq(sid)).toBe(seqBefore + 1);
    expect(service.list(sid)).toEqual([]);
  });

  it('跨会话：回退 A 时保留 B 在之后对同一文件的改动（三方合并）', async () => {
    const ws = temp('sh-turn-ws-');
    const dataDir = temp('sh-turn-data-');
    write(ws, 'shared.txt', '1\n2\n3\n');
    const events = fakeEvents();
    const { service } = makeService({ dataDir, events });
    const sidA = asSessionId('s_a');
    const sidB = asSessionId('s_b');

    // A：改第 1 行
    const aSeqBefore = events.append(sidA, { type: 'session.created', at: ts() });
    const aUser = appendUser(events, sidA, '改第一行');
    const cpA = service.beginTurn({
      sessionId: sidA,
      workspaceRoot: ws,
      promptAnchorSeq: aUser,
      truncateToSeq: aSeqBefore,
      inputText: '改第一行',
    });
    await service.barrier.beforeWrite({
      sessionId: sidA,
      runId: 'ra' as never,
      workspaceRoot: ws,
      toolName: 'write_file',
      permission: 'write',
      args: { path: 'shared.txt' },
    });
    write(ws, 'shared.txt', 'A\n2\n3\n');
    await service.finalizeTurn({ sessionId: sidA, runId: 'ra' as never, workspaceRoot: ws });

    // B：之后改第 3 行
    const bSeqBefore = events.append(sidB, { type: 'session.created', at: ts() });
    const bUser = appendUser(events, sidB, '改第三行');
    service.beginTurn({
      sessionId: sidB,
      workspaceRoot: ws,
      promptAnchorSeq: bUser,
      truncateToSeq: bSeqBefore,
      inputText: '改第三行',
    });
    await service.barrier.beforeWrite({
      sessionId: sidB,
      runId: 'rb' as never,
      workspaceRoot: ws,
      toolName: 'write_file',
      permission: 'write',
      args: { path: 'shared.txt' },
    });
    write(ws, 'shared.txt', 'A\n2\nB\n');
    await service.finalizeTurn({ sessionId: sidB, runId: 'rb' as never, workspaceRoot: ws });

    const plan = await service.plan(sidA, cpA);
    expect(plan.conflicts).toEqual([]);
    expect(plan.files).toEqual([{ path: 'shared.txt', action: 'merge' }]);

    await service.rollback({ sessionId: sidA, checkpointId: cpA, confirm: true });
    expect(read(ws, 'shared.txt')).toBe('1\n2\nB\n');
    // B 的事件流不受影响
    expect(events.lastSeq(sidB)).toBe(bUser);
  });

  it('同区域冲突：未 force 时整轮回退被拒绝且不修改任何文件；force 后冲突文件保持当前内容', async () => {
    const ws = temp('sh-turn-ws-');
    const dataDir = temp('sh-turn-data-');
    write(ws, 'shared.txt', '1\n2\n3\n');
    const events = fakeEvents();
    const { service } = makeService({ dataDir, events });
    const sidA = asSessionId('s_ca');
    const sidB = asSessionId('s_cb');

    const aSeqBefore = events.append(sidA, { type: 'session.created', at: ts() });
    const aUser = appendUser(events, sidA, '改第一行');
    const cpA = service.beginTurn({
      sessionId: sidA,
      workspaceRoot: ws,
      promptAnchorSeq: aUser,
      truncateToSeq: aSeqBefore,
      inputText: '改第一行',
    });
    await service.barrier.beforeWrite({
      sessionId: sidA,
      runId: 'ra' as never,
      workspaceRoot: ws,
      toolName: 'write_file',
      permission: 'write',
      args: { path: 'shared.txt' },
    });
    write(ws, 'shared.txt', 'A\n2\n3\n');
    await service.finalizeTurn({ sessionId: sidA, runId: 'ra' as never, workspaceRoot: ws });

    const bSeqBefore = events.append(sidB, { type: 'session.created', at: ts() });
    const bUser = appendUser(events, sidB, '也改第一行');
    service.beginTurn({
      sessionId: sidB,
      workspaceRoot: ws,
      promptAnchorSeq: bUser,
      truncateToSeq: bSeqBefore,
      inputText: '也改第一行',
    });
    await service.barrier.beforeWrite({
      sessionId: sidB,
      runId: 'rb' as never,
      workspaceRoot: ws,
      toolName: 'write_file',
      permission: 'write',
      args: { path: 'shared.txt' },
    });
    write(ws, 'shared.txt', 'B\n2\n3\n');
    await service.finalizeTurn({ sessionId: sidB, runId: 'rb' as never, workspaceRoot: ws });

    const plan = await service.plan(sidA, cpA);
    expect(plan.conflicts).toEqual(['shared.txt']);
    // 冲突不再表示「环境不允许」：勾选确认后仍可强制回退
    expect(plan.canRollback).toBe(true);

    await expect(
      service.rollback({ sessionId: sidA, checkpointId: cpA, confirm: true }),
    ).rejects.toMatchObject({ code: 'E_CHECKPOINT_CONFLICT' });
    // 未修改任何文件、事件流未截断
    expect(read(ws, 'shared.txt')).toBe('B\n2\n3\n');
    expect(events.lastSeq(sidA)).toBe(aUser);

    const forced = await service.rollback({
      sessionId: sidA,
      checkpointId: cpA,
      confirm: true,
      force: true,
    });
    // 冲突文件保持 B 的当前内容，不被静默覆盖
    expect(read(ws, 'shared.txt')).toBe('B\n2\n3\n');
    expect(forced.conflicts).toEqual(['shared.txt']);
    expect(events.lastSeq(sidA)).toBe(aSeqBefore + 1);
  });

  it('目标轮快照不完整（有 pre 无 post）→ 上一轮 post 与目标 pre 相同时仍能回退文件', async () => {
    const ws = temp('sh-turn-ws-');
    const dataDir = temp('sh-turn-data-');
    write(ws, 'a.txt', 'a0');
    const events = fakeEvents();
    const sid = asSessionId('s_partial_rollback');
    const { service, repo } = makeService({ dataDir, events });

    // 第 1 轮：捕获快照但未改文件 → post 复用 pre 的 commit
    const s1 = appendUser(events, sid, '只看一下');
    service.beginTurn({
      sessionId: sid,
      workspaceRoot: ws,
      promptAnchorSeq: s1,
      truncateToSeq: s1 - 1,
      inputText: '只看一下',
    });
    await service.barrier.beforeWrite({
      sessionId: sid,
      runId: 'r1' as never,
      workspaceRoot: ws,
      toolName: 'write_file',
      permission: 'write',
      args: { path: 'a.txt' },
    });
    await service.finalizeTurn({ sessionId: sid, runId: 'r1' as never, workspaceRoot: ws });

    // 第 2 轮：捕获 pre 后改了文件，但应用在 finalize 之前被关闭
    const s2 = appendUser(events, sid, '改 a');
    const cp2 = service.beginTurn({
      sessionId: sid,
      workspaceRoot: ws,
      promptAnchorSeq: s2,
      truncateToSeq: s2 - 1,
      inputText: '改 a',
    });
    await service.barrier.beforeWrite({
      sessionId: sid,
      runId: 'r2' as never,
      workspaceRoot: ws,
      toolName: 'write_file',
      permission: 'write',
      args: { path: 'a.txt' },
    });
    write(ws, 'a.txt', 'a1');

    // 模拟重启：新实例收敛残留 pending 行，再进行回退
    const { service: restarted } = makeService({ dataDir, events, repo });
    await restarted.recoverIfNeeded();

    const target = restarted.list(sid).find((v) => v.id === cp2);
    expect(target?.status).toBe('partial');

    const plan = await restarted.plan(sid, cp2);
    expect(plan.canRollback).toBe(true);
    expect(plan.degraded).toBe(true);
    expect(plan.files).toEqual([{ path: 'a.txt', action: 'restore' }]);

    await restarted.rollback({ sessionId: sid, checkpointId: cp2, confirm: true });
    expect(read(ws, 'a.txt')).toBe('a0');
  });

  it('重启恢复：残留 pending 行收敛为 partial（有 pre）/ ready（无 pre）', async () => {
    const ws = temp('sh-turn-ws-');
    const dataDir = temp('sh-turn-data-');
    write(ws, 'a.txt', 'a0');
    const events = fakeEvents();
    const { service, repo } = makeService({ dataDir, events });
    const sidWritten = asSessionId('s_written');
    const sidReadonly = asSessionId('s_readonly');

    const wUser = appendUser(events, sidWritten, '改 a');
    const cpWritten = service.beginTurn({
      sessionId: sidWritten,
      workspaceRoot: ws,
      promptAnchorSeq: wUser,
      truncateToSeq: wUser - 1,
      inputText: '改 a',
    });
    await service.barrier.beforeWrite({
      sessionId: sidWritten,
      runId: 'rw' as never,
      workspaceRoot: ws,
      toolName: 'write_file',
      permission: 'write',
      args: { path: 'a.txt' },
    });
    write(ws, 'a.txt', 'a1');

    const rUser = appendUser(events, sidReadonly, '只读问题');
    const cpReadonly = service.beginTurn({
      sessionId: sidReadonly,
      workspaceRoot: ws,
      promptAnchorSeq: rUser,
      truncateToSeq: rUser - 1,
      inputText: '只读问题',
    });

    await service.recoverIfNeeded();

    expect(repo.getById(cpWritten)?.status).toBe('partial');
    expect(repo.getById(cpWritten)?.error).toBe('app_interrupted_before_finalize');
    expect(repo.getById(cpReadonly)?.status).toBe('ready');
  });

  it('git 不可用 → 写操作不被阻断，降级为仅提示词回退', async () => {
    const ws = temp('sh-turn-ws-');
    const dataDir = temp('sh-turn-data-');
    write(ws, 'a.txt', 'a0');
    const events = fakeEvents();
    let captureCalled = false;
    const { service } = makeService({
      dataDir,
      events,
      git: {
        isAvailable: async () => false,
        capture: async () => {
          captureCalled = true;
          throw new Error('捕获不应被调用');
        },
      },
    });
    const sid = asSessionId('s_nogit');
    const seqBefore = events.lastSeq(sid);
    const seqUser = appendUser(events, sid, '改 a');
    const cpId = service.beginTurn({
      sessionId: sid,
      workspaceRoot: ws,
      promptAnchorSeq: seqUser,
      truncateToSeq: seqBefore,
      inputText: '改 a',
    });

    // 关键：无 git 不再 fail-closed（旧行为会返回 ok:false 并阻断写入）
    const gate = await service.barrier.beforeWrite({
      sessionId: sid,
      runId: 'r1' as never,
      workspaceRoot: ws,
      toolName: 'write_file',
      permission: 'write',
      args: { path: join(ws, 'a.txt') },
    });
    expect(gate.ok).toBe(true);
    expect(captureCalled).toBe(false);
    expect(await service.isFileSnapshotAvailable()).toBe(false);

    write(ws, 'a.txt', 'a1');
    await service.finalizeTurn({ sessionId: sid, runId: 'r1' as never, workspaceRoot: ws });

    const view = service.list(sid).find((v) => v.id === cpId);
    expect(view?.status).toBe('ready');
    expect(view?.hasFileSnapshot).toBe(false);
    expect(view?.hasPromptRollback).toBe(true);

    // 提示词回退仍然可用
    const plan = await service.plan(sid, cpId);
    expect(plan.canRollback).toBe(true);
    expect(plan.files).toEqual([]);
    expect(plan.discardedMessages).toBe(1);
  });

  it('方案 B：回退到提问点 → 保留提问前的写入、撤销之后的写入、锚点仍可再次回退', async () => {
    const ws = temp('sh-turn-ws-');
    const dataDir = temp('sh-turn-data-');
    write(ws, 'before.txt', 'v0');
    write(ws, 'after.txt', 'a0');
    const events = fakeEvents();
    const sid = asSessionId('s_ask');
    const { service, repo } = makeService({ dataDir, events });

    // 1) 普通轮次：用户输入 → 提问前写入 before.txt
    const seqBefore = events.append(sid, { type: 'session.created', at: ts() });
    const seqUser = appendUser(events, sid, '先改 before.txt，然后问我');
    const cpTurn = service.beginTurn({
      sessionId: sid,
      workspaceRoot: ws,
      promptAnchorSeq: seqUser,
      truncateToSeq: seqBefore,
      inputText: '先改 before.txt，然后问我',
    });
    await service.barrier.beforeWrite({
      sessionId: sid,
      runId: 'r1' as never,
      workspaceRoot: ws,
      toolName: 'write_file',
      permission: 'write',
      args: { path: join(ws, 'before.txt') },
    });
    write(ws, 'before.txt', 'v1');
    await service.finalizeTurn({ sessionId: sid, runId: 'r1' as never, workspaceRoot: ws });

    // 2) ask_user 挂起 → 落提问点锚点（此刻 before.txt=v1 已在快照内）
    const seqAtSuspend = events.lastSeq(sid);
    const askId = await service.recordAskAnchor({
      sessionId: sid,
      runId: 'r1' as never,
      workspaceRoot: ws,
      requestId: 'h1',
      toolCallId: 't1' as never,
      llmToolCallId: 'call_1',
      questions: [
        {
          question: '选哪个方案？',
          header: '方案',
          options: [{ label: 'A', description: '方案 A' }],
          multiSelect: false,
        },
      ],
      messageLog: [
        { role: 'assistant', content: '需要确认一下' },
        { role: 'tool', toolCallId: 'call_1' as never, content: '{"suspended":true}' },
      ] as never,
      seqAtSuspend,
    });
    expect(askId).toBeTruthy();

    // 3) 用户作答后继续跑：又改了 before.txt 并新写 after.txt
    //    resume 后的第一次写会经 beforeWrite 懒建新的一轮回退点（真实链路），
    //    这一轮的 pre/post 才让「提问之后的写入」可被精确归属。
    await service.barrier.beforeWrite({
      sessionId: sid,
      runId: 'r2' as never,
      workspaceRoot: ws,
      toolName: 'write_file',
      permission: 'write',
      args: { path: join(ws, 'before.txt') },
    });
    await service.barrier.beforeWrite({
      sessionId: sid,
      runId: 'r2' as never,
      workspaceRoot: ws,
      toolName: 'write_file',
      permission: 'write',
      args: { path: join(ws, 'after.txt') },
    });
    events.append(sid, { type: 'message.appended', message: { role: 'user' } } as never);
    write(ws, 'before.txt', 'v2');
    write(ws, 'after.txt', 'a1');
    await service.finalizeTurn({ sessionId: sid, runId: 'r2' as never, workspaceRoot: ws });

    const plan = await service.plan(sid, askId as string);
    expect(plan.files.map((f) => `${f.path}:${f.action}`)).toEqual([
      'after.txt:restore',
      'before.txt:restore',
    ]);

    const result = await service.rollback({
      sessionId: sid,
      checkpointId: askId as string,
      confirm: true,
    });
    expect(result.kind).toBe('ask');
    expect(result.question?.questions[0]?.question).toBe('选哪个方案？');
    // 提问前的写入保留（v1），提问后的写入被撤销
    expect(read(ws, 'before.txt')).toBe('v1');
    expect(read(ws, 'after.txt')).toBe('a0');
    // 锚点保持 ready（可再次点同一回退点重新选答案），普通轮次行不受影响
    expect(repo.getById(askId as string)?.status).toBe('ready');
    expect(repo.getById(cpTurn)?.status).toBe('ready');
    // 事件流截断到提问时刻（+ rollback.performed）
    expect(events.lastSeq(sid)).toBe(seqAtSuspend + 1);
    // resume payload 完整 → 可再次作答
    const payload = service.loadAskAnchorPayload(sid, askId as string);
    expect(payload?.llmToolCallId).toBe('call_1');
    expect(payload?.messageLog).toHaveLength(2);
  });
  it('提问点：本会话没有写入 → 回退清单为空，不包含其他会话后来改的文件', async () => {
    const ws = temp('sh-turn-ws-');
    const dataDir = temp('sh-turn-data-');
    write(ws, 'mine.txt', 'm0');
    write(ws, 'other.txt', 'o0');
    const events = fakeEvents();
    const sid = asSessionId('s_ask_idle');
    const { service } = makeService({ dataDir, events });

    const askId = await service.recordAskAnchor({
      sessionId: sid,
      runId: 'r1' as never,
      workspaceRoot: ws,
      requestId: 'h1',
      toolCallId: 't1' as never,
      llmToolCallId: 'call_1',
      questions: [
        {
          question: '选哪个方案？',
          header: '方案',
          options: [{ label: 'A', description: '方案 A' }],
          multiSelect: false,
        },
      ],
      messageLog: [{ role: 'assistant', content: '需要确认一下' }] as never,
      seqAtSuspend: events.lastSeq(sid),
    });
    expect(askId).toBeTruthy();

    // 另一个会话（同一目录）在提问之后继续写文件：不属于本会话，必须被排除
    write(ws, 'other.txt', 'o1');

    const plan = await service.plan(sid, askId as string);
    expect(plan.files).toEqual([]);
    expect(plan.conflicts).toEqual([]);
    expect(plan.degraded).toBe(false);
    expect(plan.canRollback).toBe(true);
  });
});

function ts(): IsoTimestamp {
  return new Date().toISOString() as IsoTimestamp;
}
