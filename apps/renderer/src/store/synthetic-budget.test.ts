/**
 * §Budget-synth-pure 单测
 *
 *   - computeSyntheticBudget 的 fingerprint dedupe 行为
 *   - char-bucket / ratio-bucket / cache-bucket 量化精度
 *   - 跨 session 的 fingerprint 隔离（同一 session 内容不同 → fingerprint 不同）
 *   - 几个真实场景：重启恢复、切会话、cache 系列空/有
 *
 * §设计约束：
 *   - 纯函数，无 React / IPC 依赖 → Node.js 跑
 *   - 不依赖 session-store reducer（reducer 路径单独测在 session-store.test.ts）
 */
import type { CacheHitPointView } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  computeBudgetFingerprint,
  computeSyntheticBudget,
  DEFAULT_WINDOW_TOKENS,
  type SyntheticBudgetInputs,
  syntheticBudgetRunIdFallback,
} from './synthetic-budget.ts';

function baseInputs(overrides: Partial<SyntheticBudgetInputs> = {}): SyntheticBudgetInputs {
  return {
    sessionId: 'sess-a',
    messages: [],
    runs: [],
    cacheHitSeries: [],
    ...overrides,
  };
}

function cachePoint(date: string, hitRatio: number): CacheHitPointView {
  return {
    date,
    totalPromptTokens: 1000,
    totalCachedTokens: Math.round(1000 * hitRatio),
    hitRatio,
  };
}

describe('computeSyntheticBudget — fingerprint basic', () => {
  it('空 session + 空 cache → usageRatio=0 / cacheHitRatio=0', () => {
    const r1 = computeSyntheticBudget(baseInputs(), null);
    expect(r1.changed).toBe(true);
    expect(r1.report.usageRatio).toBe(0);
    expect(r1.report.cacheHitRatio).toBe(0);
    expect(r1.report.used).toBe(0);
    expect(r1.report.bySection.history).toBe(0);
  });

  it('同 fingerprint 二次调用 → changed=false（dedupe 有效）', () => {
    const a = computeSyntheticBudget(baseInputs(), null);
    const b = computeSyntheticBudget(baseInputs(), a.fingerprint);
    expect(a.changed).toBe(true);
    expect(b.changed).toBe(false);
  });

  it('fingerprint 不同时 → changed=true', () => {
    const a = computeSyntheticBudget(baseInputs(), null);
    const b = computeSyntheticBudget(
      // 加跨 bucket 的字符量（+200 字符，远超 50 桶阈值）
      baseInputs({ messages: [{ text: 'x'.repeat(200) }] }),
      a.fingerprint,
    );
    expect(b.changed).toBe(true);
  });
});

describe('computeSyntheticBudget — char-bucket 量化精度', () => {
  it('同 char-bucket 内小幅字符增长 → fingerprint 不变（避免每键击触发）', () => {
    // CHAR_BUCKET=50 → 50 字符以内增长不改变 fingerprint
    const a = computeSyntheticBudget(baseInputs({ messages: [{ text: 'a'.repeat(50) }] }), null);
    const b = computeSyntheticBudget(
      // +30 字符 → 仍在 50 桶里
      baseInputs({ messages: [{ text: 'a'.repeat(80) }] }),
      a.fingerprint,
    );
    expect(b.changed).toBe(false);
  });

  it('跨 char-bucket（+60 字符）→ fingerprint 变', () => {
    const a = computeSyntheticBudget(baseInputs({ messages: [{ text: 'a'.repeat(50) }] }), null);
    const b = computeSyntheticBudget(
      baseInputs({ messages: [{ text: 'a'.repeat(110) }] }),
      a.fingerprint,
    );
    expect(b.changed).toBe(true);
  });
});

describe('computeSyntheticBudget — ratio-bucket & cache-bucket 量化精度', () => {
  it('usageRatio 在 0.5% 内的小浮点抖动 → fingerprint 不变', () => {
    // 通过 char 数对应 ratio 微调（CHAR_BUCKET=50 / WINDOW=120000 → ratio_bucket=50/120000 ≈ 0.000417 < 0.005）
    // 验证：+40 字符 → ratio 抖动 ~0.33% < 0.5% bucket 阈值
    const a = computeSyntheticBudget(baseInputs({ messages: [{ text: 'x'.repeat(1200) }] }), null);
    const b = computeSyntheticBudget(
      baseInputs({ messages: [{ text: 'x'.repeat(1240) }] }),
      a.fingerprint,
    );
    expect(b.changed).toBe(false);
  });

  it('cacheHitRatio 在 0.1% 内的变化 → fingerprint 不变', () => {
    const a = computeSyntheticBudget(
      baseInputs({ cacheHitSeries: [cachePoint('2026-10-15', 0.42)] }),
      null,
    );
    // 0.42 + 0.0005 = 0.4205 → 量化到 0.1% 都是 420
    const b = computeSyntheticBudget(
      baseInputs({ cacheHitSeries: [cachePoint('2026-10-15', 0.4205)] }),
      a.fingerprint,
    );
    expect(b.changed).toBe(false);
  });
});

describe('computeSyntheticBudget — session 隔离', () => {
  it('不同 sessionId 即便内容相同 → fingerprint 不同（独立 dedupe 槽）', () => {
    const a = computeSyntheticBudget(baseInputs({ sessionId: 'sess-a' }), null);
    const b = computeSyntheticBudget({ ...baseInputs(), sessionId: 'sess-b' }, null);
    // 都是 changed=true（prev 对 sessionId 不同没用）
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });

  it('切会话：sess-a → sess-b 后回到 sess-a，fingerprint 仍可独立 dedupe', () => {
    const a1 = computeSyntheticBudget(baseInputs({ sessionId: 'sess-a' }), null);
    const b = computeSyntheticBudget({ ...baseInputs(), sessionId: 'sess-b' }, null);
    const a2 = computeSyntheticBudget(baseInputs({ sessionId: 'sess-a' }), a1.fingerprint);
    expect(b.changed).toBe(true);
    // sess-a 内容跟 a1 一致 → 不变
    expect(a2.changed).toBe(false);
  });
});

describe('computeSyntheticBudget — 真实场景', () => {
  it('重启恢复：loaded 10 条历史消息 → context% > 0 / cache% 仍是 0', () => {
    const msgs = Array.from({ length: 10 }, (_, i) => ({ text: `msg-${i} ${'x'.repeat(200)}` }));
    const r = computeSyntheticBudget(baseInputs({ messages: msgs, cacheHitSeries: [] }), null);
    expect(r.changed).toBe(true);
    expect(r.report.usageRatio).toBeGreaterThan(0);
    expect(r.report.cacheHitRatio).toBe(0);
    // 不应该爆 100%（10 条 × 200 字符 ≈ 571 tokens，远低于 120k）
    expect(r.report.usageRatio).toBeLessThan(0.05);
  });

  it('cacheHitSeries 落地前触发一次（空）→ cache% = 0；落地后（有点）→ cache% = 0（c-rightpane 退化为占位）', () => {
    // §C-rightpane-session-agg：synthetic-budget 不再读 cacheHitSeries（会话级真值走 SessionDashboardStore）
    //   这里保留对 changed=true 的断言（fp 改变仍触发），但不验证 cacheHitRatio（已固定为 0 占位）。
    const before = computeSyntheticBudget(baseInputs(), null);
    expect(before.report.cacheHitRatio).toBe(0);
    const after = computeSyntheticBudget(
      baseInputs({ cacheHitSeries: [cachePoint('2026-10-15', 0.65)] }),
      before.fingerprint,
    );
    expect(after.changed).toBe(true);
    // §C-rightpane-session-agg：cacheHitRatio 不再从 cacheHitSeries 取，固定为 0
    expect(after.report.cacheHitRatio).toBe(0);
  });

  it('usage 上限 = 1（防止 > 100%）', () => {
    const r = computeSyntheticBudget(
      baseInputs({ messages: [{ text: 'x'.repeat(500_000) }], contextWindow: 1000 }),
      null,
    );
    expect(r.report.usageRatio).toBe(1);
  });
});

describe('syntheticBudgetRunIdFallback', () => {
  it('不同时间戳 → 不同 id', () => {
    const a = syntheticBudgetRunIdFallback(1700000000000);
    const b = syntheticBudgetRunIdFallback(1700000000001);
    expect(a).not.toBe(b);
    expect(String(a).startsWith('r_synth_')).toBe(true);
  });
});

describe('computeBudgetFingerprint — 独立函数', () => {
  it('空 session 返回稳定的 fingerprint', () => {
    const f1 = computeBudgetFingerprint(baseInputs());
    const f2 = computeBudgetFingerprint(baseInputs());
    expect(f1).toBe(f2);
  });

  it('DEFAULT_WINDOW_TOKENS = 120000（manifest 公开常量）', () => {
    expect(DEFAULT_WINDOW_TOKENS).toBe(120_000);
  });
});
