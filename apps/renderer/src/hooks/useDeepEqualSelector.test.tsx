import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createTaskStore, type TaskState } from '../store/task-store.ts';
import { useDeepEqualSelector } from './useDeepEqualSelector.ts';

describe('hooks/useDeepEqualSelector', () => {
  it('store=null + fallbackState → 走 selector(fallbackState)，并缓存派生值', () => {
    const fallback: TaskState = { ...createTaskStore().getState() };
    const Probe = () => {
      const tasks = useDeepEqualSelector<TaskState, TaskState['tasks']>(
        null,
        (s) => s.tasks,
        fallback,
      );
      return <div data-len={String(tasks.length)} />;
    };
    const html = renderToStaticMarkup(<Probe />);
    expect(html).toContain('data-len="0"');
  });

  it('store 提供 + selector 派生相同内容 → 返同引用（引用稳定）', () => {
    const store = createTaskStore();
    // store 一次 dispatch 后 selector 派生的内容就稳定
    store.dispatch({ type: 'list/set', tasks: [] });
    const lastSelectedRef: { current: TaskState['tasks'] | null } = { current: null };
    const Probe = () => {
      const tasks = useDeepEqualSelector<TaskState, TaskState['tasks']>(store, (s) => s.tasks, {
        ...store.getState(),
      });
      // 多次"重渲染"模拟：ref 缓存应该稳定返旧引用
      lastSelectedRef.current = tasks;
      return <div data-len={String(tasks.length)} />;
    };
    // 第一次 render
    const html1 = renderToStaticMarkup(<Probe />);
    const first = lastSelectedRef.current;
    expect(first).toBeDefined();
    expect(html1).toContain('data-len="0"');
    // 第二次 render（重新调 Probe）—— selector 输出"内容相同" → 应返同引用
    lastSelectedRef.current = null;
    renderToStaticMarkup(<Probe />);
    const second = lastSelectedRef.current;
    expect(second).toBe(first); // 引用稳定
  });

  it('useSyncExternalStore 行为：subscribe 仍触发（store dispatch 后 React 收到通知）', () => {
    // §P1-F 关键不变式：即使派生的内容深比较一致，subscribe 仍正常触发
    //   listener（因为 store 内部 Object.is 比较 state 必新对象）。
    //   派生层"渲染跳过"是 useSyncExternalStore getSnapshot 返同引用让 React 跳过 re-render。
    //   这单测仅 smoke test useSyncExternalStore 仍能拿到 store 状态。
    const store = createTaskStore();
    store.dispatch({ type: 'setWizard', visible: true });
    let observed: boolean | null = null;
    const Probe = () => {
      const wizard = useDeepEqualSelector<TaskState, boolean>(store, (s) => s.wizardVisible, {
        ...store.getState(),
      });
      observed = wizard;
      return null;
    };
    renderToStaticMarkup(<Probe />);
    expect(observed).toBe(true);
  });
});
