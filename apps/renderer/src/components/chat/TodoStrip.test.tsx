// P2-9：TodoStrip 组件测试（不依赖 IPC / DOM 环境）
import type { TodoListItem } from '@shanhai/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TodoStrip } from './TodoStrip.tsx';

function item(
  id: string,
  status: TodoListItem['status'],
  priority: TodoListItem['priority'] = 'medium',
  content = id,
): TodoListItem {
  return { id, content, status, priority };
}

describe('TodoStrip', () => {
  it('空清单不渲染', () => {
    expect(renderToStaticMarkup(<TodoStrip items={[]} />)).toBe('');
  });

  it('折叠时展示进行中 + 后续待办，已完成只计数', () => {
    const html = renderToStaticMarkup(
      <TodoStrip
        items={[
          item('p1', 'pending'),
          item('a1', 'in_progress', 'high', '当前任务'),
          item('d1', 'completed'),
        ]}
      />,
    );
    expect(html).toContain('当前任务');
    // 折叠态 = 当前正在做 + 接下来 2 项；已完成项只在统计里
    expect(html).toContain('p1');
    expect(html).not.toContain('d1');
    expect(html).toContain('进行中 1 / 待办 1 / 已完成 1');
    expect(html).toContain('展开全部');
    expect(html).toContain('data-expanded="false"');
  });

  it('折叠态最多展示 3 项（当前 + 后续 2 项）', () => {
    const html = renderToStaticMarkup(
      <TodoStrip
        items={[
          item('a1', 'in_progress'),
          item('p1', 'pending'),
          item('p2', 'pending'),
          item('p3', 'pending'),
        ]}
      />,
    );
    expect(html).toContain('a1');
    expect(html).toContain('p1');
    expect(html).toContain('p2');
    expect(html).not.toContain('p3');
  });

  it('全部都是进行中时不渲染展开按钮', () => {
    const html = renderToStaticMarkup(<TodoStrip items={[item('a1', 'in_progress')]} />);
    expect(html).not.toContain('展开全部');
  });

  it('没有待办任务时展示空态行，但仍给出统计', () => {
    const html = renderToStaticMarkup(<TodoStrip items={[item('d1', 'completed')]} />);
    expect(html).toContain('暂无待办任务');
    expect(html).toContain('已完成 1');
    // 全已完成 → 有可展开的历史项
    expect(html).toContain('展开全部');
  });

  it('统计行包含已取消数量', () => {
    const html = renderToStaticMarkup(
      <TodoStrip items={[item('p1', 'pending'), item('c1', 'cancelled')]} />,
    );
    expect(html).toContain('待办 1');
    expect(html).toContain('已取消 1');
  });
});
