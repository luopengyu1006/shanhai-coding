// SPEC §19 M5-18 / ADR-0048 — 仪表盘 v2 组件测试
//
//   与 M5-16 PermissionRulesPanel 同范式（纯展示 + 状态从 caller 注入）：
//   测试用 renderToStaticMarkup 验证每个子组件在各种数据状态下的 HTML 输出。

import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  BudgetStatusBar,
  ByModelTable,
  ByRoleStackedChart,
  CacheHitSeriesChart,
  DashboardV2,
  type DashboardV2Props,
} from './dashboard-v2.tsx';

// ─── 1. 工厂 helpers ─────────────────────────────────────
function makeProps(overrides: Partial<DashboardV2Props> = {}): DashboardV2Props {
  return {
    scope: 'today',
    byRole: [
      {
        role: 'executor',
        totalCostUsd: 0.5,
        totalPromptTokens: 1000,
        totalCompletionTokens: 500,
        totalCachedTokens: 200,
        callCount: 5,
      },
      {
        role: 'compactor',
        totalCostUsd: 0.01,
        totalPromptTokens: 50,
        totalCompletionTokens: 20,
        totalCachedTokens: 0,
        callCount: 1,
      },
    ],
    byModel: [
      {
        providerId: 'openai',
        modelId: 'gpt-4',
        totalCostUsd: 0.4,
        totalPromptTokens: 800,
        totalCompletionTokens: 400,
        totalCachedTokens: 150,
        callCount: 4,
      },
      {
        providerId: 'anthropic',
        modelId: 'claude-3',
        totalCostUsd: 0.11,
        totalPromptTokens: 250,
        totalCompletionTokens: 120,
        totalCachedTokens: 50,
        callCount: 2,
      },
    ],
    cacheHitSeries: [
      { date: '2026-09-21', totalPromptTokens: 100, totalCachedTokens: 50, hitRatio: 0.5 },
      { date: '2026-09-22', totalPromptTokens: 200, totalCachedTokens: 150, hitRatio: 0.75 },
    ],
    budgetStatus: {
      allowed: true,
      scope: null,
      usedCostUsd: 0.51,
      capCostUsd: null,
      remainingUsd: null,
      reason: 'within caps',
      dailyUsedCostUsd: 0.51,
      dailyCapCostUsd: 5.0,
      monthlyUsedCostUsd: 1.5,
      monthlyCapCostUsd: 30.0,
      asOfIsoTimestamp: '2026-09-23T12:00:00.000Z',
    },
    busy: false,
    error: null,
    onRefresh: () => undefined,
    onChangeScope: (scope) => {
      void scope;
    },
    ...overrides,
  };
}

describe('ByRoleStackedChart — §14.2.2 堆叠柱状', () => {
  it('每 role 一行横向条 + 显示 cost / tokens / 调用次数', () => {
    const html = renderToStaticMarkup(
      <ByRoleStackedChart
        rows={[
          {
            role: 'executor',
            totalCostUsd: 0.5,
            totalPromptTokens: 1000,
            totalCompletionTokens: 500,
            totalCachedTokens: 200,
            callCount: 5,
          },
        ]}
        totalCostUsd={0.51}
      />,
    ) as string;
    expect(html).toContain('executor');
    expect(html).toContain('0.5000');
    expect(html).toContain('1.5k'); // prompt tokens (1k)
    expect(html).toContain('5 calls');
  });

  it('空 rows → 空态文案', () => {
    const html = renderToStaticMarkup(<ByRoleStackedChart rows={[]} totalCostUsd={0} />) as string;
    expect(html).toContain('暂无 role 维度数据');
  });

  it('按比例显示 bar 宽度（最大 role 占 100%）', () => {
    const html = renderToStaticMarkup(
      <ByRoleStackedChart
        rows={[
          {
            role: 'big',
            totalCostUsd: 0.4,
            totalPromptTokens: 100,
            totalCompletionTokens: 100,
            totalCachedTokens: 0,
            callCount: 1,
          },
          {
            role: 'small',
            totalCostUsd: 0.1,
            totalPromptTokens: 10,
            totalCompletionTokens: 10,
            totalCachedTokens: 0,
            callCount: 1,
          },
        ]}
        totalCostUsd={0.5}
      />,
    ) as string;
    // data-width 与 console 一致（toFixed(1) → 100.0% / 25.0%）
    expect(html).toContain('data-width="100.0%');
    expect(html).toContain('data-width="25.0%');
  });
});

describe('ByModelTable — §14.2.2 按模型分组表格', () => {
  it('每行显示 (providerId, modelId, cost, tokens, callCount)', () => {
    const html = renderToStaticMarkup(
      <ByModelTable
        rows={[
          {
            providerId: 'openai',
            modelId: 'gpt-4',
            totalCostUsd: 0.4,
            totalPromptTokens: 1000,
            totalCompletionTokens: 500,
            totalCachedTokens: 200,
            callCount: 4,
          },
        ]}
        totalCostUsd={0.4}
      />,
    ) as string;
    expect(html).toContain('openai');
    expect(html).toContain('gpt-4');
    expect(html).toContain('0.4000');
    expect(html).toContain('4 calls');
  });

  it('空 rows → 空态文案', () => {
    const html = renderToStaticMarkup(<ByModelTable rows={[]} totalCostUsd={0} />) as string;
    expect(html).toContain('暂无 model 维度数据');
  });
});

describe('CacheHitSeriesChart — §14.2.2 缓存命中率折线', () => {
  it('每个点显示 date + hitRatio%', () => {
    const html = renderToStaticMarkup(
      <CacheHitSeriesChart
        points={[
          { date: '2026-09-21', totalPromptTokens: 100, totalCachedTokens: 50, hitRatio: 0.5 },
          { date: '2026-09-22', totalPromptTokens: 200, totalCachedTokens: 150, hitRatio: 0.75 },
        ]}
      />,
    ) as string;
    expect(html).toContain('2026-09-21');
    expect(html).toContain('50.0%');
    expect(html).toContain('2026-09-22');
    expect(html).toContain('75.0%');
  });

  it('命中 < 30% 显示告警高亮', () => {
    const html = renderToStaticMarkup(
      <CacheHitSeriesChart
        points={[
          { date: '2026-09-23', totalPromptTokens: 100, totalCachedTokens: 10, hitRatio: 0.1 },
        ]}
      />,
    ) as string;
    expect(html).toContain('data-warn="true"');
  });

  it('空 points → 空态文案', () => {
    const html = renderToStaticMarkup(<CacheHitSeriesChart points={[]} />) as string;
    expect(html).toContain('暂无缓存命中率数据');
  });
});

describe('BudgetStatusBar — §14.2.2 / §16.6 预算条 + 熔断状态', () => {
  it('未触 cap（allowed=true）显示 "正常" 徽章', () => {
    const html = renderToStaticMarkup(
      <BudgetStatusBar
        status={{
          allowed: true,
          scope: null,
          usedCostUsd: 0.5,
          capCostUsd: null,
          remainingUsd: null,
          reason: 'within caps',
          dailyUsedCostUsd: 0.5,
          dailyCapCostUsd: 5.0,
          monthlyUsedCostUsd: 1.5,
          monthlyCapCostUsd: 30.0,
          asOfIsoTimestamp: '2026-09-23T12:00:00.000Z',
        }}
      />,
    ) as string;
    expect(html).toContain('正常');
    expect(html).toContain('日预算');
    expect(html).toContain('0.5000 / 5.0000 USD');
  });

  it('日 cap 触限（allowed=false, scope=daily）显示 "熔断" 徽章', () => {
    const html = renderToStaticMarkup(
      <BudgetStatusBar
        status={{
          allowed: false,
          scope: 'daily',
          usedCostUsd: 5.0,
          capCostUsd: 5.0,
          remainingUsd: 0,
          reason: 'daily cost cap exceeded',
          dailyUsedCostUsd: 5.0,
          dailyCapCostUsd: 5.0,
          monthlyUsedCostUsd: 5.0,
          monthlyCapCostUsd: 30.0,
          asOfIsoTimestamp: '2026-09-23T12:00:00.000Z',
        }}
      />,
    ) as string;
    expect(html).toContain('熔断');
    expect(html).toContain('data-breaker="daily"');
  });

  it('月 cap 触限显示 scope=monthly', () => {
    const html = renderToStaticMarkup(
      <BudgetStatusBar
        status={{
          allowed: false,
          scope: 'monthly',
          usedCostUsd: 30.0,
          capCostUsd: 30.0,
          remainingUsd: 0,
          reason: 'monthly cost cap exceeded',
          dailyUsedCostUsd: 0.5,
          dailyCapCostUsd: 5.0,
          monthlyUsedCostUsd: 30.0,
          monthlyCapCostUsd: 30.0,
          asOfIsoTimestamp: '2026-09-23T12:00:00.000Z',
        }}
      />,
    ) as string;
    expect(html).toContain('data-breaker="monthly"');
  });

  it('无 cap 配置（capCostUsd=null）显示 "无 cap" 提示', () => {
    const html = renderToStaticMarkup(
      <BudgetStatusBar
        status={{
          allowed: true,
          scope: null,
          usedCostUsd: 0.5,
          capCostUsd: null,
          remainingUsd: null,
          reason: 'within caps',
          dailyUsedCostUsd: 0.5,
          dailyCapCostUsd: null,
          monthlyUsedCostUsd: 1.5,
          monthlyCapCostUsd: null,
          asOfIsoTimestamp: '2026-09-23T12:00:00.000Z',
        }}
      />,
    ) as string;
    expect(html).toContain('无 cap');
  });
});

describe('DashboardV2 — 容器', () => {
  it('visible=onRefresh 提供时渲染各子组件', () => {
    const html = renderToStaticMarkup(<DashboardV2 {...makeProps()} />) as string;
    expect(html).toContain('仪表盘');
    expect(html).toContain('按 role 分布');
    expect(html).toContain('按 model 分布');
    expect(html).toContain('缓存命中率');
    expect(html).toContain('预算与熔断');
    // 子组件透传 props
    expect(html).toContain('executor');
    expect(html).toContain('openai');
    expect(html).toContain('正常');
  });

  it('scope toggle 显示三个时窗按钮', () => {
    const html = renderToStaticMarkup(<DashboardV2 {...makeProps()} />) as string;
    expect(html).toContain('data-scope="today"');
    expect(html).toContain('data-scope="month"');
    expect(html).toContain('data-scope="all"');
  });

  it('busy=true 显示 loading 状态', () => {
    const html = renderToStaticMarkup(<DashboardV2 {...makeProps({ busy: true })} />) as string;
    expect(html).toContain('data-busy="true"');
  });

  it('error 非 null 显示错误段', () => {
    const html = renderToStaticMarkup(
      <DashboardV2 {...makeProps({ error: 'load failed' })} />,
    ) as string;
    expect(html).toContain('data-error="load failed"');
  });

  it('onRefresh 未传 → visible=false 容器不渲染（向后兼容旧 caller）', () => {
    const props = makeProps();
    // exactOptionalPropertyTypes 守护：必须真用 prop omission 测，而不能传 undefined。
    const { onRefresh: _onRefresh, ...rest } = props;
    void _onRefresh;
    const html = renderToStaticMarkup(<DashboardV2 {...rest} />) as string;
    expect(html).toBe('');
  });
});

// ─── 静默：ReactNode 类型占位（避免 React 未使用 import 警告）────
void (null as unknown as ReactNode);
