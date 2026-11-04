import type { TurnCheckpointView } from '@shanhai/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CheckpointPanel } from './CheckpointPanel.tsx';

function checkpoint(overrides: Partial<TurnCheckpointView> = {}): TurnCheckpointView {
  return {
    id: 'cp-1',
    sessionId: 's-1' as never,
    runId: null,
    createdAt: '2026-10-20T10:00:00.000Z' as never,
    capturedAt: null,
    preview: '把登录页改成暗色主题',
    status: 'ready',
    kind: 'turn',
    fileCount: 3,
    hasFileSnapshot: true,
    hasPromptRollback: true,
    ...overrides,
  };
}

const baseProps = {
  checkpoints: [] as readonly TurnCheckpointView[],
  busy: false,
  loading: false,
  error: null,
  onRefresh: () => undefined,
  onRollback: () => undefined,
};

describe('CheckpointPanel', () => {
  it('空列表 → 展示空态提示', () => {
    const html = renderToStaticMarkup(<CheckpointPanel {...baseProps} />);
    expect(html).toContain('暂无回退点');
    expect(html).not.toContain('checkpoint-list');
  });

  it('展示回退点摘要与能力；已回退 / 已覆盖不展示', () => {
    const html = renderToStaticMarkup(
      <CheckpointPanel
        {...baseProps}
        checkpoints={[
          checkpoint({ id: 'a' }),
          checkpoint({ id: 'b', status: 'rolled_back' }),
          checkpoint({ id: 'c', status: 'superseded' }),
        ]}
      />,
    );
    expect(html).toContain('把登录页改成暗色主题');
    expect(html).toContain('3 个文件 + 对话');
    expect(html).toContain('checkpoint-rollback');
    expect(html).not.toContain('checkpoint-item-b');
    expect(html).not.toContain('checkpoint-item-c');
  });

  it('会话运行中 → 回退按钮禁用并提示', () => {
    const html = renderToStaticMarkup(
      <CheckpointPanel {...baseProps} busy checkpoints={[checkpoint()]} />,
    );
    expect(html).toContain('disabled');
    expect(html).toContain('会话运行中，结束后才能回退');
  });

  it('pending 禁用；快照失败但可回退对话时仍可点击', () => {
    const pendingHtml = renderToStaticMarkup(
      <CheckpointPanel {...baseProps} checkpoints={[checkpoint({ status: 'pending' })]} />,
    );
    expect(pendingHtml).toContain('准备中');
    expect(pendingHtml).toContain('disabled');

    const failedHtml = renderToStaticMarkup(
      <CheckpointPanel
        {...baseProps}
        checkpoints={[checkpoint({ status: 'failed', hasFileSnapshot: false, fileCount: 0 })]}
      />,
    );
    expect(failedHtml).toContain('快照失败');
    expect(failedHtml).toContain('仅对话回退');
    expect(failedHtml).not.toContain('disabled');
  });
});
