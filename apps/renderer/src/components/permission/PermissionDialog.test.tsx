import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PermissionDialog } from './PermissionDialog.tsx';

const baseProps = {
  visible: true,
  tool: 'run_command',
  tier: 'execute' as const,
  argsSummary: '{"command":"node C:/other/build.js"}',
  command: 'node C:/other/build.js',
  onDecide: () => undefined,
};

describe('PermissionDialog — 敏感判定展示', () => {
  it('展示 findings：critical 用「重」印，elevated 用「警」印', () => {
    const html = renderToStaticMarkup(
      <PermissionDialog
        {...baseProps}
        findings={[
          { kind: 'external_script', severity: 'critical', detail: '命令执行绑定目录外的脚本' },
          { kind: 'inline_interpreter', severity: 'elevated', detail: '内联执行代码' },
        ]}
      />,
    );
    expect(html).toContain('permission-findings');
    expect(html).toContain('外部脚本');
    expect(html).toContain('重');
    expect(html).toContain('警');
  });

  it('requiresReview=true：只保留「允许一次 / 拒绝」，并提示不记规则', () => {
    const html = renderToStaticMarkup(<PermissionDialog {...baseProps} requiresReview />);
    expect(html).toContain('data-decision="allow"');
    expect(html).toContain('data-decision="deny"');
    expect(html).not.toContain('data-decision="allow_session"');
    expect(html).not.toContain('data-decision="allow_project"');
    expect(html).not.toContain('data-decision="allow_global"');
    expect(html).toContain('permission-review-note');
    expect(html).toContain('不会写入允许规则');
  });

  it('普通请求保留全部 5 个决策', () => {
    const html = renderToStaticMarkup(<PermissionDialog {...baseProps} />);
    expect(html).toContain('data-decision="allow_session"');
    expect(html).toContain('data-decision="allow_project"');
    expect(html).toContain('data-decision="allow_global"');
    expect(html).not.toContain('permission-review-note');
  });

  it('visible=false 不渲染', () => {
    expect(renderToStaticMarkup(<PermissionDialog {...baseProps} visible={false} />)).toBe('');
  });
});
