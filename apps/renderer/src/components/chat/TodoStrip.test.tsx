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

  it('折叠时只展示进行中，其余只计数', () => {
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
    // 待办 / 已完成项折叠时不渲染，只留统计
    expect(html).not.toContain('p1');
    expect(html).not.toContain('d1');
    expect(html).toContain('进行中 1 / 待办 1 / 已完成 1');
    expect(html).toContain('展开全部');
    expect(html).toContain('data-expanded="false"');
  });

  it('全部都是进行中时不渲染展开按钮', () => {
    const html = renderToStaticMarkup(<TodoStrip items={[item('a1', 'in_progress')]} />);
    expect(html).not.toContain('展开全部');
  });

  it('没有进行中任务时展示空态行，但仍给出统计', () => {
    const html = renderToStaticMarkup(<TodoStrip items={[item('d1', 'completed')]} />);
    expect(html).toContain('没有进行中的任务');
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
