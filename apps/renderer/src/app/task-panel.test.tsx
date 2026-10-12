import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  CronPreview,
  type ScheduledTaskView,
  TaskCreateWizard,
  TaskHistoryPanel,
  TaskList,
  TaskPanel,
  type TaskRunView,
  validateCronExpression,
} from './task-panel.tsx';

const VIEW_TASKS: ScheduledTaskView[] = [
  {
    id: 't1',
    name: 'cron-nightly',
    kind: 'cron',
    cron: '0 2 * * *',
    timezone: 'UTC',
    enabled: true,
    lastRunAt: null,
    nextRunAt: '2026-10-12T02:00:00.000Z',
    createdAt: '2026-10-01T00:00:00.000Z',
  },
  {
    id: 't2',
    name: 'queue-lint',
    kind: 'queue',
    cron: null,
    timezone: 'UTC',
    enabled: false,
    lastRunAt: null,
    nextRunAt: null,
    createdAt: '2026-10-02T00:00:00.000Z',
  },
];

const VIEW_RUNS: TaskRunView[] = [
  {
    id: 'r1',
    taskId: 't1',
    runId: 'run_1',
    sessionId: 's1',
    startedAt: '2026-10-01T02:00:00.000Z',
    finishedAt: '2026-10-01T02:00:30.000Z',
    status: 'completed',
    error: null,
    usage: {
      promptTokens: 100,
      completionTokens: 200,
      cachedTokens: 0,
      totalTokens: 300,
      costUsd: 0.0012,
      llmCalls: 2,
      toolCalls: 1,
      durationMs: 30000,
    },
  },
];

describe('validateCronExpression — §10.6 / §0.10 守门', () => {
  it('合法 cron（间隔 ≥ 10 分钟）→ valid=true + intervalOk=true + nextRunAtIso', () => {
    const v = validateCronExpression('0 2 * * *');
    expect(v.valid).toBe(true);
    expect(v.intervalOk).toBe(true);
    expect(v.nextRunAtIso).not.toBeNull();
    expect(v.userMessage).toBeNull();
  });

  it('合法 cron（间隔 30 分钟）→ intervalOk=true', () => {
    const v = validateCronExpression('*/30 * * * *');
    expect(v.valid).toBe(true);
    expect(v.intervalOk).toBe(true);
  });

  it('合法 cron（间隔 10 分钟）→ intervalOk=true', () => {
    const v = validateCronExpression('*/10 * * * *');
    expect(v.valid).toBe(true);
    expect(v.intervalOk).toBe(true);
  });

  it('每分钟 cron（* * * * *）→ intervalOk=false + §0.10 文案', () => {
    const v = validateCronExpression('* * * * *');
    expect(v.valid).toBe(true);
    expect(v.intervalOk).toBe(false);
    expect(v.userMessage).toContain('§0.10');
  });

  it('5 分钟 cron（*/5 * * * *）→ intervalOk=false', () => {
    const v = validateCronExpression('*/5 * * * *');
    expect(v.valid).toBe(true);
    expect(v.intervalOk).toBe(false);
  });

  it('字段数不对（4 个）→ valid=false', () => {
    const v = validateCronExpression('0 2 * *');
    expect(v.valid).toBe(false);
    expect(v.userMessage).toContain('字段非法');
  });

  it('字段值越界（分钟 99）→ valid=false', () => {
    const v = validateCronExpression('99 * * * *');
    expect(v.valid).toBe(false);
  });

  it('空字符串 → valid=false + 文案', () => {
    const v = validateCronExpression('');
    expect(v.valid).toBe(false);
    expect(v.userMessage).toContain('不能为空');
  });

  it('具体值 cron（"30 14 1 1 *"）→ valid=true + intervalOk=true', () => {
    const v = validateCronExpression('30 14 1 1 *');
    expect(v.valid).toBe(true);
    expect(v.intervalOk).toBe(true);
  });
});

describe('CronPreview 组件', () => {
  it('合法 cron → 显示「下次触发」 + data-interval-ok=true', () => {
    const html = renderToStaticMarkup(<CronPreview expr="0 2 * * *" />);
    expect(html).toContain('data-interval-ok="true"');
    expect(html).toContain('下次触发');
  });

  it('非法 cron → 错误文案 + cron-invalid', () => {
    const html = renderToStaticMarkup(<CronPreview expr="bad cron" />);
    expect(html).toContain('cron-invalid');
    expect(html).toContain('字段非法');
  });

  it('间隔太密 → 警告文案 + data-interval-ok=false', () => {
    const html = renderToStaticMarkup(<CronPreview expr="* * * * *" />);
    expect(html).toContain('data-interval-ok="false"');
    expect(html).toContain('§0.10');
  });
});

describe('TaskList 组件', () => {
  it('空列表 → 显示「暂无任务」', () => {
    const html = renderToStaticMarkup(
      <TaskList tasks={[]} selectedTaskId={null} onSelect={() => undefined} busy={false} />,
    );
    expect(html).toContain('task-list-empty');
    expect(html).toContain('暂无任务');
  });

  it('列表 → 每行含 task-name + cron + 操作按钮', () => {
    const html = renderToStaticMarkup(
      <TaskList
        tasks={VIEW_TASKS}
        selectedTaskId="t1"
        onSelect={() => undefined}
        busy={false}
        onPause={() => undefined}
        onResume={() => undefined}
        onCancel={() => undefined}
        onTrigger={() => undefined}
      />,
    );
    expect(html).toContain('cron-nightly');
    expect(html).toContain('queue-lint');
    expect(html).toContain('data-kind="cron"');
    expect(html).toContain('data-kind="queue"');
    expect(html).toContain('暂停'); // cron-nightly 启用 → 显示暂停
    expect(html).toContain('恢复'); // queue-lint 暂停 → 显示恢复
    expect(html).toContain('立即触发');
    expect(html).toContain('删除');
  });

  it('selected=true → data-status + className 含 selected', () => {
    const html = renderToStaticMarkup(
      <TaskList tasks={VIEW_TASKS} selectedTaskId="t1" onSelect={() => undefined} busy={false} />,
    );
    expect(html).toContain('selected');
  });
});

describe('TaskCreateWizard 组件', () => {
  it('渲染所有表单字段 + 创建/取消按钮', () => {
    const html = renderToStaticMarkup(
      <TaskCreateWizard onSubmit={() => undefined} onCancel={() => undefined} busy={false} />,
    );
    expect(html).toContain('wizard-name');
    expect(html).toContain('wizard-kind');
    expect(html).toContain('wizard-cron');
    expect(html).toContain('wizard-timezone');
    expect(html).toContain('wizard-workspace');
    expect(html).toContain('wizard-profile');
    expect(html).toContain('wizard-prompt');
    expect(html).toContain('wizard-yolo');
    expect(html).toContain('wizard-submit');
    expect(html).toContain('wizard-cancel');
    // 默认 queue 选中
    expect(html).toContain('value="queue"');
  });

  it('busy=true → submit/cancel 按钮 disabled', () => {
    const html = renderToStaticMarkup(
      <TaskCreateWizard onSubmit={() => undefined} onCancel={() => undefined} busy />,
    );
    expect(html).toContain('disabled=""');
  });
});

describe('TaskHistoryPanel 组件', () => {
  it('空 runs → 显示 emptyHint', () => {
    const html = renderToStaticMarkup(<TaskHistoryPanel runs={[]} />);
    expect(html).toContain('task-history-empty');
  });

  it('有 runs → 表格 + 数据行', () => {
    const html = renderToStaticMarkup(<TaskHistoryPanel runs={VIEW_RUNS} />);
    expect(html).toContain('task-history');
    expect(html).toContain('2026-10-01T02:00:00.000Z');
    expect(html).toContain('completed');
    expect(html).toContain('300'); // totalTokens
    expect(html).toContain('$0.0012');
  });
});

describe('TaskPanel 容器', () => {
  it('visible=false → 不渲染', () => {
    const html = renderToStaticMarkup(
      <TaskPanel
        visible={false}
        tasks={[]}
        selectedTaskId={null}
        history={[]}
        busy={false}
        error={null}
        wizardVisible={false}
        onSelectTask={() => undefined}
        onOpenWizard={() => undefined}
        onCloseWizard={() => undefined}
        onCreate={() => undefined}
        onPause={() => undefined}
        onResume={() => undefined}
        onCancel={() => undefined}
        onTrigger={() => undefined}
      />,
    );
    expect(html).toBe('');
  });

  it('visible=true → 渲染列表 + 历史 + 头部新建按钮', () => {
    const html = renderToStaticMarkup(
      <TaskPanel
        visible
        tasks={VIEW_TASKS}
        selectedTaskId="t1"
        history={VIEW_RUNS}
        busy={false}
        error={null}
        wizardVisible={false}
        onSelectTask={() => undefined}
        onOpenWizard={() => undefined}
        onCloseWizard={() => undefined}
        onCreate={() => undefined}
        onPause={() => undefined}
        onResume={() => undefined}
        onCancel={() => undefined}
        onTrigger={() => undefined}
      />,
    );
    expect(html).toContain('task-panel');
    expect(html).toContain('cron-nightly');
    expect(html).toContain('task-open-wizard');
    expect(html).toContain('task-history');
  });

  it('error 非空 → 显示 error 文案', () => {
    const html = renderToStaticMarkup(
      <TaskPanel
        visible
        tasks={[]}
        selectedTaskId={null}
        history={[]}
        busy={false}
        error="task.create: 非法 cron 表达式"
        wizardVisible={false}
        onSelectTask={() => undefined}
        onOpenWizard={() => undefined}
        onCloseWizard={() => undefined}
        onCreate={() => undefined}
        onPause={() => undefined}
        onResume={() => undefined}
        onCancel={() => undefined}
        onTrigger={() => undefined}
      />,
    );
    expect(html).toContain('task-error');
    expect(html).toContain('非法 cron');
  });

  it('wizardVisible=true → 显示 TaskCreateWizard', () => {
    const html = renderToStaticMarkup(
      <TaskPanel
        visible
        tasks={[]}
        selectedTaskId={null}
        history={[]}
        busy={false}
        error={null}
        wizardVisible
        onSelectTask={() => undefined}
        onOpenWizard={() => undefined}
        onCloseWizard={() => undefined}
        onCreate={vi.fn()}
        onPause={() => undefined}
        onResume={() => undefined}
        onCancel={() => undefined}
        onTrigger={() => undefined}
      />,
    );
    expect(html).toContain('task-create-wizard');
    expect(html).toContain('wizard-submit');
  });
});
