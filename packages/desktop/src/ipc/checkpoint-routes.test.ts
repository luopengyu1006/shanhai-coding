import { describe, expect, it, vi } from 'vitest';
import { IpcRouter } from './ipc-router.ts';

// 「一键回退」IPC 路由契约：
//   * 服务未装配 → E_NOT_READY（不静默成功）
//   * 参数缺失 → E_BAD_REQUEST
//   * rollback 必须显式 confirm=true（防止误触）
//   * 冲突错误必须保留 details.conflicts（UI 二次确认依赖）

const sink = {
  isConsumerHealthy: () => true,
  pendingDeltaCount: () => 0,
  send: () => undefined,
};

function makeRouter(turnCheckpoints?: unknown) {
  const runtime = (turnCheckpoints ? { turnCheckpoints } : {}) as never;
  return new IpcRouter({ sink, runtime });
}

function fakeService() {
  return {
    list: vi.fn(() => [
      {
        id: 'cp-1',
        sessionId: 's-1',
        runId: null,
        createdAt: '2026-10-20T10:00:00.000Z',
        capturedAt: null,
        preview: '改暗色主题',
        status: 'ready',
        fileCount: 2,
        hasFileSnapshot: true,
        hasPromptRollback: true,
      },
    ]),
    plan: vi.fn(async () => ({
      checkpointId: 'cp-1',
      sessionId: 's-1',
      files: [],
      conflicts: [],
      discardedMessages: 1,
      promptText: '改暗色主题',
      canRollback: true,
      blockedReason: null,
      degraded: false,
    })),
    rollback: vi.fn(async () => ({
      checkpointId: 'cp-1',
      restored: 1,
      deleted: 0,
      merged: 0,
      conflicts: [],
      historyLastSeq: 3,
      promptText: '改暗色主题',
    })),
    purgeSession: vi.fn(async () => undefined),
  };
}

describe('IpcRouter — checkpoint 路由', () => {
  it('服务未装配 → E_NOT_READY', async () => {
    const router = makeRouter();
    const r = (await router.handle('shanhai.checkpoint.list', {
      params: { sessionId: 's-1' },
    })) as { ok: boolean; error?: { code: string } };
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('E_NOT_READY');
  });

  it('list：sessionId 必填，成功后返回 checkpoints', async () => {
    const svc = fakeService();
    const router = makeRouter(svc);

    const bad = (await router.handle('shanhai.checkpoint.list', { params: {} })) as {
      ok: boolean;
      error?: { code: string };
    };
    expect(bad.ok).toBe(false);
    expect(bad.error?.code).toBe('E_BAD_REQUEST');

    const ok = (await router.handle('shanhai.checkpoint.list', {
      params: { sessionId: 's-1' },
    })) as { ok: boolean; result?: { checkpoints: unknown[] } };
    expect(ok.ok).toBe(true);
    expect(ok.result?.checkpoints).toHaveLength(1);
    expect(svc.list).toHaveBeenCalledWith('s-1');
  });

  it('plan：透传 sessionId + checkpointId', async () => {
    const svc = fakeService();
    const router = makeRouter(svc);
    const r = (await router.handle('shanhai.checkpoint.plan', {
      params: { sessionId: 's-1', checkpointId: 'cp-1' },
    })) as { ok: boolean; result?: { checkpointId: string } };
    expect(r.ok).toBe(true);
    expect(r.result?.checkpointId).toBe('cp-1');
    expect(svc.plan).toHaveBeenCalledWith('s-1', 'cp-1');
  });

  it('rollback：缺 confirm 直接拒绝，且不调用服务', async () => {
    const svc = fakeService();
    const router = makeRouter(svc);
    const r = (await router.handle('shanhai.checkpoint.rollback', {
      params: { sessionId: 's-1', checkpointId: 'cp-1' },
    })) as { ok: boolean; error?: { code: string } };
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('E_BAD_REQUEST');
    expect(svc.rollback).not.toHaveBeenCalled();

    const ok = (await router.handle('shanhai.checkpoint.rollback', {
      params: { sessionId: 's-1', checkpointId: 'cp-1', confirm: true, force: true },
    })) as { ok: boolean };
    expect(ok.ok).toBe(true);
    expect(svc.rollback).toHaveBeenCalledWith({
      sessionId: 's-1',
      checkpointId: 'cp-1',
      confirm: true,
      force: true,
    });
  });

  it('rollback 冲突 → 保留 details.conflicts 供 UI 二次确认', async () => {
    const svc = fakeService();
    svc.rollback.mockRejectedValueOnce(
      Object.assign(new Error('有 1 个文件存在冲突，已停止回退（未修改任何文件）'), {
        code: 'E_CHECKPOINT_CONFLICT',
        details: { conflicts: ['src/App.tsx'] },
      }),
    );
    const router = makeRouter(svc);
    const r = (await router.handle('shanhai.checkpoint.rollback', {
      params: { sessionId: 's-1', checkpointId: 'cp-1', confirm: true },
    })) as {
      ok: boolean;
      error?: { code: string; userMessage: string; details?: { conflicts?: string[] } };
    };
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('E_CHECKPOINT_CONFLICT');
    expect(r.error?.userMessage).toContain('未修改任何文件');
    expect(r.error?.details?.conflicts).toEqual(['src/App.tsx']);
  });
});
