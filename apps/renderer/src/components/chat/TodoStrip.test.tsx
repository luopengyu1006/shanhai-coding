// P2-9：TodoStrip 纯展示组件测试（不依赖 IPC / DOM 环境）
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

  it('进行中优先展示，并给出统计', () => {
    const html = renderToStaticMarkup(
      <TodoStrip
        items={[
          item('p1', 'pending'),
          item('a1', 'in_progress', 'high', '当前任务'),
          item('d1', 'completed'),
        ]}
      />,
    );
    expect(html).toContain('进行中 1 / 待办 1 / 已完成 1');
    expect(html.indexOf('当前任务')).toBeLessThan(html.indexOf('p1'));
  });

  it('超出 maxVisible 折叠为「另有 N 条」并给出展开按钮', () => {
    const items = Array.from({ length: 5 }, (_, i) => item(`t${i}`, 'pending'));
    const html = renderToStaticMarkup(<TodoStrip items={items} maxVisible={3} />);
    expect(html).toContain('另有 2 条');
    expect(html).toContain('展开全部');
  });

  it('未超出 maxVisible 时不渲染展开按钮', () => {
    const html = renderToStaticMarkup(
      <TodoStrip items={[item('t0', 'pending'), item('t1', 'pending')]} maxVisible={3} />,
    );
    expect(html).not.toContain('展开全部');
  });

  it('没有进行中任务时展示空态行', () => {
    const html = renderToStaticMarkup(<TodoStrip items={[item('d1', 'completed')]} />);
    expect(html).toContain('没有进行中的任务');
    expect(html).toContain('已完成 1');
  });
});
