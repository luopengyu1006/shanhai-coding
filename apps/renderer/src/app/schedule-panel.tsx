// SPEC §10.6 v2 — 定时任务面板 UI（renderer）
//
//   设计要点（§0.1 硬规则 9 — 纯展示 / 状态从 caller 注入）：
//     1) SchedulePanel / ScheduleList / ScheduleCreateForm / ScheduleRunHistory
//        全部纯函数式 React 组件；数据 + 回调通过 props 注入，自身不 invoke IPC
//     2) 规则六选一（after / at / every / daily / weekly / cron），表单按类型切换字段；
//        daily / weekly / cron 必须带显式 IANA 时区（后端按此计算，不猜本机）
//     3) 类型本地定义，不 import @shanhai/contracts —— 与 task-panel.tsx 同型，
//        保持 renderer 与内核包解耦（renderer 只依赖形状）
//
//   IPC 契约：shanhai.schedule.{list,create,update,delete,pause,resume,trigger,history}
//   由 caller（AppPropsBootstrap）负责 invoke 后 dispatch。

import type { FormEvent, ReactNode } from 'react';
import { useState } from 'react';

// ───── 视图类型（本地形状，不 brand）───────────────────────────────────────

export type ScheduleRuleKind = 'after' | 'at' | 'every' | 'daily' | 'weekly' | 'cron';

export type ScheduleTaskStatus = 'active' | 'paused' | 'inactive';

/** 表单里的规则草稿：只有一个 kind，其余字段按 kind 取用。 */
export interface ScheduleRuleDraft {
  kind: ScheduleRuleKind;
  /** after */
  afterSeconds?: number;
  /** at：RFC 3339 */
  at?: string;
  /** every */
  everySeconds?: number;
  /** daily / weekly：HH:mm 或 HH:mm:ss */
  time?: string;
  /** weekly：ISO 1..7 */
  weekdays?: number[];
  /** cron */
  expression?: string;
  /** daily / weekly / cron 必填 */
  timeZone?: string;
}

export interface ScheduleTaskView {
  id: string;
  title: string;
  status: ScheduleTaskStatus;
  /** 规则的人类可读描述（后端 describe() 产物），如「每天 09:00:00（Asia/Shanghai）」。 */
  ruleText: string;
  /** 下一次（或最后一次）目标时刻，RFC 3339 UTC。 */
  scheduledAt: string;
  lastRunAt: string | null;
  workspaceRoot: string;
  prompt: string;
}

export interface ScheduleRunView {
  id: string;
  scheduledAt: string;
  deliveredAt: string;
  status: string | null;
  error: string | null;
}

export interface ScheduleCreateDraft {
  title: string;
  prompt: string;
  workspaceRoot: string;
  yolo: boolean;
  rule: ScheduleRuleDraft;
}

// ───── 规则标签 ────────────────────────────────────────────────────────────

const RULE_KIND_LABELS: ReadonlyArray<{ value: ScheduleRuleKind; label: string }> = [
  { value: 'after', label: '一次性（N 秒后）' },
  { value: 'at', label: '一次性（指定时刻）' },
  { value: 'every', label: '固定间隔' },
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'cron', label: 'cron 表达式' },
];

const STATUS_LABELS: Record<ScheduleTaskStatus, string> = {
  active: '生效中',
  paused: '已暂停',
  inactive: '已结束',
};

const WEEKDAY_LABELS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 1, label: '一' },
  { value: 2, label: '二' },
  { value: 3, label: '三' },
  { value: 4, label: '四' },
  { value: 5, label: '五' },
  { value: 6, label: '六' },
  { value: 7, label: '日' },
];

/** 需要显式时区的规则类型。 */
export function needsTimeZone(kind: ScheduleRuleKind): boolean {
  return kind === 'daily' || kind === 'weekly' || kind === 'cron';
}

/**
 * 草稿 → 提交形状（与 IPC ScheduleRule 对齐）。
 *   前端只做「必填项是否齐全」的粗校验，语义校验（时区是否合法、cron 是否可解析）
 *   交给内核，避免前后端两套规则判定漂移。
 */
export function ruleDraftToRule(draft: ScheduleRuleDraft): Record<string, unknown> {
  switch (draft.kind) {
    case 'after':
      return { kind: 'after', afterSeconds: draft.afterSeconds ?? 0 };
    case 'at':
      return { kind: 'at', at: draft.at ?? '' };
    case 'every':
      return { kind: 'every', everySeconds: draft.everySeconds ?? 0 };
    case 'daily':
      return { kind: 'daily', time: draft.time ?? '', timeZone: draft.timeZone ?? '' };
    case 'weekly':
      return {
        kind: 'weekly',
        time: draft.time ?? '',
        weekdays: draft.weekdays ?? [],
        timeZone: draft.timeZone ?? '',
      };
    case 'cron':
      return { kind: 'cron', expression: draft.expression ?? '', timeZone: draft.timeZone ?? '' };
  }
}

/** 提交前的粗校验：返回人类可读错误，null 表示可提交。 */
export function validateCreateDraft(draft: ScheduleCreateDraft): string | null {
  if (draft.title.trim().length === 0) return '任务名不能为空';
  if (draft.prompt.trim().length === 0) return '执行指令不能为空';
  if (draft.workspaceRoot.trim().length === 0) return '执行目录不能为空';

  const rule = draft.rule;
  switch (rule.kind) {
    case 'after':
      if (!Number.isSafeInteger(rule.afterSeconds) || (rule.afterSeconds ?? 0) <= 0) {
        return '延迟秒数必须是正整数';
      }
      return null;
    case 'at':
      if (!rule.at || Number.isNaN(Date.parse(rule.at))) {
        return '指定时刻必须是合法时间（如 2026-03-10T09:00:00+08:00）';
      }
      return null;
    case 'every':
      if (!Number.isSafeInteger(rule.everySeconds) || (rule.everySeconds ?? 0) < 60) {
        return '固定间隔至少 60 秒';
      }
      return null;
    case 'daily':
      if (!rule.time) return '请填写每天的执行时刻（HH:mm）';
      if (!rule.timeZone) return '请填写时区（如 Asia/Shanghai）';
      return null;
    case 'weekly':
      if (!rule.time) return '请填写执行时刻（HH:mm）';
      if (!rule.weekdays || rule.weekdays.length === 0) return '请至少选一个星期';
      if (!rule.timeZone) return '请填写时区（如 Asia/Shanghai）';
      return null;
    case 'cron': {
      if (rule.expression?.trim().split(/\s+/u).length !== 5) {
        return 'cron 表达式需要 5 个字段（分 时 日 月 周）';
      }
      if (!rule.timeZone) return '请填写时区（如 Asia/Shanghai）';
      return null;
    }
  }
}

// ───── ScheduleList ────────────────────────────────────────────────────────

export interface ScheduleListProps {
  tasks: ScheduleTaskView[];
  selectedId: string | null;
  busy: boolean;
  onSelect(id: string): void;
  onTrigger(id: string): void;
  onPause(id: string): void;
  onResume(id: string): void;
  onDelete(id: string): void;
}

export function ScheduleList(props: ScheduleListProps): ReactNode {
  if (props.tasks.length === 0) {
    return (
      <p className="schedule-empty" data-testid="schedule-empty">
        还没有定时任务。点「+ 新建」创建一个。
      </p>
    );
  }
  return (
    <ul className="schedule-list" data-testid="schedule-list">
      {props.tasks.map((t) => (
        <li
          key={t.id}
          className="schedule-item"
          data-status={t.status}
          data-selected={t.id === props.selectedId}
        >
          <button
            type="button"
            className="schedule-item-main"
            onClick={() => props.onSelect(t.id)}
            data-testid={`schedule-select-${t.id}`}
          >
            <span className="schedule-item-title">{t.title}</span>
            <span className="schedule-item-rule">{t.ruleText}</span>
            <span className="schedule-item-when">
              {t.status === 'inactive' ? '最后触发' : '下次触发'}：{t.scheduledAt}
            </span>
            <span className="schedule-item-status">{STATUS_LABELS[t.status]}</span>
          </button>
          <div className="schedule-item-actions">
            <button
              type="button"
              onClick={() => props.onTrigger(t.id)}
              disabled={props.busy}
              data-testid={`schedule-trigger-${t.id}`}
            >
              立即执行
            </button>
            {t.status === 'active' ? (
              <button
                type="button"
                onClick={() => props.onPause(t.id)}
                disabled={props.busy}
                data-testid={`schedule-pause-${t.id}`}
              >
                暂停
              </button>
            ) : null}
            {t.status === 'paused' ? (
              <button
                type="button"
                onClick={() => props.onResume(t.id)}
                disabled={props.busy}
                data-testid={`schedule-resume-${t.id}`}
              >
                恢复
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => props.onDelete(t.id)}
              disabled={props.busy}
              data-testid={`schedule-delete-${t.id}`}
            >
              删除
            </button>
          </div>
        </li>
      ))}
    </ul>
  );
}

// ───── ScheduleCreateForm ──────────────────────────────────────────────────

export interface ScheduleCreateFormProps {
  busy: boolean;
  defaultWorkspaceRoot?: string;
  onSubmit(draft: ScheduleCreateDraft): void;
  onCancel(): void;
}

export function ScheduleCreateForm(props: ScheduleCreateFormProps): ReactNode {
  // 规则类型选择：受控 state 驱动字段显隐（只有当前类型相关字段可见）
  const [ruleKind, setRuleKind] = useState<ScheduleRuleKind>('daily');

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const weekdays = form
      .getAll('weekdays')
      .map((v) => Number(v))
      .filter((n) => Number.isInteger(n));

    const rule: ScheduleRuleDraft = {
      kind: ruleKind,
      ...(ruleKind === 'after' ? { afterSeconds: Number(form.get('afterSeconds') ?? 0) } : {}),
      ...(ruleKind === 'at' ? { at: String(form.get('at') ?? '') } : {}),
      ...(ruleKind === 'every' ? { everySeconds: Number(form.get('everySeconds') ?? 0) } : {}),
      ...(ruleKind === 'daily' || ruleKind === 'weekly'
        ? { time: String(form.get('time') ?? '') }
        : {}),
      ...(ruleKind === 'weekly' ? { weekdays } : {}),
      ...(ruleKind === 'cron' ? { expression: String(form.get('expression') ?? '') } : {}),
      ...(needsTimeZone(ruleKind) ? { timeZone: String(form.get('timeZone') ?? '') } : {}),
    };

    props.onSubmit({
      title: String(form.get('title') ?? ''),
      prompt: String(form.get('prompt') ?? ''),
      workspaceRoot: String(form.get('workspaceRoot') ?? ''),
      yolo: form.get('yolo') === 'on',
      rule,
    });
  }

  return (
    <form className="schedule-form" onSubmit={handleSubmit} data-testid="schedule-form">
      <label>
        任务名
        <input type="text" name="title" required maxLength={120} data-testid="schedule-title" />
      </label>

      <label>
        执行指令
        <textarea
          name="prompt"
          required
          rows={3}
          placeholder="到点时交给 agent 执行的完整指令（不依赖当前对话上下文）"
          data-testid="schedule-prompt"
        />
      </label>

      <label>
        执行目录
        <input
          type="text"
          name="workspaceRoot"
          required
          defaultValue={props.defaultWorkspaceRoot ?? ''}
          data-testid="schedule-workspace"
        />
      </label>

      <label>
        <input type="checkbox" name="yolo" data-testid="schedule-yolo" />
        允许无人值守写入（需要改文件 / 执行命令时勾选）
      </label>

      <fieldset className="schedule-rule">
        <legend>触发规则</legend>
        <label>
          类型
          <select
            name="ruleKind"
            value={ruleKind}
            onChange={(e) => setRuleKind(e.target.value as ScheduleRuleKind)}
            data-testid="schedule-rule-kind"
          >
            {RULE_KIND_LABELS.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </select>
        </label>

        {ruleKind === 'after' ? (
          <label>
            after：延迟秒数
            <input type="number" name="afterSeconds" min={1} data-testid="schedule-after" />
          </label>
        ) : null}

        {ruleKind === 'at' ? (
          <label>
            at：指定时刻
            <input
              type="text"
              name="at"
              placeholder="2026-03-10T09:00:00+08:00"
              data-testid="schedule-at"
            />
          </label>
        ) : null}

        {ruleKind === 'every' ? (
          <label>
            every：间隔秒数（≥ 60）
            <input type="number" name="everySeconds" min={60} data-testid="schedule-every" />
          </label>
        ) : null}

        {ruleKind === 'daily' || ruleKind === 'weekly' ? (
          <label>
            {ruleKind === 'daily' ? 'daily' : 'weekly'}：时刻
            <input type="text" name="time" placeholder="09:00" data-testid="schedule-time" />
          </label>
        ) : null}

        {ruleKind === 'weekly' ? (
          <div className="schedule-weekdays" data-testid="schedule-weekdays">
            每周（仅 weekly 用）：
            {WEEKDAY_LABELS.map((d) => (
              <label key={d.value}>
                <input type="checkbox" name="weekdays" value={d.value} /> {d.label}
              </label>
            ))}
          </div>
        ) : null}

        {ruleKind === 'cron' ? (
          <label>
            cron：5 字段表达式
            <input
              type="text"
              name="expression"
              placeholder="0 9 * * 1-5"
              data-testid="schedule-cron"
            />
          </label>
        ) : null}

        {needsTimeZone(ruleKind) ? (
          <label>
            时区（daily / weekly / cron 必填）
            <input
              type="text"
              name="timeZone"
              placeholder="Asia/Shanghai"
              data-testid="schedule-timezone"
            />
          </label>
        ) : null}
      </fieldset>

      <div className="wizard-actions">
        <button type="submit" disabled={props.busy} data-testid="schedule-submit">
          创建
        </button>
        <button
          type="button"
          onClick={props.onCancel}
          disabled={props.busy}
          data-testid="schedule-cancel"
        >
          取消
        </button>
      </div>
    </form>
  );
}

// ───── ScheduleRunHistory ──────────────────────────────────────────────────

export interface ScheduleRunHistoryProps {
  runs: ScheduleRunView[];
  emptyHint?: string;
}

export function ScheduleRunHistory(props: ScheduleRunHistoryProps): ReactNode {
  if (props.runs.length === 0) {
    return (
      <p className="schedule-history-empty" data-testid="schedule-history-empty">
        {props.emptyHint ?? '暂无投递记录'}
      </p>
    );
  }
  return (
    <table className="schedule-history" data-testid="schedule-history">
      <thead>
        <tr>
          <th>计划时刻</th>
          <th>实际投递</th>
          <th>状态</th>
          <th>错误</th>
        </tr>
      </thead>
      <tbody>
        {props.runs.map((r) => (
          <tr key={r.id} data-status={r.status ?? 'unknown'}>
            <td>{r.scheduledAt}</td>
            <td>{r.deliveredAt}</td>
            <td>{r.status ?? '—'}</td>
            <td>{r.error ?? ''}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// ───── SchedulePanel — 容器 ────────────────────────────────────────────────

export interface SchedulePanelProps {
  visible: boolean;
  tasks: ScheduleTaskView[];
  selectedId: string | null;
  history: ScheduleRunView[];
  busy: boolean;
  error: string | null;
  formVisible: boolean;
  defaultWorkspaceRoot?: string;
  onSelect(id: string): void;
  onOpenForm(): void;
  onCloseForm(): void;
  onCreate(draft: ScheduleCreateDraft): void;
  onTrigger(id: string): void;
  onPause(id: string): void;
  onResume(id: string): void;
  onDelete(id: string): void;
}

export function SchedulePanel(props: SchedulePanelProps): ReactNode {
  if (!props.visible) return null;
  return (
    <aside className="schedule-panel" data-testid="schedule-panel">
      <header>
        <h2>定时任务</h2>
        <button
          type="button"
          className="schedule-open-form"
          onClick={props.onOpenForm}
          disabled={props.busy || props.formVisible}
          data-testid="schedule-open-form"
        >
          + 新建
        </button>
      </header>

      {props.error ? (
        <p className="schedule-error" data-testid="schedule-error">
          {props.error}
        </p>
      ) : null}

      {props.formVisible ? (
        <ScheduleCreateForm
          busy={props.busy}
          {...(props.defaultWorkspaceRoot !== undefined
            ? { defaultWorkspaceRoot: props.defaultWorkspaceRoot }
            : {})}
          onSubmit={props.onCreate}
          onCancel={props.onCloseForm}
        />
      ) : null}

      <ScheduleList
        tasks={props.tasks}
        selectedId={props.selectedId}
        busy={props.busy}
        onSelect={props.onSelect}
        onTrigger={props.onTrigger}
        onPause={props.onPause}
        onResume={props.onResume}
        onDelete={props.onDelete}
      />

      <section className="schedule-history-section">
        <h3>投递历史</h3>
        <ScheduleRunHistory runs={props.history} />
      </section>
    </aside>
  );
}
