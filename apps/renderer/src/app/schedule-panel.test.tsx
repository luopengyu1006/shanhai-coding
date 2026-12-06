/**
 * §10.6 v2 定时任务面板单测
 *
 *  覆盖三类行为：
 *    1. 纯展示：状态徽标 / 规则描述 / 空态 / 错误提示
 *    2. 交互：选择 / 立即执行 / 暂停 / 恢复 / 删除 的回调透传
 *    3. 表单校验 + 草稿 → IPC 规则形状（每日/每周/cron 必带时区）
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  needsTimeZone,
  ruleDraftToRule,
  ScheduleCreateForm,
  ScheduleList,
  SchedulePanel,
  ScheduleRunHistory,
  type ScheduleTaskView,
  validateCreateDraft,
} from './schedule-panel.tsx';

function task(over: Partial<ScheduleTaskView> = {}): ScheduleTaskView {
  return {
    id: 't1',
    title: '每日日报',
    status: 'active',
    ruleText: '每天 09:00:00（Asia/Shanghai）',
    scheduledAt: '2026-03-11T01:00:00.000Z',
    lastRunAt: null,
    workspaceRoot: '/tmp/ws',
    prompt: '汇总昨天的提交',
    ...over,
  };
}

describe('SchedulePanel 展示', () => {
  it('visible=false 渲染空', () => {
    const html = renderToStaticMarkup(
      <SchedulePanel
        visible={false}
        tasks={[]}
        selectedId={null}
        history={[]}
        busy={false}
        error={null}
        formVisible={false}
        onSelect={vi.fn()}
        onOpenForm={vi.fn()}
        onCloseForm={vi.fn()}
        onCreate={vi.fn()}
        onTrigger={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onDelete={vi.fn()}
      />,
    );
    expect(html).toBe('');
  });

  it('空列表显示提示', () => {
    const html = renderToStaticMarkup(
      <ScheduleList
        tasks={[]}
        selectedId={null}
        busy={false}
        onSelect={vi.fn()}
        onTrigger={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onDelete={vi.fn()}
      />,
    );
    expect(html).toContain('schedule-empty');
    expect(html).toContain('还没有定时任务');
  });

  it('渲染任务标题 / 规则描述 / 下次触发 / 状态', () => {
    const html = renderToStaticMarkup(
      <ScheduleList
        tasks={[task()]}
        selectedId="t1"
        busy={false}
        onSelect={vi.fn()}
        onTrigger={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onDelete={vi.fn()}
      />,
    );
    expect(html).toContain('每日日报');
    expect(html).toContain('每天 09:00:00（Asia/Shanghai）');
    expect(html).toContain('下次触发');
    expect(html).toContain('生效中');
    expect(html).toContain('data-selected="true"');
  });

  it('inactive 任务显示「最后触发」且不渲染暂停/恢复', () => {
    const html = renderToStaticMarkup(
      <ScheduleList
        tasks={[task({ status: 'inactive' })]}
        selectedId={null}
        busy={false}
        onSelect={vi.fn()}
        onTrigger={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onDelete={vi.fn()}
      />,
    );
    expect(html).toContain('最后触发');
    expect(html).toContain('已结束');
    expect(html).not.toContain('schedule-pause-t1');
    expect(html).not.toContain('schedule-resume-t1');
  });

  it('paused 任务渲染恢复按钮', () => {
    const html = renderToStaticMarkup(
      <ScheduleList
        tasks={[task({ status: 'paused' })]}
        selectedId={null}
        busy={false}
        onSelect={vi.fn()}
        onTrigger={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onDelete={vi.fn()}
      />,
    );
    expect(html).toContain('schedule-resume-t1');
    expect(html).toContain('已暂停');
  });

  it('error 透传到面板', () => {
    const html = renderToStaticMarkup(
      <SchedulePanel
        visible
        tasks={[]}
        selectedId={null}
        history={[]}
        busy={false}
        error="schedule_invalid_rule: cron 字段数不对"
        formVisible={false}
        onSelect={vi.fn()}
        onOpenForm={vi.fn()}
        onCloseForm={vi.fn()}
        onCreate={vi.fn()}
        onTrigger={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onDelete={vi.fn()}
      />,
    );
    expect(html).toContain('schedule-error');
    expect(html).toContain('cron 字段数不对');
  });

  it('投递历史空态与表格', () => {
    const empty = renderToStaticMarkup(<ScheduleRunHistory runs={[]} />);
    expect(empty).toContain('暂无投递记录');

    const table = renderToStaticMarkup(
      <ScheduleRunHistory
        runs={[
          {
            id: 'r1',
            scheduledAt: '2026-03-10T09:00:00.000Z',
            deliveredAt: '2026-03-10T09:00:02.000Z',
            status: 'completed',
            error: null,
          },
          {
            id: 'r2',
            scheduledAt: '2026-03-11T09:00:00.000Z',
            deliveredAt: '2026-03-11T09:00:01.000Z',
            status: 'failed',
            error: 'boom',
          },
        ]}
      />,
    );
    expect(table).toContain('schedule-history');
    expect(table).toContain('completed');
    expect(table).toContain('boom');
  });
});

describe('ScheduleCreateForm', () => {
  it('渲染六种规则选项与时区输入', () => {
    const html = renderToStaticMarkup(
      <ScheduleCreateForm busy={false} onSubmit={vi.fn()} onCancel={vi.fn()} />,
    );
    expect(html).toContain('schedule-form');
    expect(html).toContain('每天');
    expect(html).toContain('每周');
    expect(html).toContain('cron 表达式');
    expect(html).toContain('schedule-timezone');
  });

  it('默认工作区可预填', () => {
    const html = renderToStaticMarkup(
      <ScheduleCreateForm
        busy={false}
        defaultWorkspaceRoot="/work/proj"
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(html).toContain('value="/work/proj"');
  });
});

describe('规则草稿 → IPC 形状', () => {
  it('needsTimeZone 只对 daily / weekly / cron 为真', () => {
    expect(needsTimeZone('after')).toBe(false);
    expect(needsTimeZone('at')).toBe(false);
    expect(needsTimeZone('every')).toBe(false);
    expect(needsTimeZone('daily')).toBe(true);
    expect(needsTimeZone('weekly')).toBe(true);
    expect(needsTimeZone('cron')).toBe(true);
  });

  it('translates each kind', () => {
    expect(ruleDraftToRule({ kind: 'after', afterSeconds: 600 })).toEqual({
      kind: 'after',
      afterSeconds: 600,
    });
    expect(ruleDraftToRule({ kind: 'every', everySeconds: 3600 })).toEqual({
      kind: 'every',
      everySeconds: 3600,
    });
    expect(ruleDraftToRule({ kind: 'daily', time: '09:00', timeZone: 'Asia/Shanghai' })).toEqual({
      kind: 'daily',
      time: '09:00',
      timeZone: 'Asia/Shanghai',
    });
    expect(
      ruleDraftToRule({ kind: 'weekly', time: '09:00', weekdays: [1, 5], timeZone: 'UTC' }),
    ).toEqual({ kind: 'weekly', time: '09:00', weekdays: [1, 5], timeZone: 'UTC' });
    expect(ruleDraftToRule({ kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC' })).toEqual({
      kind: 'cron',
      expression: '0 9 * * *',
      timeZone: 'UTC',
    });
  });
});

describe('validateCreateDraft', () => {
  const base = {
    title: 't',
    prompt: 'p',
    workspaceRoot: '/ws',
    yolo: false,
  };

  it('必填项缺失时报错', () => {
    expect(
      validateCreateDraft({ ...base, title: '  ', rule: { kind: 'after', afterSeconds: 60 } }),
    ).toContain('任务名');
    expect(
      validateCreateDraft({ ...base, prompt: '', rule: { kind: 'after', afterSeconds: 60 } }),
    ).toContain('执行指令');
    expect(
      validateCreateDraft({
        ...base,
        workspaceRoot: '',
        rule: { kind: 'after', afterSeconds: 60 },
      }),
    ).toContain('执行目录');
  });

  it('after / every 的正整数与最小间隔', () => {
    expect(validateCreateDraft({ ...base, rule: { kind: 'after', afterSeconds: 0 } })).toContain(
      '正整数',
    );
    expect(validateCreateDraft({ ...base, rule: { kind: 'after', afterSeconds: 60 } })).toBeNull();
    expect(validateCreateDraft({ ...base, rule: { kind: 'every', everySeconds: 30 } })).toContain(
      '60',
    );
    expect(validateCreateDraft({ ...base, rule: { kind: 'every', everySeconds: 60 } })).toBeNull();
  });

  it('at 必须是可解析时刻', () => {
    expect(validateCreateDraft({ ...base, rule: { kind: 'at', at: 'nope' } })).toContain(
      '合法时间',
    );
    expect(
      validateCreateDraft({ ...base, rule: { kind: 'at', at: '2026-03-10T09:00:00+08:00' } }),
    ).toBeNull();
  });

  it('daily / weekly / cron 强制时区', () => {
    expect(validateCreateDraft({ ...base, rule: { kind: 'daily', time: '09:00' } })).toContain(
      '时区',
    );
    expect(
      validateCreateDraft({ ...base, rule: { kind: 'weekly', time: '09:00', timeZone: 'UTC' } }),
    ).toContain('星期');
    expect(
      validateCreateDraft({
        ...base,
        rule: { kind: 'cron', expression: '0 9 * *', timeZone: 'UTC' },
      }),
    ).toContain('5 个字段');
    expect(
      validateCreateDraft({
        ...base,
        rule: { kind: 'daily', time: '09:00', timeZone: 'Asia/Shanghai' },
      }),
    ).toBeNull();
  });
});
