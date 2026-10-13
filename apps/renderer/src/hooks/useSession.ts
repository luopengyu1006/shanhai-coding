/**
 * useSession — 阶段 A.5 / C+ 升级
 * 暴露：会话列表、当前 active session、busy、消息流、工具卡、发送 / 中断回调。
 *
 * 阶段 C+：data 域（sessions / activeSessionId / busy / messages / tools / dashboard）
 *   走 store 投影（store 提供的字段覆盖 AppProps）。actions 仍走 AppProps（caller 注入）。
 * 实现：context + store + selector 薄壳；详见 ./selectors.ts
 */

import { useSyncExternalStore } from 'react';
import { useSessionStoreHandle } from '../store/use-session-store.tsx';
import { useAppContext } from './context.tsx';
import { requireAppContext } from './require-context.ts';
import { selectSession, type UseSessionResult } from './selectors.ts';

export type { UseSessionResult };

export function useSession(): UseSessionResult {
  const ctx = requireAppContext(useAppContext(), 'useSession');
  // §C+：订阅 store 状态。
  //   - store=null（未挂 Provider，如 main.test.tsx 直接 <App {...SEED_PROPS}/>）：
  //     返 null state；selectSession 走 fallback 不覆盖 AppProps。
  //   - store 非 null：返当前 state；selectSession 用 store 投影覆盖 AppProps。
  const store = useSessionStoreHandle();
  // useSyncExternalStore 触发 React 订阅 store 变化；
  // store=null 时 subscribe 返 noop，getSnapshot 永远返 null
  const state = useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );
  return selectSession(ctx, state);
}
