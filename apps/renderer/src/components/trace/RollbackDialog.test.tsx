import type { CheckpointPlanView } from '@shanhai/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RollbackDialog } from './RollbackDialog.tsx';

function plan(overrides: Partial<CheckpointPlanView> = {}): CheckpointPlanView {
  return {
    checkpointId: 'cp-1',
    sessionId: 's-1' as never,
    files: [
      { path: 'src/App.tsx', action: 'restore' },
      { path: 'src/new.ts', action: 'delete' },
    ],
    conflicts: [],
    discardedMessages: 2,
    promptText: '把登录页改成暗色主题',
    canRollback: true,
    blockedReason: null,
    degraded: false,
    ...overrides,
  };
}

const baseProps = {
  visible: true,
  plan: null,
  loading: false,
  error: null,
  busy: false,
  onCancel: () => undefined,
  onConfirm: () => undefined,
};

describe('RollbackDialog', () => {
  it('visible=false 不渲染', () => {
    expect(renderToStaticMarkup(<RollbackDialog {...baseProps} visible={false} />)).toBe('');
  });

  it('预检中 → 展示分析提示，确认按钮禁用', () => {
    const html = renderToStaticMarkup(<RollbackDialog {...baseProps} loading />);
    expect(html).toContain('正在分析受影响的文件');
    expect(html).toContain('disabled');
  });

  it('展示将撤销的输入 / 文件清单 / 丢弃消息数 / 安全快照说明', () => {
    const html = renderToStaticMarkup(<RollbackDialog {...baseProps} plan={plan()} />);
    expect(html).toContain('把登录页改成暗色主题');
    expect(html).toContain('src/App.tsx');
    expect(html).toContain('src/new.ts');
    expect(html).toContain('回退前会自动创建安全快照');
    expect(html).not.toContain('rollback-ack');
  });

  it('有冲突 → 必须勾选确认后才可强制回退', () => {
    const html = renderToStaticMarkup(
      <RollbackDialog
        {...baseProps}
        plan={plan({
          conflicts: ['src/App.tsx'],
          files: [{ path: 'src/App.tsx', action: 'conflict' }],
        })}
      />,
    );
    expect(html).toContain('rollback-ack');
    expect(html).toContain('仍要回退（含冲突）');
    expect(html).toContain('disabled');
  });

  it('canRollback=false → 展示阻断原因且不能确认', () => {
    const html = renderToStaticMarkup(
      <RollbackDialog
        {...baseProps}
        plan={plan({
          canRollback: false,
          blockedReason: '当前工作区还有会话在运行，请先停止后再回退',
        })}
      />,
    );
    expect(html).toContain('当前工作区还有会话在运行');
    expect(html).toContain('disabled');
  });

  it('degraded → 明确提示快照不完整（可能包含其他会话改动）', () => {
    const html = renderToStaticMarkup(
      <RollbackDialog {...baseProps} plan={plan({ degraded: true })} />,
    );
    expect(html).toContain('部分历史回退点缺少完整快照');
  });

  it('没有文件改动 → 说明仅回退对话', () => {
    const html = renderToStaticMarkup(<RollbackDialog {...baseProps} plan={plan({ files: [] })} />);
    expect(html).toContain('本轮没有检测到文件改动，仅回退对话');
  });

  it('长输入文本 → 行动按钮位于独立滚动区之外（按钮始终可见）', () => {
    const html = renderToStaticMarkup(
      <RollbackDialog {...baseProps} plan={plan({ promptText: '长'.repeat(2000) })} />,
    );
    const bodyStart = html.indexOf('class="rollback-body"');
    const bodyEnd = html.indexOf('</div>', html.indexOf('rollback-safety-hint'));
    expect(bodyStart).toBeGreaterThan(-1);
    // 按钮渲染在滚动区闭合之后 → 内容再长也不会把按钮顶出卡片
    expect(html.indexOf('data-testid="rollback-confirm"')).toBeGreaterThan(bodyEnd);
    expect(html.indexOf('data-testid="rollback-cancel"')).toBeGreaterThan(bodyEnd);
  });
});
