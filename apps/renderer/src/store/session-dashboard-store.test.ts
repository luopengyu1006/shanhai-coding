/**
 * §C-rightpane-session-agg — Session Dashboard store reducer 单测
 *
 *  这组测试不依赖 IPC / SQLite，只覆盖 reducer 逻辑与 fingerprint dedupe 路径。
 *  验证 store 在：
 *    - load/start → status='loading'
 *    - hydrate（带 aggregate + cacheHit）→ status='ready'，数字字段取真值
 *    - update（run.completed delta）→ 增量累加 + lastUpdatedAt 更新
 *    - window/set → 单独更新 windowTokens
 *    - error → status='error'，errorCode 写入
 *    - reset(sid) → 仅删该 sid record；reset() 无参数 → 清 all
 *
 *  跑测试：`pnpm -F renderer test session-dashboard`
 */
import type { SessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  createSessionDashboardStore,
  emptySessionDashboard,
  type SessionDashboardState,
} from './session-dashboard-store.ts';

const SID = 'sess_test_001' as SessionId;

describe('sessionDashboardReducer — §C-rightpane-session-agg', () => {
  it('初始状态是空 record map', () => {
    const s = createSessionDashboardStore();
    expect(s.getState().bySession).toEqual({});
  });

  it('load/start → 该 sid record 出现，status=loading，数字字段默认 0', () => {
    const s = createSessionDashboardStore();
    s.dispatch({ type: 'load/start', sessionId: SID });
    const rec = s.getState().bySession[SID];
    expect(rec).toBeDefined();
    expect(rec?.status).toBe('loading');
    expect(rec?.promptTokens).toBe(0);
    expect(rec?.cacheHitRatio).toBeNull();
  });

  it('hydrate → status=ready，真值来自 aggregate / cacheHit', () => {
    const s = createSessionDashboardStore();
    s.dispatch({
      type: 'hydrate',
      sessionId: SID,
      aggregate: {
        promptTokens: 12_345,
        completionTokens: 6_789,
        cachedTokens: 4_500,
        totalCostUsd: 0.123,
        recordCount: 3,
        lastModel: { providerId: 'openai', modelId: 'gpt-4o' },
        // §C-rightpane-context-correct：最近一次 LLM 调用的 prompt 长度
        lastPromptTokens: 12_345,
      },
      cacheHit: {
        promptTokens: 12_345,
        cachedTokens: 4_500,
        hitRatio: 4_500 / 12_345,
        recordCount: 3,
      },
      windowTokens: 128_000,
    });
    const rec = s.getState().bySession[SID];
    expect(rec?.status).toBe('ready');
    expect(rec?.promptTokens).toBe(12_345);
    expect(rec?.completionTokens).toBe(6_789);
    expect(rec?.cachedTokens).toBe(4_500);
    expect(rec?.totalCostUsd).toBeCloseTo(0.123, 6);
    expect(rec?.lastModel).toEqual({ providerId: 'openai', modelId: 'gpt-4o' });
    expect(rec?.windowTokens).toBe(128_000);
    expect(rec?.cacheHitRatio).toBeCloseTo(4_500 / 12_345, 5);
    expect(rec?.lastUpdatedAt).not.toBeNull();
  });

  it('hydrate + cacheHit=null 时 cacheHitRatio 保持 null（无数据）', () => {
    const s = createSessionDashboardStore();
    s.dispatch({
      type: 'hydrate',
      sessionId: SID,
      aggregate: {
        promptTokens: 100,
        completionTokens: 50,
        cachedTokens: 0,
        totalCostUsd: 0,
        recordCount: 0,
        lastModel: null,
        // §C-rightpane-context-correct：recordCount=0 → null
        lastPromptTokens: null,
      },
      cacheHit: null,
      windowTokens: null,
    });
    const rec = s.getState().bySession[SID];
    expect(rec?.cacheHitRatio).toBeNull();
    expect(rec?.windowTokens).toBeNull();
    expect(rec?.lastPromptTokens).toBeNull();
  });

  it('update(delta) → 增量累加 + lastModel 替换', () => {
    const s = createSessionDashboardStore();
    s.dispatch({ type: 'load/start', sessionId: SID });
    s.dispatch({
      type: 'update',
      delta: {
        sessionId: SID,
        promptTokens: 100,
        completionTokens: 50,
        cachedTokens: 30,
        costUsd: 0.01,
        providerId: 'anthropic',
        modelId: 'claude-3.5',
      },
    });
    s.dispatch({
      type: 'update',
      delta: { sessionId: SID, promptTokens: 200, costUsd: 0.005 },
    });
    const rec = s.getState().bySession[SID];
    expect(rec?.promptTokens).toBe(300);
    expect(rec?.completionTokens).toBe(50);
    expect(rec?.cachedTokens).toBe(30);
    expect(rec?.totalCostUsd).toBeCloseTo(0.015, 6);
    expect(rec?.lastModel).toEqual({ providerId: 'anthropic', modelId: 'claude-3.5' });
  });

  it('window/set → 单字段更新（不影响其它字段）', () => {
    const s = createSessionDashboardStore();
    s.dispatch({
      type: 'hydrate',
      sessionId: SID,
      aggregate: {
        promptTokens: 1_000,
        completionTokens: 0,
        cachedTokens: 0,
        totalCostUsd: 0,
        recordCount: 1,
        lastModel: null,
        lastPromptTokens: 1_000,
      },
      cacheHit: null,
      windowTokens: 32_000,
    });
    s.dispatch({ type: 'window/set', sessionId: SID, windowTokens: 200_000 });
    expect(s.getState().bySession[SID]?.windowTokens).toBe(200_000);
  });

  it('error → status=error 保留已有数字字段', () => {
    const s = createSessionDashboardStore();
    s.dispatch({
      type: 'hydrate',
      sessionId: SID,
      aggregate: {
        promptTokens: 5_000,
        completionTokens: 0,
        cachedTokens: 0,
        totalCostUsd: 0,
        recordCount: 1,
        lastModel: null,
        lastPromptTokens: 5_000,
      },
      cacheHit: null,
      windowTokens: null,
    });
    s.dispatch({ type: 'error', sessionId: SID, code: 'E_NOT_READY' });
    const rec = s.getState().bySession[SID];
    expect(rec?.status).toBe('error');
    expect(rec?.errorCode).toBe('E_NOT_READY');
    expect(rec?.promptTokens).toBe(5_000); // 保留，不回退成 0
  });

  it('reset(sid) → 仅清该 sid；reset() → 清全部', () => {
    const s = createSessionDashboardStore();
    const sidB = 'sess_test_002' as SessionId;
    // 用 hydrate 写两个 sid
    for (const sid of [SID, sidB]) {
      s.dispatch({
        type: 'hydrate',
        sessionId: sid,
        aggregate: {
          promptTokens: 100,
          completionTokens: 0,
          cachedTokens: 0,
          totalCostUsd: 0,
          recordCount: 1,
          lastModel: null,
          // §C-rightpane-context-correct
          lastPromptTokens: 80,
        },
        cacheHit: null,
        windowTokens: null,
      });
    }
    expect(Object.keys(s.getState().bySession)).toHaveLength(2);
    s.dispatch({ type: 'reset', sessionId: SID });
    expect(Object.keys(s.getState().bySession)).toEqual([sidB]);
    s.dispatch({ type: 'reset' });
    expect(s.getState().bySession).toEqual({});
  });

  it('subscribe 回调能感知 dispatch', () => {
    const s = createSessionDashboardStore();
    const seen: SessionDashboardState[] = [s.getState()];
    const unsub = s.subscribe(() => {
      seen.push(s.getState());
    });
    s.dispatch({ type: 'load/start', sessionId: SID });
    s.dispatch({
      type: 'hydrate',
      sessionId: SID,
      aggregate: {
        promptTokens: 100,
        completionTokens: 0,
        cachedTokens: 0,
        totalCostUsd: 0,
        recordCount: 0,
        lastModel: null,
        // §C-rightpane-context-correct：recordCount=0 → null
        lastPromptTokens: null,
      },
      cacheHit: null,
      windowTokens: null,
    });
    unsub();
    s.dispatch({ type: 'load/start', sessionId: 'sess_other' as SessionId });
    // 应该在 dispatch 后 listener 回调至少 3 次（初始 + 2 个有效 dispatch + 第 3 次不被监听）
    expect(seen.length).toBeGreaterThanOrEqual(3);
  });
});

describe('emptySessionDashboard 兜底常量', () => {
  it('与 reducer hydrate 后的 idle 形态一致', () => {
    const e = emptySessionDashboard();
    expect(e.promptTokens).toBe(0);
    expect(e.cacheHitRatio).toBeNull();
    expect(e.status).toBe('idle');
    expect(e.windowTokens).toBeNull();
    expect(e.lastPromptTokens).toBeNull();
  });
});

// §C-rightpane-cacheHit-realtime：update 实时刷新 cacheHitRatio（解决右栏缓存命中不同步问题）
describe('cacheHitRatio — §C-rightpane-cacheHit-realtime 行为', () => {
  it('update 累加后，cacheHitRatio 自动按 cached/prompt 重算', () => {
    const s = createSessionDashboardStore();
    s.dispatch({ type: 'load/start', sessionId: SID });
    // 初始 cacheHitRatio 为 null
    expect(s.getState().bySession[SID]?.cacheHitRatio).toBeNull();
    s.dispatch({
      type: 'update',
      delta: {
        sessionId: SID,
        promptTokens: 1000,
        completionTokens: 200,
        cachedTokens: 300,
        costUsd: 0.01,
      },
    });
    let rec = s.getState().bySession[SID];
    expect(rec?.cacheHitRatio).toBeCloseTo(0.3, 5);
    expect(rec?.cacheHitPromptTokens).toBe(1000);
    // 再次累加：只加 promptTokens（说明 cachedTokens 没变也能正确重新计算）
    s.dispatch({
      type: 'update',
      delta: { sessionId: SID, promptTokens: 200, completionTokens: 50 },
    });
    rec = s.getState().bySession[SID];
    // prompt 累计 1000+200=1200，cached 累计仍为 300 → 命中率 300/1200=0.25
    expect(rec?.cacheHitRatio).toBeCloseTo(0.25, 5);
    expect(rec?.cacheHitPromptTokens).toBe(1200);
  });

  it('hydrate 设置 ratio 后，update 即使不带 promptTokens delta 也不破坏 ratio', () => {
    const s = createSessionDashboardStore();
    // 先 hydrate 设置一个非 null 的 ratio
    s.dispatch({
      type: 'hydrate',
      sessionId: SID,
      aggregate: {
        promptTokens: 500,
        completionTokens: 100,
        cachedTokens: 100,
        totalCostUsd: 0.01,
        recordCount: 1,
        lastModel: null,
        lastPromptTokens: 500,
      },
      cacheHit: { promptTokens: 500, cachedTokens: 100, hitRatio: 0.2, recordCount: 1 },
      windowTokens: null,
    });
    expect(s.getState().bySession[SID]?.cacheHitRatio).toBeCloseTo(0.2, 5);
    // update 累加 promptTokens=0（极特殊场景）：nextPromptTokens=500>0，依然能算
    s.dispatch({
      type: 'update',
      delta: { sessionId: SID, completionTokens: 0 },
    });
    expect(s.getState().bySession[SID]?.cacheHitRatio).toBeCloseTo(0.2, 5);
  });
});

// §C-rightpane-context-correct：lastPromptTokens 是"覆盖"而非"累加"
//   单一测试覆盖完整行为：hydrate + 多次 run.completed update
//   验证：lastPromptTokens 是"最近一次 LLM 调的 prompt 长度"，不是 sum
describe('lastPromptTokens — §C-rightpane-context-correct 行为', () => {
  it('update 累加字段（promptTokens/completionTokens）+ 覆盖字段（lastPromptTokens）', () => {
    const s = createSessionDashboardStore();
    // 第 1 轮 run.completed：prompt=100, completion=50
    s.dispatch({
      type: 'update',
      delta: {
        sessionId: SID,
        promptTokens: 100,
        completionTokens: 50,
        // 单值覆盖 lastPromptTokens = 100
        lastPromptTokens: 100,
      },
    });
    let rec = s.getState().bySession[SID];
    expect(rec?.promptTokens).toBe(100); // 累加
    expect(rec?.completionTokens).toBe(50); // 累加
    expect(rec?.lastPromptTokens).toBe(100); // 单值
    // 第 2 轮 run.completed：prompt=200, completion=80
    s.dispatch({
      type: 'update',
      delta: {
        sessionId: SID,
        promptTokens: 200,
        completionTokens: 80,
        // 新的最近一次 LLM 调的 prompt 长度
        lastPromptTokens: 200,
      },
    });
    rec = s.getState().bySession[SID];
    expect(rec?.promptTokens).toBe(300); // 累加：100+200
    expect(rec?.completionTokens).toBe(130); // 累加：50+80
    expect(rec?.lastPromptTokens).toBe(200); // 覆盖：取最新（不是 100+200=300）
  });

  it('update 不提供 lastPromptTokens → 保留上一次值', () => {
    const s = createSessionDashboardStore();
    s.dispatch({
      type: 'hydrate',
      sessionId: SID,
      aggregate: {
        promptTokens: 100,
        completionTokens: 0,
        cachedTokens: 0,
        totalCostUsd: 0,
        recordCount: 1,
        lastModel: null,
        lastPromptTokens: 80,
      },
      cacheHit: null,
      windowTokens: null,
    });
    // 不带 lastPromptTokens 的 update：保留 80
    s.dispatch({
      type: 'update',
      delta: { sessionId: SID, promptTokens: 50 },
    });
    expect(s.getState().bySession[SID]?.lastPromptTokens).toBe(80);
  });
});
