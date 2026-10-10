import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ChatMessage,
  CheckpointDiffPreview,
  CheckpointTimeline,
  computeHunks,
  Dashboard,
  DiffViewer,
  InputBox,
  PermissionDialog,
  SessionList,
  ToolCard,
  YoloBanner,
} from './layout.tsx';

describe('Renderer UI components', () => {
  it('ChatMessage renders role + text', () => {
    const html = renderToStaticMarkup(
      // biome-ignore lint/a11y/useValidAriaRole: role 是 ChatMessage 的自定义 prop，并非 DOM ARIA role
      <ChatMessage id="m1" role="user" text="hi" timestamp="2026-09-23T10:00:00.000Z" />,
    );
    expect(html).toContain('user');
    expect(html).toContain('hi');
  });

  it('ToolCard shows status + duration', () => {
    const html = renderToStaticMarkup(
      <ToolCard
        name="read_file"
        argsSummary="{}"
        status="succeeded"
        durationMs={42}
        isError={false}
      />,
    );
    expect(html).toContain('read_file');
    expect(html).toContain('42ms');
  });

  it('ToolCard with error sets data-error=true', () => {
    const html = renderToStaticMarkup(
      <ToolCard name="x" argsSummary="{}" status="failed" isError />,
    );
    expect(html).toContain('data-error="true"');
  });

  it('PermissionDialog hidden when not visible', () => {
    const html = renderToStaticMarkup(
      <PermissionDialog
        visible={false}
        tool="x"
        tier="write"
        argsSummary=""
        onDecide={() => undefined}
      />,
    );
    expect(html).toBe('');
  });

  it('PermissionDialog shows tier + commands when visible', () => {
    const html = renderToStaticMarkup(
      <PermissionDialog
        visible
        tool="run_command"
        tier="execute"
        argsSummary="ls"
        command="ls"
        onDecide={() => undefined}
      />,
    );
    expect(html).toContain('run_command');
    expect(html).toContain('A · 允许一次');
    expect(html).toContain('D · 拒绝');
  });

  it('DiffViewer renders old + new lines and computes hunks', () => {
    const html = renderToStaticMarkup(
      <DiffViewer original="a\nb\nc" modified="a\nB\nc" path="x.ts" />,
    );
    expect(html).toContain('x.ts');
    expect(html).toContain('diff-row-deleted');
    expect(html).toContain('diff-row-added');
  });

  it('computeHunks counts adds/deletes', () => {
    const h = computeHunks('a\nb\nc', 'a\nB\nc');
    expect(h.length).toBeGreaterThan(0);
    const total = h.reduce(
      (acc, h) => ({ adds: acc.adds + h.additions, dels: acc.dels + h.deletions }),
      { adds: 0, dels: 0 },
    );
    expect(total.adds).toBe(1);
    expect(total.dels).toBe(1);
  });

  it('InputBox renders textarea + send/interrupt buttons', () => {
    const html = renderToStaticMarkup(
      <InputBox
        placeholder="ask"
        onSend={() => undefined}
        onInterrupt={() => undefined}
        busy={false}
      />,
    );
    expect(html).toContain('placeholder="ask"');
    expect(html).toContain('发送');
    expect(html).toContain('中断');
  });

  it('SessionList highlights active session', () => {
    const html = renderToStaticMarkup(
      <SessionList
        sessions={[{ id: 'a', title: 'A', updatedAt: '2026-09-23T10:00:00.000Z' }]}
        activeSessionId="a"
        onSelect={() => undefined}
        onCreate={() => undefined}
      />,
    );
    expect(html).toContain('class="active"');
  });

  it('Dashboard shows usage ratio and cost breakdown', () => {
    const html = renderToStaticMarkup(
      <Dashboard
        contextUsageRatio={0.42}
        cachedRatio={0.6}
        promptCost={0.001}
        completionCost={0.002}
        cachedCost={0.0001}
        totalCost={0.0031}
      />,
    );
    expect(html).toContain('缓存命中率 60.0%');
    expect(html).toContain('Total: $0.0031');
  });

  it('YoloBanner hidden when inactive', () => {
    const html = renderToStaticMarkup(
      <YoloBanner visible={false} workspace={null} remainingMs={null} />,
    );
    expect(html).toBe('');
  });

  it('YoloBanner shows workspace + remaining when active', () => {
    const html = renderToStaticMarkup(
      <YoloBanner visible workspace="/home/u/ws" remainingMs={Date.UTC(2026, 8, 23, 12, 0, 0)} />,
    );
    expect(html).toContain('/home/u/ws');
  });

  // ── §19 M5-04 — 快照时间线 + diff 预览 ──

  it('CheckpointTimeline 空列表显示 empty 提示', () => {
    const html = renderToStaticMarkup(
      <CheckpointTimeline
        checkpoints={[]}
        activeCheckpointId={null}
        backend="shadow_git"
        onSelect={() => {}}
        onRestoreDryRun={() => {}}
        onRestoreConfirm={() => {}}
      />,
    );
    expect(html).toContain('checkpoint-timeline');
    expect(html).toContain('暂无 checkpoint');
    expect(html).toContain('shadow_git');
  });

  it('CheckpointTimeline disabled 后端显示无 shadow_git/file_backup 提示', () => {
    const html = renderToStaticMarkup(
      <CheckpointTimeline
        checkpoints={[]}
        activeCheckpointId={null}
        backend="disabled"
        onSelect={() => {}}
        onRestoreDryRun={() => {}}
        onRestoreConfirm={() => {}}
      />,
    );
    expect(html).toContain('disabled');
    expect(html).toContain('快照不可用');
  });

  it('CheckpointTimeline 按 createdAt DESC 排序 + 激活项显示「确认回滚」', () => {
    const html = renderToStaticMarkup(
      <CheckpointTimeline
        checkpoints={[
          {
            id: 'ckp_old',
            reason: 'manual',
            fileCount: 3,
            sizeBytes: 1024,
            createdAt: '2026-09-23T08:00:00.000Z',
            message: 'old one',
          },
          {
            id: 'ckp_new',
            reason: 'before_dangerous',
            fileCount: 12,
            sizeBytes: 1024 * 1024,
            createdAt: '2026-09-23T10:00:00.000Z',
            message: 'newer one',
          },
        ]}
        activeCheckpointId="ckp_new"
        backend="shadow_git"
        onSelect={() => {}}
        onRestoreDryRun={() => {}}
        onRestoreConfirm={() => {}}
      />,
    );
    // ckp_new 排在前面（DESC）：通过 message 排序验证（id 在 React 中会被转义）
    const idx_new = html.indexOf('newer one');
    const idx_old = html.indexOf('old one');
    expect(idx_new).toBeGreaterThan(-1);
    expect(idx_old).toBeGreaterThan(-1);
    expect(idx_new).toBeLessThan(idx_old);
    // 激活项含「确认回滚」
    expect(html).toContain('确认回滚');
    expect(html).toContain('MB'); // size format
  });

  it('CheckpointDiffPreview 显示 file 列表 + changeType badge + unifiedDiff', () => {
    const html = renderToStaticMarkup(
      <CheckpointDiffPreview
        fromCheckpointId="ckp_a000000"
        toCheckpointId="ckp_b000000"
        files={[
          {
            path: 'src/foo.ts',
            changeType: 'modified',
            additions: 5,
            deletions: 2,
            unifiedDiff: '@@ -1 +1 @@\n-old\n+new',
          },
          {
            path: 'src/bar.ts',
            changeType: 'added',
            additions: 12,
            deletions: 0,
          },
        ]}
        totalAdditions={17}
        totalDeletions={2}
      />,
    );
    expect(html).toContain('checkpoint-diff-preview');
    expect(html).toContain('修改');
    expect(html).toContain('新增');
    expect(html).toContain('src/foo.ts');
    expect(html).toContain('添加 5');
    expect(html).toContain('unified-diff');
    expect(html).toContain('添加 17');
  });

  it('CheckpointDiffPreview worktree 对端 + onAcceptRestore 触发二次确认', () => {
    const html = renderToStaticMarkup(
      <CheckpointDiffPreview
        fromCheckpointId="ckp_a000000"
        toCheckpointId="worktree"
        files={[]}
        totalAdditions={0}
        totalDeletions={0}
        onAcceptRestore={() => {}}
      />,
    );
    expect(html).toContain('worktree');
    expect(html).toContain('确认回滚到');
  });

  it('CheckpointTimeline 后端变更不应破 layout 结构', () => {
    // §0.1 硬规则 9：组件仅依赖 props，不直连 store
    const handlers = {
      onSelect: () => {},
      onRestoreDryRun: () => {},
      onRestoreConfirm: () => {},
    };
    const html = renderToStaticMarkup(
      <CheckpointTimeline
        checkpoints={[]}
        activeCheckpointId={null}
        backend="file_backup"
        {...handlers}
      />,
    );
    expect(html).toContain('file_backup');
    expect(html).toContain('暂无 checkpoint');
  });
});
