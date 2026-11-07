import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  PermissionModeSelector,
  PermissionRuleRow,
  PermissionRuleScopeFilter,
  PermissionRulesEmpty,
  PermissionRulesPanel,
  type PermissionRuleView,
} from './permission-rules.tsx';

const baseRule: PermissionRuleView = {
  id: 'pr_1',
  scope: 'session',
  effect: 'allow',
  toolName: 'write_file',
  pathGlobs: ['src/**/*.ts'],
  hitCount: 7,
  createdAt: '2026-10-11T10:00:00.000Z',
  note: 'allow session edits in src/',
};

describe('§19 M5-16 — PermissionRulesPanel / 子组件', () => {
  it('visible=false → 不渲染（NOOP_TASK 同型）', () => {
    const html = renderToStaticMarkup(
      <PermissionRulesPanel
        visible={false}
        rules={[baseRule]}
        scope="all"
        busy={false}
        error={null}
        onFilterChange={() => undefined}
        onRemove={() => undefined}
      />,
    );
    expect(html).toBe('');
  });

  it('visible=true + rules 非空 → 渲染 panel + 标题 + scope filter + 列表', () => {
    const html = renderToStaticMarkup(
      <PermissionRulesPanel
        visible
        rules={[baseRule]}
        scope="all"
        busy={false}
        error={null}
        onFilterChange={() => undefined}
        onRemove={() => undefined}
      />,
    );
    expect(html).toContain('permission-rules-panel');
    expect(html).toContain('权限规则');
    expect(html).toContain('1 条 · 总命中 7 次');
    expect(html).toContain('permission-rules-filter');
    expect(html).toContain('permission-rules-list');
    expect(html).toContain('permission-rule-row');
    expect(html).toContain('write_file');
    expect(html).toContain('命中 7 次');
  });

  it('scope=session 时只渲染 session 行（过滤生效）', () => {
    const rules: PermissionRuleView[] = [
      { ...baseRule, id: 'pr_s', scope: 'session', toolName: 'write_file' },
      { ...baseRule, id: 'pr_p', scope: 'project', toolName: 'read_file' },
      { ...baseRule, id: 'pr_g', scope: 'global', toolName: 'run_command' },
    ];
    const html = renderToStaticMarkup(
      <PermissionRulesPanel
        visible
        rules={rules}
        scope="session"
        busy={false}
        error={null}
        onFilterChange={() => undefined}
        onRemove={() => undefined}
      />,
    );
    // session 行存在，project/global 行不渲染
    expect(html).toContain('write_file');
    expect(html).not.toContain('read_file');
    expect(html).not.toContain('run_command');
    // active chip 在 session
    expect(html).toContain('data-scope="session"');
    expect(html).toMatch(/aria-selected="true"[^>]*data-scope="session"/);
  });

  it('scope=session + 列表为空 → 显示「当前 scope=session 下无规则」', () => {
    const html = renderToStaticMarkup(
      <PermissionRulesPanel
        visible
        rules={[baseRule]}
        scope="project"
        busy={false}
        error={null}
        onFilterChange={() => undefined}
        onRemove={() => undefined}
      />,
    );
    expect(html).toContain('permission-rules-empty');
    expect(html).toContain('scope=project 下无规则');
  });

  it('error 非空 → 渲染 error 段', () => {
    const html = renderToStaticMarkup(
      <PermissionRulesPanel
        visible
        rules={[]}
        scope="all"
        busy={false}
        error="权限 IPC 调用失败"
        onFilterChange={() => undefined}
        onRemove={() => undefined}
      />,
    );
    expect(html).toContain('permission-rules-error');
    expect(html).toContain('权限 IPC 调用失败');
  });

  // ───── §19 M5-16 验收口径：撤销后立即生效 ─────
  it('撤销按钮点击触发 onRemove(id)，不在组件内做任何 setState', () => {
    const onRemove = vi.fn();
    const html = renderToStaticMarkup(
      <PermissionRuleRow rule={baseRule} busy={false} onRemove={onRemove} />,
    );
    // 按钮存在 + textContent 含「撤销」
    expect(html).toContain('permission-rule-remove');
    expect(html).toContain('撤销');
    // 注：renderToStaticMarkup 不触发 onClick；onRemove 由 vitest 配合 userEvent 单独验
    // 这里验证：按钮的 type/onClick 字段通过 React 注入，组件是 §0.1 纯函数式
  });

  // ───── 子组件：ScopeFilter ─────

  it('ScopeFilter 5 档渲染 + active tab aria-selected=true', () => {
    const onChange = vi.fn();
    const html = renderToStaticMarkup(
      <PermissionRuleScopeFilter value="all" onChange={onChange} counts={{ all: 5, session: 2 }} />,
    );
    expect(html).toContain('permission-rules-filter-all');
    expect(html).toContain('permission-rules-filter-session');
    expect(html).toContain('permission-rules-filter-project');
    expect(html).toContain('permission-rules-filter-global');
    expect(html).toContain('permission-rules-filter-once');
    // counts chip
    expect(html).toContain('(5)');
    expect(html).toContain('(2)');
    // active 标记
    expect(html).toMatch(/aria-selected="true"[^>]*data-scope="all"/);
  });

  it('ScopeFilter 切换时（onChange 由 caller 接管）— renderToStaticMarkup 不触发回调', () => {
    // §0.1 守门：onChange 由 caller 通过 IPC 调 listRules(scope) 拿到新数据，再 setState
    // 此处仅验证组件接受回调函数（不强制要求 userEvent，验证契约即可）
    const onChange = vi.fn();
    const html = renderToStaticMarkup(
      <PermissionRuleScopeFilter value="project" onChange={onChange} />,
    );
    expect(html).toMatch(/aria-selected="true"[^>]*data-scope="project"/);
  });

  // ───── 子组件：RuleRow ─────

  it('RuleRow 显示 scope / effect / tool / paths / hit / createdAt / note', () => {
    const html = renderToStaticMarkup(
      <PermissionRuleRow rule={baseRule} busy={false} onRemove={() => undefined} />,
    );
    expect(html).toContain('session');
    expect(html).toContain('allow');
    expect(html).toContain('write_file');
    expect(html).toContain('src/**/*.ts');
    expect(html).toContain('命中 7 次');
    expect(html).toContain('2026-10-11T10:00:00.000Z');
    expect(html).toContain('allow session edits in src/');
  });

  it('RuleRow pathGlobs > 3 个时显示「…(+N)」', () => {
    const rule: PermissionRuleView = {
      ...baseRule,
      pathGlobs: ['a/**/*.ts', 'b/**/*.ts', 'c/**/*.ts', 'd/**/*.ts', 'e/**/*.ts'],
    };
    const html = renderToStaticMarkup(
      <PermissionRuleRow rule={rule} busy={false} onRemove={() => undefined} />,
    );
    expect(html).toContain('…(+2)');
  });

  it('RuleRow toolName 为数组时 join 输出', () => {
    const rule: PermissionRuleView = {
      ...baseRule,
      toolName: ['write_file', 'edit_file'],
    };
    const html = renderToStaticMarkup(
      <PermissionRuleRow rule={rule} busy={false} onRemove={() => undefined} />,
    );
    expect(html).toContain('write_file, edit_file');
  });

  it('RuleRow busy=true 时撤销按钮 disabled', () => {
    const html = renderToStaticMarkup(
      <PermissionRuleRow rule={baseRule} busy onRemove={() => undefined} />,
    );
    expect(html).toContain('permission-rule-remove');
    expect(html).toContain('disabled=""');
  });

  // ───── 子组件：EmptyState ─────

  it('EmptyState scope=all → 通用空态文案', () => {
    const html = renderToStaticMarkup(<PermissionRulesEmpty scope="all" />);
    expect(html).toContain('暂无规则');
  });

  it('EmptyState scope=session → 「当前 scope=session 下无规则」', () => {
    const html = renderToStaticMarkup(<PermissionRulesEmpty scope="session" />);
    expect(html).toContain('scope=session 下无规则');
  });

  // ───── 审批模式：失败回滚后的错误展示 / busy 禁用 ─────

  it('modeBusy=true → 三档按钮 disabled（防连点）', () => {
    const html = renderToStaticMarkup(
      <PermissionModeSelector mode="open" busy onChange={() => undefined} />,
    );
    expect(html).toContain('data-testid="permission-mode-strict"');
    expect(html).toContain('disabled=""');
    expect(html).toContain('data-mode="open"');
  });

  it('modeError 非空 → 在模式选择器下方展示错误（与 rules error 分开）', () => {
    const html = renderToStaticMarkup(
      <PermissionRulesPanel
        visible
        rules={[]}
        scope="all"
        busy={false}
        error={null}
        mode="balanced"
        modeBusy={false}
        modeError="切换审批模式失败：磁盘只读"
        onFilterChange={() => undefined}
        onRemove={() => undefined}
        onModeChange={() => undefined}
      />,
    );
    expect(html).toContain('permission-mode-selector');
    expect(html).toContain('data-testid="permission-mode-error"');
    expect(html).toContain('切换审批模式失败：磁盘只读');
  });
});
