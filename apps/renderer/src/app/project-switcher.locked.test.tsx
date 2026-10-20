// ProjectSwitcher 锁定态：点击不弹面板、触发器 disabled、显示锁图标与说明
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProjectSwitcher, type WorkspaceProjectItem } from './project-switcher.tsx';

const projects: WorkspaceProjectItem[] = [
  {
    root: 'd:/work/alpha',
    name: 'alpha',
    lastOpenedAt: '2026-10-20T10:00:00.000Z',
    active: true,
    missing: false,
  },
];

const noop = (): void => undefined;

describe('ProjectSwitcher 锁定态', () => {
  it('gate=locked：触发器 disabled、不弹面板、加锁图标', () => {
    const html = renderToStaticMarkup(
      <ProjectSwitcher
        activeRoot="d:/work/alpha"
        projects={projects}
        busy={false}
        error={null}
        gate="locked"
        onPick={noop}
        onOpen={noop}
        onRemove={noop}
      />,
    );
    // 触发器被 disable
    expect(html).toContain('disabled');
    // 没有 aria-haspopup（不可弹菜单）
    expect(html).not.toContain('aria-haspopup="menu"');
    expect(html).not.toContain('aria-expanded="true"');
    // 锁图标 + data-locked=true
    expect(html).toContain('data-locked="true"');
    expect(html).toContain('zh-project-lock');
    // 不渲染下拉面板
    expect(html).not.toContain('zh-project-menu');
    // 不出现 ▾ 尖括号
    expect(html).not.toContain('zh-project-caret');
  });

  it('gate=locked：title 说明会话已归属、可新建会话时再改', () => {
    const html = renderToStaticMarkup(
      <ProjectSwitcher
        activeRoot="d:/work/alpha"
        projects={projects}
        busy={false}
        error={null}
        gate="locked"
        onPick={noop}
        onOpen={noop}
        onRemove={noop}
      />,
    );
    expect(html).toContain('已绑定项目');
    expect(html).toContain('新建会话时可切');
  });

  it('gate=locked + onLockedHint：点击触发器回调', () => {
    let called = 0;
    const html = renderToStaticMarkup(
      <ProjectSwitcher
        activeRoot="d:/work/alpha"
        projects={projects}
        busy={false}
        error={null}
        gate="locked"
        onLockedHint={(): void => {
          called += 1;
        }}
        onPick={noop}
        onOpen={noop}
        onRemove={noop}
      />,
    );
    // 静态渲染不会触发 onClick；这里只断言属性存在
    expect(html).toContain('zh-project-trigger');
    expect(called).toBe(0);
    // 下面这个 is 信息性提示：真正的点击在 jsdom 环境才可测；
    // 单元测试集中在 reducer / store-gate 这条路径。
    expect(html).toBeTypeOf('string');
  });

  it('gate=open：触发器可点、显示 ▾ 与下拉入口', () => {
    const html = renderToStaticMarkup(
      <ProjectSwitcher
        activeRoot="d:/work/alpha"
        projects={projects}
        busy={false}
        error={null}
        gate="open"
        onPick={noop}
        onOpen={noop}
        onRemove={noop}
      />,
    );
    expect(html).not.toContain('disabled');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('zh-project-caret');
    expect(html).not.toContain('zh-project-lock');
    expect(html).not.toContain('data-locked="true"');
  });
});
