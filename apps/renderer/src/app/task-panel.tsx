// SPEC §19 M5-11 / ADR-0043 — 任务面板 UI（renderer）
//
//   设计要点（§0.1 硬规则 9 — 纯展示 / 状态从 caller 注入）：
//     1) TaskPanel / TaskList / TaskItem / TaskCreateWizard / TaskHistoryPanel / CronPreview
//        全部为纯函数式 React 组件；事件回调 + 数据通过 props 注入
//     2) §13.1 IPC 通道：task.list / create / pause / resume / cancel / trigger / history
//        —— preload bridge 端走通用 invoke(channel, params)；renderer 端调用方负责 invoke
//     3) §10.6 cron 守门：CronPreview 前端 5 字段合法性 + 间隔 ≥ 10 分钟校验；
//        后端 IPC 兜底（E_TASK_INVALID_CRON）
//     4) §0.4 显式失败：所有错误以 userMessage 字段展示，不抛
//
//   与 §M5-10 衔接：所有 task 数据形状来自 contracts/types/task.ts（ScheduledTask / TaskRun）；
//   本文件只定义展示形态，不重复定义类型。

import type { FormEvent, ReactNode } from 'react';

// ───── task-类型（复用 contracts 形状；renderer 端不 brand）───────────────────

export type TaskKind = 'cron' | 'queue';

export interface ScheduledTaskView {
  id: string;
  name: string;
  kind: TaskKind;
  cron: string | null;
  timezone: string;
  enabled: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
  createdAt: string;
}

export interface TaskRunView {
  id: string;
  taskId: string;
  runId: string | null;
  sessionId: string | null;
  startedAt: string;
  finishedAt: string | null;
  status: string | null;
  error: string | null;
  usage: {
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
    totalTokens: number;
    costUsd: number;
    llmCalls: number;
    toolCalls: number;
    durationMs: number;
  };
}

export interface TaskPayloadView {
  workspaceRoot: string;
  profileId: string;
  prompt: string;
  yolo: boolean;
  budget: {
    maxTokensPerRun: number | null;
    maxCostUsdPerRun: number | null;
    maxToolCallsPerRun: number | null;
  };
}

// ───── CronPreview — §0.10 守门前端校验 ──────────────────────────────────────

const MINUTE_RANGE: ReadonlyArray<number> = Array.from({ length: 60 }, (_, i) => i);
const HOUR_RANGE: ReadonlyArray<number> = Array.from({ length: 24 }, (_, i) => i);
const DOM_RANGE: ReadonlyArray<number> = Array.from({ length: 31 }, (_, i) => i + 1);
const MONTH_RANGE: ReadonlyArray<number> = Array.from({ length: 12 }, (_, i) => i + 1);
const DOW_RANGE: ReadonlyArray<number> = [0, 1, 2, 3, 4, 5, 6];

interface ParsedCron {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
}

function parseCoreRange(
  core: string,
  range: ReadonlyArray<number>,
): { lo: number; hi: number } | null {
  if (core === '*') {
    return { lo: range[0] ?? 0, hi: range[range.length - 1] ?? 0 };
  }
  if (core.includes('-')) {
    const [a, b] = core.split('-');
    const lo = Number.parseInt(a ?? '', 10);
    const hi = Number.parseInt(b ?? '', 10);
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
    return { lo, hi };
  }
  const lo = Number.parseInt(core, 10);
  if (!Number.isFinite(lo)) return null;
  return { lo, hi: lo };
}

function expandPart(part: string, range: ReadonlyArray<number>): { values: number[] } | null {
  const rangeMin = range[0];
  const rangeMax = range[range.length - 1];
  if (rangeMin === undefined || rangeMax === undefined) return null;
  const [coreRaw, stepStrRaw] = part.split('/');
  const stepStr = stepStrRaw ?? '';
  const step = stepStr.length > 0 ? Number.parseInt(stepStr, 10) : 1;
  if (!Number.isFinite(step) || step < 1) return null;
  const bounds = parseCoreRange(coreRaw ?? '', range);
  if (!bounds) return null;
  const { lo, hi } = bounds;
  if (lo < rangeMin || hi > rangeMax || lo > hi) return null;
  const values: number[] = [];
  for (let v = lo; v <= hi; v += step) {
    if (range.includes(v)) values.push(v);
  }
  return { values };
}

function parseCronField(field: string, range: ReadonlyArray<number>): Set<number> | null {
  const out = new Set<number>();
  for (const part of field.split(',')) {
    const r = expandPart(part, range);
    if (!r) return null;
    for (const v of r.values) out.add(v);
  }
  return out;
}

export interface CronValidation {
  valid: boolean;
  /** 合法时给出下次触发（UTC ISO）；非法返 null */
  nextRunAtIso: string | null;
  /** §0.10 守门：间隔 ≥ 10 分钟 */
  intervalOk: boolean;
  /** 错误描述（userMessage 形态） */
  userMessage: string | null;
}

function parseCronExpression(expr: string): ParsedCron | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [m, h, d, mo, dw] = fields;
  if (!m || !h || !d || !mo || !dw) return null;
  const minute = parseCronField(m, MINUTE_RANGE);
  const hour = parseCronField(h, HOUR_RANGE);
  const dom = parseCronField(d, DOM_RANGE);
  const month = parseCronField(mo, MONTH_RANGE);
  const dow = parseCronField(dw, DOW_RANGE);
  if (!minute || !hour || !dom || !month || !dow) return null;
  return { minute, hour, dom, month, dow };
}

function nextCronFireAt(
  parts: ParsedCron,
  fromMs: number,
  maxLookaheadMs = 7 * 24 * 3600_000,
): number | null {
  // §0.10：DOM/DOW OR（任一满足即可）；其它 AND
  let cursor = fromMs + 60_000 - (fromMs % 60_000); // 对齐到下一分钟整点
  const end = fromMs + maxLookaheadMs;
  while (cursor <= end) {
    const date = new Date(cursor);
    const minute = date.getUTCMinutes();
    const hour = date.getUTCHours();
    const dom = date.getUTCDate();
    const month = date.getUTCMonth() + 1;
    const dow = date.getUTCDay();
    if (parts.month.has(month) && parts.dom.has(dom) === false && parts.dow.has(dow) === false) {
      cursor += 60_000;
      continue;
    }
    if (
      parts.month.has(month) &&
      (parts.dom.has(dom) || parts.dow.has(dow)) &&
      parts.hour.has(hour) &&
      parts.minute.has(minute)
    ) {
      return cursor;
    }
    cursor += 60_000;
  }
  return null;
}

/**
 * §10.6 / §0.10 守门：5 字段 cron + 间隔 ≥ 10 分钟
 *   * 非法 cron → valid=false
 *   * minute 字段使用 * 或 /n（n < 10）→ intervalOk=false
 *   * 合法 + 间隔够 → valid=true + intervalOk=true + nextRunAtIso
 */
export function validateCronExpression(expr: string): CronValidation {
  const trimmed = expr.trim();
  if (trimmed.length === 0) {
    return { valid: false, nextRunAtIso: null, intervalOk: false, userMessage: 'cron 不能为空' };
  }
  const parts = parseCronExpression(trimmed);
  if (!parts) {
    return {
      valid: false,
      nextRunAtIso: null,
      intervalOk: false,
      userMessage: `cron 字段非法：${trimmed}`,
    };
  }
  // §0.10：间隔 ≥ 10 分钟 —— minute 字段最小相邻差（含跨 0 点的 wrap）
  //   算法照搬 @shanhai/kernel/src/task/cron.ts isCronIntervalOk：
  //     * size === 60 → 纯 * → 拒
  //     * 单值 → 大于 10 分钟步长 → 通过
  //     * 多值 → 求相邻最小差（含 wrap），< 10 → 拒
  const intervalCheck = checkMinuteInterval(parts.minute);
  if (!intervalCheck.ok) {
    return {
      valid: true,
      nextRunAtIso: null,
      intervalOk: false,
      userMessage: intervalCheck.message,
    };
  }
  const nextMs = nextCronFireAt(parts, Date.now());
  return {
    valid: true,
    nextRunAtIso: nextMs !== null ? new Date(nextMs).toISOString() : null,
    intervalOk: true,
    userMessage: null,
  };
}

/**
 * §10.6 / §0.10 守门 — minute 字段最小相邻步长
 *   拆出以让 validateCronExpression 主函数 complexity ≤ 15
 */
function checkMinuteInterval(
  minuteSet: Set<number>,
): { ok: true } | { ok: false; message: string } {
  if (minuteSet.size >= 60) {
    return { ok: false, message: 'cron 间隔太密（每分钟）；§0.10 要求 ≥ 10 分钟' };
  }
  const minutes = [...minuteSet].sort((a, b) => a - b);
  if (minutes.length <= 1) return { ok: true };
  let minStep = Number.POSITIVE_INFINITY;
  for (let i = 1; i < minutes.length; i += 1) {
    const diff = (minutes[i] ?? 0) - (minutes[i - 1] ?? 0);
    if (diff < minStep) minStep = diff;
  }
  const wrapStep = 60 - (minutes[minutes.length - 1] ?? 0) + (minutes[0] ?? 0);
  if (wrapStep < minStep) minStep = wrapStep;
  if (minStep < 10) {
    return {
      ok: false,
      message: `cron 间隔太密（${minStep} 分钟）；§0.10 要求 ≥ 10 分钟`,
    };
  }
  return { ok: true };
}

export interface CronPreviewProps {
  expr: string;
}

export function CronPreview({ expr }: CronPreviewProps): ReactNode {
  const v = validateCronExpression(expr);
  if (!v.valid) {
    return (
      <span className="cron-preview cron-invalid" data-testid="cron-preview">
        {v.userMessage ?? '非法'}
      </span>
    );
  }
  if (!v.intervalOk) {
    return (
      <span
        className="cron-preview cron-interval-warn"
        data-testid="cron-preview"
        data-interval-ok="false"
      >
        {v.userMessage ?? '间隔不足'}
      </span>
    );
  }
  return (
    <span className="cron-preview cron-ok" data-testid="cron-preview" data-interval-ok="true">
      下次触发 {v.nextRunAtIso ?? '?'}
    </span>
  );
}

// ───── TaskList / TaskItem — 列表段 ─────────────────────────────────────────

export interface TaskListProps {
  tasks: ScheduledTaskView[];
  selectedTaskId: string | null;
  onSelect(id: string): void;
  busy: boolean;
  onPause?(id: string): void;
  onResume?(id: string): void;
  onCancel?(id: string): void;
  onTrigger?(id: string): void;
}

export function TaskList({
  tasks,
  selectedTaskId,
  onSelect,
  busy,
  onPause,
  onResume,
  onCancel,
  onTrigger,
}: TaskListProps): ReactNode {
  if (tasks.length === 0) {
    return (
      <p className="task-list-empty" data-testid="task-list-empty">
        暂无任务
      </p>
    );
  }
  return (
    <ul className="task-list" data-testid="task-list">
      {tasks.map((t) => (
        <TaskItem
          key={t.id}
          task={t}
          selected={t.id === selectedTaskId}
          onSelect={onSelect}
          busy={busy}
          {...(onPause ? { onPause } : {})}
          {...(onResume ? { onResume } : {})}
          {...(onCancel ? { onCancel } : {})}
          {...(onTrigger ? { onTrigger } : {})}
        />
      ))}
    </ul>
  );
}

export interface TaskItemProps {
  task: ScheduledTaskView;
  selected: boolean;
  onSelect(id: string): void;
  busy: boolean;
  onPause?(id: string): void;
  onResume?(id: string): void;
  onCancel?(id: string): void;
  onTrigger?(id: string): void;
}

export function TaskItem({
  task,
  selected,
  onSelect,
  busy,
  onPause,
  onResume,
  onCancel,
  onTrigger,
}: TaskItemProps): ReactNode {
  return (
    <li
      className={`task-item${selected ? ' selected' : ''}`}
      data-status={task.enabled ? 'enabled' : 'paused'}
      data-kind={task.kind}
      data-testid="task-item"
    >
      <button type="button" className="task-item-body" onClick={() => onSelect(task.id)}>
        <span className="task-name">{task.name}</span>
        <span className="task-kind">{task.kind}</span>
        {task.cron ? (
          <span className="task-cron" data-testid="task-cron">
            {task.cron} ({task.timezone})
          </span>
        ) : null}
        <span className="task-next">next: {task.nextRunAt ?? '—'}</span>
        <span className="task-last">last: {task.lastRunAt ?? '—'}</span>
      </button>
      <div className="task-actions">
        {task.enabled ? (
          <button
            type="button"
            className="task-pause"
            disabled={busy || !onPause}
            onClick={() => onPause?.(task.id)}
          >
            暂停
          </button>
        ) : (
          <button
            type="button"
            className="task-resume"
            disabled={busy || !onResume}
            onClick={() => onResume?.(task.id)}
          >
            恢复
          </button>
        )}
        <button
          type="button"
          className="task-trigger"
          disabled={busy || !onTrigger}
          onClick={() => onTrigger?.(task.id)}
        >
          立即触发
        </button>
        <button
          type="button"
          className="task-cancel"
          disabled={busy || !onCancel}
          onClick={() => onCancel?.(task.id)}
        >
          删除
        </button>
      </div>
    </li>
  );
}

// ───── TaskCreateWizard — 创建向导段 ────────────────────────────────────────

export interface TaskCreateWizardProps {
  onSubmit(input: {
    name: string;
    kind: TaskKind;
    cron: string | null;
    timezone: string;
    payload: TaskPayloadView;
  }): void;
  onCancel(): void;
  busy: boolean;
}

function defaultPayload(): TaskPayloadView {
  return {
    workspaceRoot: '',
    profileId: 'default',
    prompt: '',
    yolo: false,
    budget: {
      maxTokensPerRun: null,
      maxCostUsdPerRun: null,
      maxToolCallsPerRun: null,
    },
  };
}

interface WizardFormInput {
  name: string;
  kind: TaskKind;
  cron: string | null;
  timezone: string;
  payload: TaskPayloadView;
}

// §19 M5-11 / ADR-0043：从 FormData 解 wizard 输入（拆出以让 handleSubmit complexity ≤ 15）
function parseWizardForm(form: HTMLFormElement): WizardFormInput | null {
  const fd = new FormData(form);
  const name = String(fd.get('name') ?? '').trim();
  if (!name) return null;
  const kindRaw = String(fd.get('kind') ?? 'queue');
  const kind: TaskKind = kindRaw === 'cron' ? 'cron' : 'queue';
  const cronRaw = String(fd.get('cron') ?? '').trim();
  const timezone = String(fd.get('timezone') ?? 'UTC').trim();
  const cron = kind === 'cron' && cronRaw.length > 0 ? cronRaw : null;
  if (kind === 'cron' && !cron) return null;
  const payload: TaskPayloadView = {
    ...defaultPayload(),
    workspaceRoot: String(fd.get('workspaceRoot') ?? '').trim(),
    profileId: String(fd.get('profileId') ?? 'default').trim() || 'default',
    prompt: String(fd.get('prompt') ?? '').trim(),
    yolo: fd.get('yolo') === 'on',
  };
  return { name, kind, cron, timezone, payload };
}

export function TaskCreateWizard({ onSubmit, onCancel, busy }: TaskCreateWizardProps): ReactNode {
  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const input = parseWizardForm(form);
    if (!input) return;
    onSubmit(input);
    form.reset();
  }
  return (
    <form className="task-create-wizard" onSubmit={handleSubmit} data-testid="task-create-wizard">
      <h3>新建任务</h3>
      <label>
        名称
        <input type="text" name="name" required data-testid="wizard-name" />
      </label>
      <label>
        类型
        <select name="kind" defaultValue="queue" data-testid="wizard-kind">
          <option value="queue">queue（手动触发）</option>
          <option value="cron">cron（定时触发）</option>
        </select>
      </label>
      <label>
        cron 表达式
        <input
          type="text"
          name="cron"
          placeholder="*/10 * * * *"
          data-testid="wizard-cron"
          aria-describedby="wizard-cron-help"
        />
      </label>
      <small id="wizard-cron-help">
        仅 kind=cron 时生效；5 字段 minute/hour/dom/month/dow；间隔 ≥ 10 分钟
      </small>
      <label>
        时区
        <input type="text" name="timezone" defaultValue="UTC" data-testid="wizard-timezone" />
      </label>
      <label>
        workspaceRoot
        <input type="text" name="workspaceRoot" required data-testid="wizard-workspace" />
      </label>
      <label>
        profileId
        <input type="text" name="profileId" defaultValue="default" data-testid="wizard-profile" />
      </label>
      <label>
        初始 prompt
        <textarea name="prompt" required rows={3} data-testid="wizard-prompt" />
      </label>
      <label>
        <input type="checkbox" name="yolo" data-testid="wizard-yolo" />
        开启 YOLO（无人值守时若需写操作必须显式开启）
      </label>
      <div className="wizard-actions">
        <button type="submit" disabled={busy} data-testid="wizard-submit">
          创建
        </button>
        <button type="button" onClick={onCancel} disabled={busy} data-testid="wizard-cancel">
          取消
        </button>
      </div>
    </form>
  );
}

// ───── TaskHistoryPanel — 历史段 ────────────────────────────────────────────

export interface TaskHistoryPanelProps {
  runs: TaskRunView[];
  emptyHint?: string;
}

export function TaskHistoryPanel({ runs, emptyHint }: TaskHistoryPanelProps): ReactNode {
  if (runs.length === 0) {
    return (
      <p className="task-history-empty" data-testid="task-history-empty">
        {emptyHint ?? '暂无历史'}
      </p>
    );
  }
  return (
    <table className="task-history" data-testid="task-history">
      <thead>
        <tr>
          <th>开始</th>
          <th>结束</th>
          <th>状态</th>
          <th>Tokens</th>
          <th>费用</th>
          <th>错误</th>
        </tr>
      </thead>
      <tbody>
        {runs.map((r) => (
          <tr key={r.id} data-status={r.status ?? 'unknown'}>
            <td>{r.startedAt}</td>
            <td>{r.finishedAt ?? '—'}</td>
            <td>{r.status ?? '—'}</td>
            <td>{r.usage.totalTokens}</td>
            <td>${r.usage.costUsd.toFixed(4)}</td>
            <td>{r.error ?? ''}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// ───── TaskPanel — 容器 ─────────────────────────────────────────────────────

export interface TaskPanelProps {
  visible: boolean;
  tasks: ScheduledTaskView[];
  selectedTaskId: string | null;
  history: TaskRunView[];
  busy: boolean;
  error: string | null;
  wizardVisible: boolean;
  onSelectTask(id: string): void;
  onOpenWizard(): void;
  onCloseWizard(): void;
  onCreate(input: {
    name: string;
    kind: TaskKind;
    cron: string | null;
    timezone: string;
    payload: TaskPayloadView;
  }): void;
  onPause(id: string): void;
  onResume(id: string): void;
  onCancel(id: string): void;
  onTrigger(id: string): void;
}

export function TaskPanel(props: TaskPanelProps): ReactNode {
  if (!props.visible) return null;
  return (
    <aside className="task-panel" data-testid="task-panel">
      <header>
        <h2>任务</h2>
        <button
          type="button"
          className="task-open-wizard"
          onClick={props.onOpenWizard}
          disabled={props.busy || props.wizardVisible}
          data-testid="task-open-wizard"
        >
          + 新建
        </button>
      </header>
      {props.error ? (
        <p className="task-error" data-testid="task-error">
          {props.error}
        </p>
      ) : null}
      {props.wizardVisible ? (
        <TaskCreateWizard
          onSubmit={props.onCreate}
          onCancel={props.onCloseWizard}
          busy={props.busy}
        />
      ) : null}
      <TaskList
        tasks={props.tasks}
        selectedTaskId={props.selectedTaskId}
        onSelect={props.onSelectTask}
        busy={props.busy}
        onPause={props.onPause}
        onResume={props.onResume}
        onCancel={props.onCancel}
        onTrigger={props.onTrigger}
      />
      <section className="task-history-section">
        <h3>历史（最近 20 条）</h3>
        <TaskHistoryPanel runs={props.history} />
      </section>
    </aside>
  );
}
