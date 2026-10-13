/**
 * §C+.2 — task reducer + 投影单测
 *
 *   - taskReducer 全部 action：list/set / upsert / remove / setSelected / setWizard /
 *     setBusy / setError / history/set / history/append / reset
 *   - applyStoreToProps task 域：覆盖 / fallback / 不可变
 *   - selectTasks 双参形态
 */
import { describe, expect, it } from 'vitest';
import type { ScheduledTaskView, TaskRunView } from '../app/task-panel.tsx';
import type { AppProps } from '../main.tsx';
import { initialSessionState } from './session-store.ts';
import { applyStoreToProps, projectTools } from './store-to-props.ts';
import { initialTaskState, type TaskState, taskReducer } from './task-store.ts';

function makeTask(overrides: Partial<ScheduledTaskView> = {}): ScheduledTaskView {
  return {
    id: 'task-1',
    name: 'nightly',
    kind: 'cron',
    cron: '0 2 * * *',
    timezone: 'Asia/Shanghai',
    enabled: true,
    lastRunAt: null,
    nextRunAt: null,
    createdAt: '2026-10-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeRun(overrides: Partial<TaskRunView> = {}): TaskRunView {
  return {
    id: 'run-1',
    taskId: 'task-1',
    runId: 'r-1',
    sessionId: null,
    startedAt: '2026-10-13T00:00:00.000Z',
    finishedAt: null,
    status: 'running',
    error: null,
    usage: {
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      llmCalls: 0,
      toolCalls: 0,
      durationMs: 0,
    },
    ...overrides,
  };
}

describe('taskReducer — control actions', () => {
  it('reset 还原到 initial state', () => {
    const s: TaskState = { ...initialTaskState, busy: true, selectedTaskId: 'task-1' };
    const next = taskReducer(s, { type: 'reset' });
    expect(next.busy).toBe(false);
    expect(next.selectedTaskId).toBeNull();
    expect(next.lastAction).toBe('reset');
  });
});

describe('taskReducer — list/set / upsert / remove', () => {
  it('list/set 替换 tasks', () => {
    const s = taskReducer(initialTaskState, { type: 'list/set', tasks: [makeTask()] });
    expect(s.tasks.length).toBe(1);
    expect(s.lastAction).toBe('list/set');
  });

  it('upsert 新增（id 不存在）', () => {
    const s = taskReducer(initialTaskState, { type: 'upsert', task: makeTask({ id: 't1' }) });
    expect(s.tasks.length).toBe(1);
    expect(s.tasks[0]?.id).toBe('t1');
  });

  it('upsert 更新（id 已存在）', () => {
    let s = taskReducer(initialTaskState, {
      type: 'list/set',
      tasks: [makeTask({ id: 't1', enabled: true })],
    });
    s = taskReducer(s, { type: 'upsert', task: makeTask({ id: 't1', enabled: false }) });
    expect(s.tasks.length).toBe(1);
    expect(s.tasks[0]?.enabled).toBe(false);
  });

  it('remove 删 task，且 selectedTaskId 若为被删则清', () => {
    let s = taskReducer(initialTaskState, { type: 'list/set', tasks: [makeTask({ id: 't1' })] });
    s = taskReducer(s, { type: 'setSelected', taskId: 't1' });
    s = taskReducer(s, { type: 'remove', taskId: 't1' });
    expect(s.tasks.length).toBe(0);
    expect(s.selectedTaskId).toBeNull();
  });

  it('remove 删非选中 task → selectedTaskId 不动', () => {
    let s = taskReducer(initialTaskState, {
      type: 'list/set',
      tasks: [makeTask({ id: 't1' }), makeTask({ id: 't2' })],
    });
    s = taskReducer(s, { type: 'setSelected', taskId: 't1' });
    s = taskReducer(s, { type: 'remove', taskId: 't2' });
    expect(s.selectedTaskId).toBe('t1');
  });
});

describe('taskReducer — setSelected / setWizard / setBusy / setError', () => {
  it('setSelected', () => {
    const s = taskReducer(initialTaskState, { type: 'setSelected', taskId: 't1' });
    expect(s.selectedTaskId).toBe('t1');
  });

  it('setSelected null', () => {
    const s = taskReducer(
      { ...initialTaskState, selectedTaskId: 't1' },
      { type: 'setSelected', taskId: null },
    );
    expect(s.selectedTaskId).toBeNull();
  });

  it('setWizard', () => {
    const s = taskReducer(initialTaskState, { type: 'setWizard', visible: true });
    expect(s.wizardVisible).toBe(true);
  });

  it('setBusy', () => {
    const s = taskReducer(initialTaskState, { type: 'setBusy', busy: true });
    expect(s.busy).toBe(true);
  });

  it('setError', () => {
    const s = taskReducer(initialTaskState, { type: 'setError', error: 'oops' });
    expect(s.error).toBe('oops');
  });
});

describe('taskReducer — history', () => {
  it('history/set 替换', () => {
    const s = taskReducer(initialTaskState, { type: 'history/set', runs: [makeRun()] });
    expect(s.taskHistory.length).toBe(1);
  });

  it('history/append 追加到头部（最新在前）', () => {
    let s = taskReducer(initialTaskState, { type: 'history/set', runs: [makeRun({ id: 'r1' })] });
    s = taskReducer(s, { type: 'history/append', run: makeRun({ id: 'r2' }) });
    expect(s.taskHistory[0]?.id).toBe('r2');
    expect(s.taskHistory[1]?.id).toBe('r1');
  });
});

describe('applyStoreToProps — task 域', () => {
  function makeBaseProps(): AppProps {
    return {
      sessions: [],
      activeSessionId: null,
      busy: false,
      yolo: { visible: false, workspaceRoot: null, expiresAt: null, understoodRisks: [] },
      dashboard: {
        contextUsageRatio: 0,
        cachedRatio: 0,
        promptCost: 0,
        completionCost: 0,
        cachedCost: 0,
        totalCost: 0,
      },
      messages: [],
      tools: [],
      pendingPermission: null,
      tasks: [makeTask({ id: 'seed-1', name: 'seed' })],
      selectedTaskId: null,
      taskHistory: [],
      taskBusy: false,
      taskError: null,
      taskWizardVisible: false,
      onSend: () => undefined,
      onInterrupt: () => undefined,
      onDecidePermission: () => undefined,
      onSelectSession: () => undefined,
      onCreateSession: () => undefined,
    };
  }

  it('taskStore=null → task 域保持 base（fallback）', () => {
    const base = makeBaseProps();
    const merged = applyStoreToProps(base, null, null);
    expect(merged.tasks?.[0]?.id).toBe('seed-1');
    expect(merged.taskBusy).toBe(false);
    expect(merged.taskWizardVisible).toBe(false);
  });

  it('taskStore 提供 tasks → 覆盖 base.tasks', () => {
    const base = makeBaseProps();
    const ts: TaskState = {
      ...initialTaskState,
      tasks: [makeTask({ id: 'live-1', name: 'live' })],
    };
    const merged = applyStoreToProps(base, null, ts);
    expect(merged.tasks?.length).toBe(1);
    expect(merged.tasks?.[0]?.id).toBe('live-1');
  });

  it('taskStore.tasks 为空 → 保留 base.tasks（fallback）', () => {
    const base = makeBaseProps();
    const ts: TaskState = { ...initialTaskState, busy: true };
    const merged = applyStoreToProps(base, null, ts);
    // tasks.length === 0 → 用 base.tasks
    expect(merged.tasks?.[0]?.id).toBe('seed-1');
    // busy=true → 用 store
    expect(merged.taskBusy).toBe(true);
  });

  it('taskStore 同时覆盖 taskBusy / taskError / taskWizardVisible', () => {
    const base = makeBaseProps();
    const ts: TaskState = {
      ...initialTaskState,
      busy: true,
      error: 'fail',
      wizardVisible: true,
    };
    const merged = applyStoreToProps(base, null, ts);
    expect(merged.taskBusy).toBe(true);
    expect(merged.taskError).toBe('fail');
    expect(merged.taskWizardVisible).toBe(true);
  });

  it('taskStore 提供 taskHistory → 覆盖 base', () => {
    const base = makeBaseProps();
    const ts: TaskState = { ...initialTaskState, taskHistory: [makeRun()] };
    const merged = applyStoreToProps(base, null, ts);
    expect(merged.taskHistory?.[0]?.id).toBe('run-1');
  });

  it('taskStore + sessionStore 同时传 → 两个域都覆盖', () => {
    const base = makeBaseProps();
    const session = { ...initialSessionState, busy: true } as Parameters<
      typeof applyStoreToProps
    >[1];
    const task: TaskState = { ...initialTaskState, tasks: [makeTask({ id: 'live' })] };
    const merged = applyStoreToProps(base, session, task);
    expect(merged.busy).toBe(true);
    expect(merged.tasks?.[0]?.id).toBe('live');
  });

  it('不可变：原 props 不被修改', () => {
    const base = makeBaseProps();
    const snapshot = JSON.stringify(base);
    const ts: TaskState = { ...initialTaskState, tasks: [makeTask({ id: 'live' })], busy: true };
    applyStoreToProps(base, null, ts);
    expect(JSON.stringify(base)).toBe(snapshot);
  });
});

describe('projectTools (sanity)', () => {
  it('保留字段', () => {
    const out = projectTools([
      { name: 'x', argsSummary: '{}', status: 'succeeded', isError: false, durationMs: 1 },
    ]);
    expect(out[0]?.durationMs).toBe(1);
  });
});
