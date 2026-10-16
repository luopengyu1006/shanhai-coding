/**
 * §C-rightpane-session-agg — IpcRouter 的 session 级聚合路由单测
 *
 *  不依赖 better-sqlite3，模拟 InMemoryUsage（用法见 ipc-router.test.ts 的全局 fixture）。
 *  验证：
 *    - shanhai.usage.sessionAggregate 路由到 usage.sessionAggregate，正确取参 + 透传
 *    - shanhai.usage.sessionCacheHit 路由到 usage.sessionCacheHit
 *    - usage 没绑定 → E_NOT_READY
 *    - sessionId 缺失 → E_BAD_REQUEST
 *    - hit=null 是合法空态（recordCount=0 时）
 */

import type { SessionAggregateView, SessionCacheHitView, SessionId } from '@shanhai/contracts';
import type { SessionAggregate, SessionCacheHit } from '@shanhai/storage';
import { describe, expect, it } from 'vitest';
import type { UsageRepositoryHandle } from '@shanhai/storage';
import { IpcRouter } from './ipc-router.ts';

class StubUsage implements UsageRepositoryHandle {
  aggregate(): never {
    throw new Error('not used');
  }
  dailyCost(): never {
    throw new Error('not used');
  }
  monthlyCost(): never {
    throw new Error('not used');
  }
  byRole(): never {
    throw new Error('not used');
  }
  byModel(): never {
    throw new Error('not used');
  }
  cacheHitSeries(): never {
    throw new Error('not used');
  }
  addRecord(): { changes: number; lastInsertRowid: number | bigint } {
    return { changes: 0, lastInsertRowid: 0 };
  }
  sessionAggregate(sessionId: string): SessionAggregate {
    if (sessionId === 'sess_nodata') {
      return {
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        totalCostUsd: 0,
        recordCount: 0,
        lastModel: null,
        // §C-rightpane-context-correct：recordCount=0 → null
        lastPromptTokens: null,
      };
    }
    return {
      promptTokens: 12_345,
      completionTokens: 6_789,
      cachedTokens: 4_500,
      totalCostUsd: 0.123,
      recordCount: 3,
      lastModel: { providerId: 'openai', modelId: 'gpt-4o' },
      // §C-rightpane-context-correct：最近一次 LLM 调用的 prompt 长度
      lastPromptTokens: 8_500,
    };
  }
  sessionCacheHit(sessionId: string): SessionCacheHit | null {
    if (sessionId === 'sess_nohit') return null;
    return {
      promptTokens: 12_345,
      cachedTokens: 4_500,
      hitRatio: 4_500 / 12_345,
      recordCount: 3,
    };
  }
}

interface HandleEnvelope {
  ok: boolean;
  result?: unknown;
  error?: { code?: string; message?: string };
}

async function invoke(
  router: IpcRouter,
  channel: string,
  params: unknown,
): Promise<HandleEnvelope> {
  const env = {
    channel,
    requestId: 'req_test',
    params,
    at: new Date().toISOString(),
  } as never;
  const out = (await router.handle(channel, env)) as HandleEnvelope;
  return out;
}

describe('IpcRouter — §C-rightpane-session-agg 路由', () => {
  it('shanhai.usage.sessionAggregate → 用 usage.sessionAggregate 真值', async () => {
    const router = new IpcRouter({
      runtime: {} as never,
      usage: new StubUsage(),
      textBatchMs: 16,
      progressBatchMs: 100,
      budgetMinIntervalMs: 2000,
      budgetSignificantDelta: 0.01,
      partialOutputMaxBytes: 4096,
    });
    try {
      const out = await invoke(router, 'shanhai.usage.sessionAggregate', {
        sessionId: 'sess_abc' as SessionId,
      });
      expect(out.ok).toBe(true);
      const result = out.result as { sessionId: string; aggregate: SessionAggregate };
      expect(result.sessionId).toBe('sess_abc');
      expect(result.aggregate.promptTokens).toBe(12_345);
      expect(result.aggregate.lastModel?.modelId).toBe('gpt-4o');
    } finally {
      await router.dispose();
    }
  });

  it('shanhai.usage.sessionAggregate recordCount=0 → 数值全 0（非错误）', async () => {
    const router = new IpcRouter({
      runtime: {} as never,
      usage: new StubUsage(),
      textBatchMs: 16,
      progressBatchMs: 100,
      budgetMinIntervalMs: 2000,
      budgetSignificantDelta: 0.01,
      partialOutputMaxBytes: 4096,
    });
    try {
      const out = await invoke(router, 'shanhai.usage.sessionAggregate', {
        sessionId: 'sess_nodata' as SessionId,
      });
      expect(out.ok).toBe(true);
      const result = out.result as { aggregate: SessionAggregate };
      expect(result.aggregate.recordCount).toBe(0);
      expect(result.aggregate.promptTokens).toBe(0);
      expect(result.aggregate.lastModel).toBeNull();
    } finally {
      await router.dispose();
    }
  });

  it('shanhai.usage.sessionCacheHit → 真值', async () => {
    const router = new IpcRouter({
      runtime: {} as never,
      usage: new StubUsage(),
      textBatchMs: 16,
      progressBatchMs: 100,
      budgetMinIntervalMs: 2000,
      budgetSignificantDelta: 0.01,
      partialOutputMaxBytes: 4096,
    });
    try {
      const out = await invoke(router, 'shanhai.usage.sessionCacheHit', {
        sessionId: 'sess_abc' as SessionId,
      });
      expect(out.ok).toBe(true);
      const result = out.result as { hit: SessionCacheHit | null };
      expect(result.hit).not.toBeNull();
      expect(result.hit?.promptTokens).toBe(12_345);
      expect(result.hit?.hitRatio).toBeCloseTo(4_500 / 12_345, 5);
    } finally {
      await router.dispose();
    }
  });

  it('shanhai.usage.sessionCacheHit 无记录 → hit=null（合法空态）', async () => {
    const router = new IpcRouter({
      runtime: {} as never,
      usage: new StubUsage(),
      textBatchMs: 16,
      progressBatchMs: 100,
      budgetMinIntervalMs: 2000,
      budgetSignificantDelta: 0.01,
      partialOutputMaxBytes: 4096,
    });
    try {
      const out = await invoke(router, 'shanhai.usage.sessionCacheHit', {
        sessionId: 'sess_nohit' as SessionId,
      });
      expect(out.ok).toBe(true);
      const result = out.result as { hit: SessionCacheHit | null };
      expect(result.hit).toBeNull();
    } finally {
      await router.dispose();
    }
  });

  it('sessionId 缺失 → E_BAD_REQUEST', async () => {
    const router = new IpcRouter({
      runtime: {} as never,
      usage: new StubUsage(),
      textBatchMs: 16,
      progressBatchMs: 100,
      budgetMinIntervalMs: 2000,
      budgetSignificantDelta: 0.01,
      partialOutputMaxBytes: 4096,
    });
    try {
      const out = await invoke(router, 'shanhai.usage.sessionAggregate', {});
      expect(out.ok).toBe(false);
      expect(out.error?.code).toBe('E_BAD_REQUEST');
    } finally {
      await router.dispose();
    }
  });

  it('usage 没绑定 → E_NOT_READY', async () => {
    const router = new IpcRouter({
      runtime: {} as never,
      // 不传 usage
      textBatchMs: 16,
      progressBatchMs: 100,
      budgetMinIntervalMs: 2000,
      budgetSignificantDelta: 0.01,
      partialOutputMaxBytes: 4096,
    });
    try {
      const out = await invoke(router, 'shanhai.usage.sessionAggregate', {
        sessionId: 'sess_abc' as SessionId,
      });
      expect(out.ok).toBe(false);
      expect(out.error?.code).toBe('E_NOT_READY');
    } finally {
      await router.dispose();
    }
  });
});
