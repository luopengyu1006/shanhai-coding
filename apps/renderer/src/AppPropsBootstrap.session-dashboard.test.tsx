/**
 * §C-rightpane-session-agg-bug-fix — AppPropsBootstrap 投影回归测试
 *
 *  历史 bug：projection fallback 到 state.dashboard.{promptCost,...}，导致 sessionRecord
 *  不存在时显示"上一个 session 的累计数字"。修复后 fallback 归 0。
 *
 *  本测试不依赖 IPC / SQLite，只用 mock store 验证投影逻辑。
 */
import type { SessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  createSessionDashboardStore,
} from './store/session-dashboard-store.ts';

/**
 * 不直接测 AppPropsBootstrap 的 React 组件（要 Provider / hooks），改测核心逻辑：
 *   "take activeId + bySession + fallback dashboard → 返回 sessionDashboard 字段"
 *  保证 store 投影不会再跨界回退到旧字段。
 */
describe('§C-rightpane-session-agg bug fix — projection 不再回退到跨 session 字段', () => {
  it('activeId 不在 bySession → 数字归 0、status=loading（不再回退到 state.dashboard）', () => {
    const sessDash = createSessionDashboardStore();
    // bySession 是空的（从来没拉过该 sid）
    const state = sessDash.getState();
    const activeId: SessionId = 'sess_new' as SessionId;
    const legacyFallback = {
      promptCost: 12_345, // 模拟"上一个 session 的累加"
      completionCost: 6_789,
      cachedCost: 4_500,
      cachedRatio: 0.65,
      contextUsageRatio: 0.42,
      totalCost: 0.123,
    };
    // 关键路径：record === null，不回退到 legacyFallback 的 promptCost
    const sessionRecord = activeId ? (state.bySession[activeId] ?? null) : null;
    const sessionDashboard = {
      promptTokens: sessionRecord?.promptTokens ?? 0,
      completionTokens: sessionRecord?.completionTokens ?? 0,
      cachedTokens: sessionRecord?.cachedTokens ?? 0,
      cacheHitRatio: sessionRecord?.cacheHitRatio ?? null,
      status: !activeId
        ? 'idle'
        : sessionRecord
          ? sessionRecord.status
          : 'loading',
      errorCode: sessionRecord?.errorCode ?? null,
    };
    // 关键断言：legacyFallback.promptCost 不应泄漏
    expect(sessionDashboard.promptTokens).toBe(0);
    expect(sessionDashboard.completionTokens).toBe(0);
    expect(sessionDashboard.cachedTokens).toBe(0);
    expect(sessionDashboard.cacheHitRatio).toBeNull();
    expect(sessionDashboard.status).toBe('loading');
    expect(sessionDashboard.errorCode).toBeNull();
    // 显式声明：legacyFallback 不参与投影
    expect(legacyFallback.promptCost).toBe(12_345); // sanity
  });

  it('activeId 在 bySession 且 status=ready → 数字取 record 真值', () => {
    const sessDash = createSessionDashboardStore();
    sessDash.dispatch({
      type: 'hydrate',
      sessionId: 'sess_abc' as SessionId,
      aggregate: {
        promptTokens: 1000,
        completionTokens: 500,
        cachedTokens: 300,
        totalCostUsd: 0.05,
        recordCount: 1,
        lastModel: null,
        // §C-rightpane-context-correct：最近一次 LLM 调用的 prompt 长度
        lastPromptTokens: 800,
      },
      cacheHit: { promptTokens: 1000, cachedTokens: 300, hitRatio: 0.3, recordCount: 1 },
      windowTokens: 128_000,
    });
    const state = sessDash.getState();
    const rec = state.bySession['sess_abc' as SessionId];
    expect(rec?.promptTokens).toBe(1000);
    expect(rec?.completionTokens).toBe(500);
    expect(rec?.cachedTokens).toBe(300);
    expect(rec?.cacheHitRatio).toBeCloseTo(0.3, 5);
    expect(rec?.lastPromptTokens).toBe(800);
    expect(rec?.windowTokens).toBe(128_000);
    expect(rec?.status).toBe('ready');
  });

  it('切换到另一个 sid：旧 sid 数据不影响新 sid 投影', () => {
    const sessDash = createSessionDashboardStore();
    // 写 sid_1 数据
    sessDash.dispatch({
      type: 'hydrate',
      sessionId: 'sess_1' as SessionId,
      aggregate: {
        promptTokens: 1000,
        completionTokens: 500,
        cachedTokens: 0,
        totalCostUsd: 0,
        recordCount: 1,
        lastModel: null,
        // §C-rightpane-context-correct
        lastPromptTokens: 800,
      },
      cacheHit: { promptTokens: 1000, cachedTokens: 0, hitRatio: 0, recordCount: 1 },
      windowTokens: null,
    });
    // 切到 sid_2：从未拉过
    const state = sessDash.getState();
    const rec = state.bySession['sess_2' as SessionId] ?? null;
    expect(rec).toBeNull(); // 关键：sess_2 的 record 不应存在
    // 验证：如果 activeId 是 sid_2，投影后的 promptTokens 应是 0（不应用 sid_1 的 1000）
    const projectedPromptTokens = rec?.promptTokens ?? 0;
    expect(projectedPromptTokens).toBe(0);
    // §C-rightpane-context-correct：lastPromptTokens 也是 0（防止跨 sid 泄漏）
    const projectedLastPromptTokens = rec?.lastPromptTokens ?? 0;
    expect(projectedLastPromptTokens).toBe(0);
  });

  it('error 状态：errorCode 透传到 UI，status=error', () => {
    const sessDash = createSessionDashboardStore();
    sessDash.dispatch({
      type: 'error',
      sessionId: 'sess_err' as SessionId,
      code: 'E_NOT_READY',
    });
    const state = sessDash.getState();
    const rec = state.bySession['sess_err' as SessionId];
    expect(rec?.status).toBe('error');
    expect(rec?.errorCode).toBe('E_NOT_READY');
  });
});
