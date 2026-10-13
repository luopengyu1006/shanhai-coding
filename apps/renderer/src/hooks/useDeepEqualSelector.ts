/**
 * useDeepEqualSelector — 深比较版 useXxxStore（§P1-F）
 *
 *  默认 `useXxxStore(selector)` 用 Object.is 比较派生结果；当 selector 派生出
 *  新对象/新数组（vanilla observer 的 reducer 必新引用）时，React 必重渲染。
 *  本 hook 在 useSyncExternalStore + selector 之外加一层"派生值深比较"：
 *    1. subscribe 仍走 store.subscribe（dispatch 必触发 listener）
 *    2. getSnapshot 走 selector，但用 ref 缓存上次值；
 *       深比较一致则返上次引用，触发 React 跳过 re-render
 *    3. getServerSnapshot 走 initial state + selector（SSR 路径）
 *
 *  副作用：派生结果永远"引用稳定"（连续 dispatch 但内容不变时，组件不 re-render）
 *
 *  不适用：selector 派生出 Map / Set / Date / RegExp 的场景（deep-equal.ts 仅处理 plain JSON）
 */
import { useRef, useSyncExternalStore } from 'react';
import { deepEqual } from '../lib/deep-equal.ts';

type GetState<S> = () => S;
type Subscribe = (cb: () => void) => () => void;

export interface UseStoreHandle<S> {
  subscribe: Subscribe;
  getState: GetState<S>;
}

export function useDeepEqualSelector<S, T>(
  store: UseStoreHandle<S> | null,
  selector: (state: S) => T,
  fallbackState: S,
): T {
  // ref 缓存 selector 上次输出（深比较通过则返旧引用）
  const lastValueRef = useRef<{ selected: T } | null>(null);

  function getSnapshot(): T {
    const state = store ? store.getState() : fallbackState;
    const next = selector(state);
    const last = lastValueRef.current;
    if (last && deepEqual(last.selected, next)) {
      return last.selected;
    }
    lastValueRef.current = { selected: next };
    return next;
  }

  // serverSnapshot 走 fallbackState（与 useXxxStore 同型）
  const initialSelected = selector(fallbackState);
  lastValueRef.current = { selected: initialSelected };

  return useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    getSnapshot,
    () => initialSelected,
  );
}
