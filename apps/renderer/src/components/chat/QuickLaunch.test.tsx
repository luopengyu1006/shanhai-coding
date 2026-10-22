import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { QuickLaunch } from './QuickLaunch.tsx';

describe('components/chat/QuickLaunch', () => {
  it('有工作根时：渲染「令」「径」两印，都可点且不展示目录文字', () => {
    const html = renderToStaticMarkup(<QuickLaunch workspaceRoot={'D:\\proj\\demo'} />);
    expect(html).toContain('data-ready="true"');
    expect(html).toContain('data-action="terminal"');
    expect(html).toContain('data-action="reveal"');
    expect(html).not.toContain('disabled');
    // 目录只在 title tooltip 中，不再作为正文渲染
    expect(html).not.toContain('zh-quick-path');
  });

  it('未绑定工作根时：两个入口禁用，tooltip 给出占位提示', () => {
    const html = renderToStaticMarkup(<QuickLaunch workspaceRoot={null} />);
    expect(html).toContain('data-ready="false"');
    expect(html).toContain('尚未绑定工作目录');
    expect(html.match(/disabled/g)?.length).toBe(2);
  });

  it('busy 时入口禁用（避免重复触发）', () => {
    const html = renderToStaticMarkup(<QuickLaunch workspaceRoot="D:\\proj" busy />);
    expect(html.match(/disabled/g)?.length).toBe(2);
  });

  it('error 就地展示为 status 提示', () => {
    const html = renderToStaticMarkup(
      <QuickLaunch workspaceRoot="D:\\proj" error="打开目录失败" />,
    );
    expect(html).toContain('zh-quick-error');
    expect(html).toContain('role="status"');
    expect(html).toContain('打开目录失败');
  });
});
