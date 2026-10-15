/**
 * useDashboardPanelProps — §C+.7 / §P1 升级（ADR-0082）
 *
 *  dashboard v2 域（scope / byRole / byModel / cacheHitSeries / budgetStatus /
 *    busy / error）走 dashboard v2 store 投影；actions 仍走 AppProps。
 *  legacy dashboard（contextUsageRatio / cachedRatio / promptCost / completionCost /
 *    cachedCost / totalCost）由 SessionStore 通过 AppPropsBootstrap 直接 merge 进
 *    AppProps.dashboard（不在本 hook 处理 —— main.tsx 直接 props.dashboard 透传）。
 *
 *  §P1 / ADR-0082：
 *    - nullable context + nullable store；store=null 退化到 props-only 投影。
 *    - panel 装配仅消费 `{ dashboardV2, onRefreshDashboardV2, onChangeDashboardV2Scope }`。
 *
 *  v1.83+：本 hook 是右栏 dashboard v2 的"启动装载"装配层 —— AppPropsBootstrap 在 mount
 *    时通过 shanhai.usage.* 4 条 IPC channel 把数据喂进 DashboardV2Store；本 hook 只是
 *    把它"包装"成 <DashboardV2 /> 能消费的 props。
 */
import { useSyncExternalStore } from 'react';
import type { AppProps } from '../../main.tsx';
import { useDashboardV2StoreHandle } from '../../store/use-dashboard-v2-store.tsx';
import { useAppContext } from '../context.tsx';
import { selectDashboard } from '../selectors.ts';

export interface DashboardPanelProps {
  /** 是否挂 <DashboardV2 />：caller 传了 onRefreshDashboardV2 才挂 */
  visible: boolean;
  /** scope / byRole / byModel / cacheHitSeries / budgetStatus / busy / error（store 无数据时 undefined） */
  dashboardV2: NonNullable<AppProps['dashboardV2']> | undefined;
  /** 手动刷新：调 AppPropsBootstrap 暴露的 IPC 重发函数 */
  onRefreshDashboardV2: () => void;
  /** 时窗切换 */
  onChangeDashboardV2Scope: (scope: 'today' | 'month' | 'all') => void;
}

const NOOP = (): void => undefined;

export function useDashboardPanelProps(props: AppProps): DashboardPanelProps {
  const ctx = useAppContext();
  const store = useDashboardV2StoreHandle();
  const state = useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );
  // selectDashboard 走通用 store → props 投影管道；这里直接读 data.v2 即可
  const { data } = selectDashboard(ctx ?? props, state);
  return {
    visible: typeof props.onRefreshDashboardV2 === 'function',
    // selectDashboard.data.v2 类型是 readonly {...} | undefined（AppProps.dashboardV2 是 optional）；
    // 这里标准化为 undefined（与 AppProps['dashboardV2'] 同型）。buildDashboardV2Node 会 !d 兜底。
    dashboardV2: data.v2 as NonNullable<AppProps['dashboardV2']> | undefined,
    onRefreshDashboardV2: props.onRefreshDashboardV2 ?? NOOP,
    onChangeDashboardV2Scope: props.onChangeDashboardV2Scope ?? NOOP,
  };
}
