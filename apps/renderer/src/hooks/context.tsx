/**
 * AppContext — 阶段 A.5
 *
 * 唯一允许持有"全应用 props"的地方。当前阶段由 entry.tsx 注入 SEED_PROPS；
 * C 阶段 store 接入后，由真实 store 持有（IPC 数据 + 回调 + 业务 reducer）。
 *
 * 设计约束：
 *  - 不在 Context 内做派生计算；派生留给各 useXxx hook。
 *  - hook 抛错而非返回 fallback：缺 Provider / 缺 store = 显式失败，
 *    避免静默回退到空数据造成的 UI bug（参考 SPEC §0.1 硬规则 9）。
 *  - 类型为 AppProps（来自 main.tsx 的全量 props），保证 hook 与当前实现兼容。
 */
import { createContext, type ReactNode, useContext, useMemo } from 'react';
import type { AppProps } from '../main.tsx';

const AppContext = createContext<AppProps | null>(null);
AppContext.displayName = 'AppContext';

export interface AppProviderProps {
  /** 当前由 entry.tsx 注入的 seed props；C 阶段改为 store 读取 */
  seed: AppProps;
  children: ReactNode;
}

export function AppProvider({ seed, children }: AppProviderProps): ReactNode {
  // useMemo 防止父组件 rerender 引起 context value 引用变化
  const value = useMemo(() => seed, [seed]);
  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

/** 内部使用：所有 useXxx hook 都通过这个取全 props。
 *
 *  - 在 <AppProvider> 内：返回 seed / store props。
 *  - 在 Provider 外（仅用于 main.test.tsx 直接 <App {...}/> 的回退）：
 *    返回 null。调用方应自行决定如何处理。
 *  - 推荐用法是各 useXxx hook 在 useAppContext() 返回 null 时直接 throw，
 *    实现 loud-fail（SPEC §0.1 硬规则 9）。A.5.b 这一波为了不破坏既有
 *    main.test.tsx 的 29 个直接 <App {...SEED_PROPS}/> 用例，保留 nullable
 *    返回；A.5.c（单测）覆盖 null 抛错路径；C 阶段 store 接入后改为
 *    non-nullable。
 */
export function useAppContext(): AppProps | null {
  return useContext(AppContext);
}
