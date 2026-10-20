import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProjectMenu, ProjectSwitcher, type WorkspaceProjectItem } from './project-switcher.tsx';

const projects: WorkspaceProjectItem[] = [
  {
    root: 'd:/work/alpha',
    name: 'alpha',
    lastOpenedAt: '2026-10-20T10:00:00.000Z',
    active: true,
    missing: false,
  },
  {
    root: 'd:/work/beta',
    name: 'beta',
    lastOpenedAt: '2026-10-19T10:00:00.000Z',
    active: false,
    missing: true,
  },
];

const noop = (): void => undefined;

describe('ProjectSwitcher', () => {
  it('顶栏显示当前项目名', () => {
    const props = {
      activeRoot: 'd:/work/alpha',
      projects,
      busy: false,
      error: null,
      gate: 'open' as const,
      onPick: noop,
      onOpen: noop,
      onRemove: noop,
    };
    const html = renderToStaticMarkup(<ProjectSwitcher {...props} />);
    expect(html).toContain('zh-project-trigger');
    expect(html).toContain('alpha');
    expect(html).not.toContain('zh-project-menu');
  });

  it('未绑定项目时显示占位', () => {
    const html = renderToStaticMarkup(
      <ProjectSwitcher
        activeRoot={null}
        projects={[]}
        busy={false}
        error={null}
        gate="open"
        onPick={noop}
        onOpen={noop}
        onRemove={noop}
      />,
    );
    expect(html).toContain('未绑定项目');
  });
});

describe('ProjectMenu', () => {
  it('列出项目 / 路径，当前项高亮，缺失项禁用', () => {
    const html = renderToStaticMarkup(
      <ProjectMenu
        activeRoot="d:/work/alpha"
        projects={projects}
        busy={false}
        error={null}
        onPick={noop}
        onOpen={noop}
        onRemove={noop}
      />,
    );
    expect(html).toContain('alpha');
    expect(html).toContain('d:/work/alpha');
    expect(html).toContain('beta');
    expect(html).toContain('data-active="true"');
    // 缺失目录：data-missing + disabled
    expect(html).toContain('data-missing="true"');
    expect(html).toMatch(/data-missing="true"[^>]*disabled/);
    expect(html).toContain('选择目录…');
  });

  it('空列表提示先绑定目录；busy 时按钮文案变化', () => {
    const empty = renderToStaticMarkup(
      <ProjectMenu
        projects={[]}
        busy={false}
        error={null}
        onPick={noop}
        onOpen={noop}
        onRemove={noop}
      />,
    );
    expect(empty).toContain('尚未绑定项目');

    const busy = renderToStaticMarkup(
      <ProjectMenu
        projects={projects}
        busy
        error={null}
        onPick={noop}
        onOpen={noop}
        onRemove={noop}
      />,
    );
    expect(busy).toContain('绑定中…');
  });

  it('错误信息可见（目录不存在 / 磁盘根）', () => {
    const html = renderToStaticMarkup(
      <ProjectMenu
        projects={[]}
        busy={false}
        error="workspace root is not a directory: D:/tmp/a.txt"
        onPick={noop}
        onOpen={noop}
        onRemove={noop}
      />,
    );
    expect(html).toContain('zh-project-error');
    expect(html).toContain('not a directory');
  });

  it('会话态：标题为「项目 · 当前会话」，提示说明立即生效', () => {
    const html = renderToStaticMarkup(
      <ProjectMenu
        projects={projects}
        busy={false}
        error={null}
        context="session"
        onPick={noop}
        onOpen={noop}
        onRemove={noop}
      />,
    );
    expect(html).toContain('项目 · 当前会话');
    expect(html).toContain('切换后立即作用于当前会话');
  });

  it('draft 态：标题为「项目 · 新会话」，提示说明只影响新会话', () => {
    const html = renderToStaticMarkup(
      <ProjectMenu
        projects={projects}
        busy={false}
        error={null}
        onPick={noop}
        onOpen={noop}
        onRemove={noop}
      />,
    );
    expect(html).toContain('项目 · 新会话');
    expect(html).toContain('绑定后新会话默认在此目录下开发');
  });
});
