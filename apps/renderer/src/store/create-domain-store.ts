/**
 * §C+.2 — 领域 store 工厂
 *
 *  设计动机：
 *    - 阶段 C 把 session 域（messages / tools / busy）放进 SessionState；运行良好。
 *    - 但把所有 IPC 域（task / permission / history / skills / mcp / dashboard v2 / trace）
 *      都塞进 SessionState 会变成"god store"——任一域 dispatch 都会让所有 useXxx 钩子
 *      重渲染（即使 selector 只取一个字段，useSyncExternalStore 内部比较 store 引用变化）。
 *    - 正确范式：每域独立 store + reducer；每个 useXxx 钩子订阅对应 store。
 *    - 通用工厂 createDomainStore<TState, TAction> 抽掉样板代码。
 *
 *  与 createSessionStore 的差异：
 *    - createSessionStore：单一强类型 reducer（session 域固定 reducer）
 *    - createDomainStore<TState, TAction>：泛型 + 接受自定义 reducer；让 task / mcp 等
 *      域复用同一份 observer 机制（subscribe / dispatch / getState / 引用稳定）。
 */
export interface DomainStore<TState, TAction> {
  getState: () => TState;
  dispatch: (action: TAction) => void;
  subscribe: (listener: () => void) => () => void;
}

/**
 * §C+.2：构造泛型领域 store。
 *   - reducer 接受 (state, action) → nextState
 *   - reducer 返 nextState === state 时不通知 listener（引用稳定）
 *   - subscribe 注册 listener；unsub 返 unsub 函数
 *   - listener 内调 unsub 不影响其它 listener（dispatch 期间复制 listeners 集合）
 */
export function createDomainStore<TState, TAction>(
  reducer: (state: TState, action: TAction) => TState,
  initial: TState,
): DomainStore<TState, TAction> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    dispatch(action) {
      const next = reducer(state, action);
      if (next === state) return;
      state = next;
      // 复制 listeners 防止 listener 中调 unsubscribe 导致迭代中断
      for (const l of [...listeners]) l();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
