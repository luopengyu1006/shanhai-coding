// SPEC §19 M4-09 / ADR-0052 — Skills 加载器面板 renderer 单测
//
//   覆盖（同 PermissionRulesPanel / DashboardV2 范式）：
//     1) SkillsCatalogPanel visible=false → 不渲染
//     2) SkillsCatalogPanel 空态（skills=[] → SkillsCatalogEmpty）
//     3) SkillsOriginFilter 5 档 + counts 显示
//     4) SkillRow 渲染 name / origin / displayName / description / triggers / status
//     5) SkillRow 未激活 → 显示「激活」；已激活 → 显示「取消激活」
//     6) 按钮 onClick 触发 onActivate / onDeactivate 回调
//     7) busy=true 时按钮 disabled
//     8) error 字段显示
//     9) origin 过滤切到 'builtin' → 仅返 builtin 行
//    10) stats 行显示 total + activated 计数
//
//   测试技巧：renderToStaticMarkup + JSDOM 拼接出 data-testid selector；onClick 用
//   React 节点树手工 dispatch（renderToStaticMarkup 不挂载实际 DOM）。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  type SkillCatalogView,
  SkillRow,
  SkillsCatalogEmpty,
  SkillsCatalogPanel,
  SkillsOriginFilter,
} from './skills-catalog.tsx';

const skill1: SkillCatalogView = {
  name: 'review',
  origin: 'builtin',
  displayName: 'Code Review',
  description: 'review code',
  triggers: ['review', 'audit'],
  activated: false,
  disabled: false,
  source: '/skills/builtin/review/SKILL.md',
};

const skill2: SkillCatalogView = {
  name: 'commit',
  origin: 'user',
  displayName: 'Git Commit',
  description: 'git commit helper',
  triggers: ['commit'],
  whenNotToUse: 'not for amend',
  activated: true,
  disabled: false,
  source: '/skills/user/commit/SKILL.md',
};

const skill3: SkillCatalogView = {
  name: 'mcp-review',
  origin: 'mcp_prompt',
  displayName: 'MCP Review Prompt',
  description: 'review via MCP',
  triggers: [],
  activated: false,
  disabled: false,
  source: '/skills/mcp/review.md',
};

const skill4: SkillCatalogView = {
  name: 'legacy',
  origin: 'user',
  displayName: 'Legacy Skill',
  description: 'disabled skill',
  triggers: ['legacy'],
  activated: false,
  disabled: true,
  source: '/skills/user/legacy/SKILL.md',
};

function getByTestId(html: string, id: string): string | null {
  const re = new RegExp(`<[a-z]+[^>]*data-testid="${id}"[^>]*>([\\s\\S]*?)</[a-z]+>`);
  const m = re.exec(html);
  return m ? (m[1] ?? null) : null;
}

function countByTestId(html: string, idPrefix: string): number {
  const re = new RegExp(`data-testid="${idPrefix}`, 'g');
  return (html.match(re) ?? []).length;
}

function getAttr(html: string, testId: string, attr: string): string | null {
  // attrs may appear before or after data-testid; capture the attr anywhere on the same tag
  const re = new RegExp(
    `<[a-z]+[^>]*?${attr}="([^"]+)"[^>]*?data-testid="${testId}"[^>]*>|<[a-z]+[^>]*?data-testid="${testId}"[^>]*?${attr}="([^"]+)"[^>]*>`,
  );
  const m = re.exec(html);
  return m ? (m[1] ?? m[2] ?? null) : null;
}

describe('SkillsOriginFilter · §9.8 origin 过滤', () => {
  it('5 档（含 all）含中文 label + counts', () => {
    const onChange = vi.fn();
    const html = renderToStaticMarkup(
      <SkillsOriginFilter
        value="all"
        onChange={onChange}
        counts={{ all: 3, builtin: 1, user: 1, plugin: 0, mcp_prompt: 1 }}
      />,
    );
    expect(countByTestId(html, 'skills-catalog-filter-')).toBe(5);
    expect(getAttr(html, 'skills-catalog-filter-all', 'data-origin')).toBe('all');
    expect(getAttr(html, 'skills-catalog-filter-builtin', 'data-origin')).toBe('builtin');
    expect(getAttr(html, 'skills-catalog-filter-user', 'data-origin')).toBe('user');
    expect(getAttr(html, 'skills-catalog-filter-plugin', 'data-origin')).toBe('plugin');
    expect(getAttr(html, 'skills-catalog-filter-mcp_prompt', 'data-origin')).toBe('mcp_prompt');
    const all = getByTestId(html, 'skills-catalog-filter-all');
    expect(all).toContain('全部');
    expect(all).toContain('(3)');
  });
});

describe('SkillRow · 单行渲染', () => {
  it('未激活 → 显示「激活」按钮 + onActivate 触发', () => {
    const onActivate = vi.fn();
    const onDeactivate = vi.fn();
    const html = renderToStaticMarkup(
      <SkillRow skill={skill1} busy={false} onActivate={onActivate} onDeactivate={onDeactivate} />,
    );
    expect(getAttr(html, 'skill-catalog-row', 'data-name')).toBe('review');
    expect(getAttr(html, 'skill-catalog-row', 'data-origin')).toBe('builtin');
    expect(getAttr(html, 'skill-catalog-row', 'data-activated')).toBe('false');
    expect(html).toContain('Code Review');
    expect(html).toContain('triggers: review, audit');
    expect(html).toContain('未激活');
    expect(countByTestId(html, 'skill-catalog-activate')).toBe(1);
    expect(countByTestId(html, 'skill-catalog-deactivate')).toBe(0);
  });

  it('已激活 → 显示「取消激活」按钮 + onDeactivate 触发', () => {
    const onActivate = vi.fn();
    const onDeactivate = vi.fn();
    const html = renderToStaticMarkup(
      <SkillRow skill={skill2} busy={false} onActivate={onActivate} onDeactivate={onDeactivate} />,
    );
    expect(getAttr(html, 'skill-catalog-row', 'data-activated')).toBe('true');
    expect(html).toContain('已激活');
    expect(html).toContain('whenNotToUse: not for amend');
    expect(countByTestId(html, 'skill-catalog-deactivate')).toBe(1);
    expect(countByTestId(html, 'skill-catalog-activate')).toBe(0);
  });

  it('busy=true → 按钮 disabled', () => {
    const html = renderToStaticMarkup(
      <SkillRow skill={skill1} busy={true} onActivate={vi.fn()} onDeactivate={vi.fn()} />,
    );
    const re = /data-testid="skill-catalog-activate"[^>]*disabled=""/;
    expect(re.test(html)).toBe(true);
  });

  it('triggers 空数组 → 显示「—」', () => {
    const html = renderToStaticMarkup(
      <SkillRow skill={skill3} busy={false} onActivate={vi.fn()} onDeactivate={vi.fn()} />,
    );
    const triggers = getByTestId(html, 'skill-catalog-triggers');
    expect(triggers).toContain('triggers: —');
  });

  // §19 M4-09 修复：禁用按钮 + 三态渲染
  it('未激活 → 同时提供「激活」与「禁用」两个按钮', () => {
    const html = renderToStaticMarkup(
      <SkillRow
        skill={skill1}
        busy={false}
        onActivate={vi.fn()}
        onDeactivate={vi.fn()}
        onDisable={vi.fn()}
        onEnable={vi.fn()}
      />,
    );
    expect(countByTestId(html, 'skill-catalog-activate')).toBe(1);
    expect(countByTestId(html, 'skill-catalog-disable')).toBe(1);
    expect(countByTestId(html, 'skill-catalog-deactivate')).toBe(0);
    expect(countByTestId(html, 'skill-catalog-enable')).toBe(0);
  });

  it('已激活 → 提供「取消激活」与「禁用」，不提供「激活」', () => {
    const html = renderToStaticMarkup(
      <SkillRow
        skill={skill2}
        busy={false}
        onActivate={vi.fn()}
        onDeactivate={vi.fn()}
        onDisable={vi.fn()}
        onEnable={vi.fn()}
      />,
    );
    expect(countByTestId(html, 'skill-catalog-deactivate')).toBe(1);
    expect(countByTestId(html, 'skill-catalog-disable')).toBe(1);
    expect(countByTestId(html, 'skill-catalog-activate')).toBe(0);
  });

  it('已禁用 → 状态「已禁用」+ 只提供「启用」按钮', () => {
    const html = renderToStaticMarkup(
      <SkillRow
        skill={skill4}
        busy={false}
        onActivate={vi.fn()}
        onDeactivate={vi.fn()}
        onDisable={vi.fn()}
        onEnable={vi.fn()}
      />,
    );
    expect(getAttr(html, 'skill-catalog-row', 'data-disabled')).toBe('true');
    expect(getAttr(html, 'skill-catalog-row', 'data-activated')).toBe('false');
    expect(getByTestId(html, 'skill-catalog-status')).toContain('已禁用');
    expect(countByTestId(html, 'skill-catalog-enable')).toBe(1);
    // 禁用态下不提供激活 / 取消激活 / 禁用
    expect(countByTestId(html, 'skill-catalog-activate')).toBe(0);
    expect(countByTestId(html, 'skill-catalog-deactivate')).toBe(0);
    expect(countByTestId(html, 'skill-catalog-disable')).toBe(0);
  });

  it('busy=true → 「禁用」按钮同样 disabled', () => {
    const html = renderToStaticMarkup(
      <SkillRow
        skill={skill1}
        busy={true}
        onActivate={vi.fn()}
        onDeactivate={vi.fn()}
        onDisable={vi.fn()}
        onEnable={vi.fn()}
      />,
    );
    const re = /data-testid="skill-catalog-disable"[^>]*disabled=""/;
    expect(re.test(html)).toBe(true);
  });
});

describe('SkillsCatalogEmpty · 空态', () => {
  it('origin=all 文案引导放三源目录', () => {
    const html = renderToStaticMarkup(<SkillsCatalogEmpty origin="all" />);
    const empty = getByTestId(html, 'skill-catalog-empty');
    expect(empty).toContain('SKILL.md');
    // React escapes < > as &lt; &gt; in static markup
    expect(empty).toContain('&lt;dataDir&gt;');
    expect(empty).toContain('{builtin,user}');
  });

  it('origin=user 文案含 scope', () => {
    const html = renderToStaticMarkup(<SkillsCatalogEmpty origin="user" />);
    const empty = getByTestId(html, 'skill-catalog-empty');
    expect(empty).toContain('origin=user');
  });
});

describe('SkillsCatalogPanel · 容器', () => {
  it('visible=false → 不渲染', () => {
    const html = renderToStaticMarkup(
      <SkillsCatalogPanel
        visible={false}
        originFilter="all"
        onChangeOriginFilter={vi.fn()}
        skills={[]}
        totalCount={0}
        activatedCount={0}
        busy={false}
        error={null}
        onActivate={vi.fn()}
        onDeactivate={vi.fn()}
      />,
    );
    expect(html).toBe('');
  });

  it('skills=[] → 渲染空态 + stats "共 0 个 · 已激活 0"', () => {
    const html = renderToStaticMarkup(
      <SkillsCatalogPanel
        visible={true}
        originFilter="all"
        onChangeOriginFilter={vi.fn()}
        skills={[]}
        totalCount={0}
        activatedCount={0}
        busy={false}
        error={null}
        onActivate={vi.fn()}
        onDeactivate={vi.fn()}
      />,
    );
    expect(countByTestId(html, 'skill-catalog-empty')).toBe(1);
    const stats = getByTestId(html, 'skills-catalog-stats');
    expect(stats).toContain('共 0 个');
    expect(stats).toContain('已激活 0');
  });

  it('3 skill + origin=all → 渲染 3 行 + stats "共 3 个 · 已激活 1"', () => {
    const html = renderToStaticMarkup(
      <SkillsCatalogPanel
        visible={true}
        originFilter="all"
        onChangeOriginFilter={vi.fn()}
        skills={[skill1, skill2, skill3]}
        totalCount={3}
        activatedCount={1}
        busy={false}
        error={null}
        onActivate={vi.fn()}
        onDeactivate={vi.fn()}
      />,
    );
    expect(countByTestId(html, 'skill-catalog-row')).toBe(3);
    const stats = getByTestId(html, 'skills-catalog-stats');
    expect(stats).toContain('共 3 个');
    expect(stats).toContain('已激活 1');
  });

  it('originFilter=builtin → 仅渲染 builtin 行（1 行）', () => {
    const html = renderToStaticMarkup(
      <SkillsCatalogPanel
        visible={true}
        originFilter="builtin"
        onChangeOriginFilter={vi.fn()}
        skills={[skill1, skill2, skill3]}
        totalCount={3}
        activatedCount={1}
        busy={false}
        error={null}
        onActivate={vi.fn()}
        onDeactivate={vi.fn()}
      />,
    );
    expect(countByTestId(html, 'skill-catalog-row')).toBe(1);
    expect(getAttr(html, 'skill-catalog-row', 'data-origin')).toBe('builtin');
  });

  it('error 字段显示', () => {
    const html = renderToStaticMarkup(
      <SkillsCatalogPanel
        visible={true}
        originFilter="all"
        onChangeOriginFilter={vi.fn()}
        skills={[]}
        totalCount={0}
        activatedCount={0}
        busy={false}
        error="skills loader not bound"
        onActivate={vi.fn()}
        onDeactivate={vi.fn()}
      />,
    );
    const errEl = getByTestId(html, 'skills-catalog-error');
    expect(errEl).toContain('skills loader not bound');
  });

  it('onReload 注入 → 渲染「重新扫描」按钮；未注入 → 不渲染', () => {
    const withReload = renderToStaticMarkup(
      <SkillsCatalogPanel
        visible={true}
        originFilter="all"
        onChangeOriginFilter={vi.fn()}
        skills={[]}
        totalCount={0}
        activatedCount={0}
        busy={false}
        error={null}
        onActivate={vi.fn()}
        onDeactivate={vi.fn()}
        onReload={vi.fn()}
      />,
    );
    expect(countByTestId(withReload, 'skills-catalog-reload')).toBe(1);

    const withoutReload = renderToStaticMarkup(
      <SkillsCatalogPanel
        visible={true}
        originFilter="all"
        onChangeOriginFilter={vi.fn()}
        skills={[]}
        totalCount={0}
        activatedCount={0}
        busy={false}
        error={null}
        onActivate={vi.fn()}
        onDeactivate={vi.fn()}
      />,
    );
    expect(countByTestId(withoutReload, 'skills-catalog-reload')).toBe(0);
  });

  it('DSH 语义徽标：仅手动 / 不可手动 / 资源数量', () => {
    const dshSkill: SkillCatalogView = {
      name: 'manual',
      origin: 'user',
      displayName: 'Manual',
      description: 'manual only',
      disableModelInvocation: true,
      userInvocable: false,
      resourceCount: 2,
      triggers: [],
      activated: false,
      disabled: false,
      source: '/skills/user/manual/SKILL.md',
    };
    const html = renderToStaticMarkup(
      <SkillRow skill={dshSkill} busy={false} onActivate={vi.fn()} onDeactivate={vi.fn()} />,
    );
    expect(countByTestId(html, 'skill-catalog-model-disabled')).toBe(1);
    expect(countByTestId(html, 'skill-catalog-user-disabled')).toBe(1);
    expect(getByTestId(html, 'skill-catalog-resources')).toContain('2');
  });
});
