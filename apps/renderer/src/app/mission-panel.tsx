// Mission（规格驱动开发）面板 —— 纯展示组件
//
//   数据 + 回调全部由 caller（MissionDrawer → useMission）注入，组件本身不碰 IPC。
//   区块：文档定位 / 规格摘要 / 执行控制 / 阶段任务表 / 最近一次结果 / 过程日志 / 报告。

import type {
  MissionBatchView,
  MissionEventView,
  MissionHistoryBatchView,
  MissionHistoryTaskView,
  MissionHistoryView,
  MissionPlanView,
  MissionReportView,
  MissionRunView,
  MissionTaskView,
} from '@shanhai/contracts';
import type { ReactNode } from 'react';
import { useState } from 'react';

export type MissionGateMode = 'inherit' | 'on' | 'off';
export type MissionTab = 'plan' | 'history';

export interface MissionPanelProps {
  workspaceRoot: string | null;
  plan: MissionPlanView | null;
  loading: boolean;
  busyLabel: string | null;
  running: boolean;
  error: string | null;
  events: readonly MissionEventView[];
  lastRun: MissionRunView | MissionBatchView | null;
  report: MissionReportView | null;
  history: MissionHistoryView | null;
  historyLoading: boolean;
  humanGateMode: MissionGateMode;
  pendingTaskId: string | null;
  /** 初始页签（缺省计划；便于测试与后续深链） */
  initialTab?: MissionTab;
  onHumanGateModeChange(mode: MissionGateMode): void;
  onRefresh(): void;
  onRunNext(dryRun: boolean): void;
  onRunTask(taskId: string, dryRun: boolean): void;
  onRunPhase(phase: string, dryRun: boolean, maxTasks: number): void;
  onRunAll(dryRun: boolean, maxTasks: number): void;
  onApprove(): void;
  onAbort(): void;
  onReport(): void;
  onLoadHistory(): void;
  onPickDoc(kind: 'spec' | 'decisions' | 'changelog'): void;
  onClearEvents(): void;
}

const STATE_LABELS: Record<string, string> = {
  pending: '待执行',
  running: '运行中',
  passed: '已通过',
  failed: '失败',
  blocked: '已阻断',
  paused: '已暂停',
  awaiting_human: '待人审',
  budget_exceeded: '超预算',
  phase_gate_failed: '阶段门禁失败',
  interrupted: '已中断',
};

export function MissionPanel(props: MissionPanelProps): ReactNode {
  const [tab, setTab] = useState<MissionTab>(props.initialTab ?? 'plan');
  const [dryRun, setDryRun] = useState<boolean>(false);
  const [batchSize, setBatchSize] = useState<number>(1);
  const [phase, setPhase] = useState<string>('');
  const busy = props.busyLabel !== null;
  const plan = props.plan;
  const loading = tab === 'plan' ? props.loading : props.historyLoading;

  return (
    <section className="zh-mission" data-testid="mission-panel">
      <header className="zh-mission-head">
        <div className="zh-mission-title-block">
          <h4 className="zh-mission-title">任务书 · Mission</h4>
          <p className="zh-mission-path" title={props.workspaceRoot ?? ''}>
            {props.workspaceRoot ?? '未绑定工作区'}
          </p>
        </div>
        <button
          type="button"
          className="zh-mission-btn"
          onClick={tab === 'plan' ? props.onRefresh : props.onLoadHistory}
          disabled={busy || loading || props.workspaceRoot === null}
          data-testid="mission-refresh"
        >
          {loading ? (tab === 'plan' ? '编译中…' : '读取中…') : '刷新'}
        </button>
      </header>

      <nav className="zh-mission-tabs" data-testid="mission-tabs">
        <button
          type="button"
          className="zh-mission-tab"
          data-active={tab === 'plan' ? 'true' : 'false'}
          data-testid="mission-tab-plan"
          onClick={() => setTab('plan')}
        >
          计划
        </button>
        <button
          type="button"
          className="zh-mission-tab"
          data-active={tab === 'history' ? 'true' : 'false'}
          data-testid="mission-tab-history"
          onClick={() => {
            setTab('history');
            props.onLoadHistory();
          }}
        >
          执行历史
          {props.history !== null ? (
            <span className="zh-mission-tab-count">{props.history.tasks.length}</span>
          ) : null}
        </button>
      </nav>

      {props.error !== null ? (
        <p className="zh-mission-error" data-testid="mission-error">
          {props.error}
        </p>
      ) : null}
      {props.busyLabel !== null ? (
        <p className="zh-mission-busy" data-testid="mission-busy">
          {props.busyLabel}…
        </p>
      ) : null}

      {tab === 'history' ? (
        <HistorySection history={props.history} loading={props.historyLoading} />
      ) : (
        <>
          <DocSection plan={plan} onPickDoc={props.onPickDoc} />
          <PlanSection plan={plan} loading={props.loading} />
          <ControlSection
            plan={plan}
            dryRun={dryRun}
            onDryRunChange={setDryRun}
            batchSize={batchSize}
            onBatchSizeChange={setBatchSize}
            phase={phase}
            onPhaseChange={setPhase}
            humanGateMode={props.humanGateMode}
            onHumanGateModeChange={props.onHumanGateModeChange}
            busy={busy}
            running={props.running}
            pendingTaskId={props.pendingTaskId}
            onRunNext={props.onRunNext}
            onRunPhase={props.onRunPhase}
            onRunAll={props.onRunAll}
            onApprove={props.onApprove}
            onAbort={props.onAbort}
            onReport={props.onReport}
          />
          {plan?.ok === true ? (
            <TaskSection plan={plan} busy={busy} dryRun={dryRun} onRunTask={props.onRunTask} />
          ) : null}
          {props.lastRun !== null ? <RunSummary run={props.lastRun} /> : null}
          {props.report !== null ? <ReportBlock report={props.report} /> : null}
          <EventSection events={props.events} onClear={props.onClearEvents} />
        </>
      )}
    </section>
  );
}

// ─── 文档定位 ────────────────────────────────────────────────────────────

function DocSection(props: {
  plan: MissionPlanView | null;
  onPickDoc(kind: 'spec' | 'decisions' | 'changelog'): void;
}): ReactNode {
  const plan = props.plan;
  return (
    <div className="zh-mission-docs" data-testid="mission-docs">
      <DocRow label="规格" value={plan?.specFile ?? null} onPick={() => props.onPickDoc('spec')} />
      <DocRow
        label="裁决"
        value={plan?.decisionsFile ?? null}
        onPick={() => props.onPickDoc('decisions')}
      />
      <DocRow
        label="流水"
        value={plan?.changelogFile ?? null}
        onPick={() => props.onPickDoc('changelog')}
      />
    </div>
  );
}

function DocRow(props: { label: string; value: string | null; onPick(): void }): ReactNode {
  return (
    <div className="zh-mission-doc">
      <span className="zh-mission-doc-label">{props.label}</span>
      <code className="zh-mission-doc-value">{props.value ?? '自动探测'}</code>
      <button type="button" className="zh-mission-link" onClick={props.onPick}>
        选择…
      </button>
    </div>
  );
}

// ─── 规格摘要 ────────────────────────────────────────────────────────────

function PlanSection(props: { plan: MissionPlanView | null; loading: boolean }): ReactNode {
  const plan = props.plan;
  if (plan === null) {
    return props.loading ? (
      <p className="zh-mission-empty">正在编译规格…</p>
    ) : (
      <p className="zh-mission-empty" data-testid="mission-empty">
        尚未加载任务书。请绑定工作区，或手动选择规格文档。
      </p>
    );
  }
  if (plan.error !== null) {
    return (
      <div className="zh-mission-error" data-testid="mission-plan-error">
        <strong>{plan.error.code}</strong>
        <span>{plan.error.message}</span>
      </div>
    );
  }
  return (
    <div className="zh-mission-summary">
      <div className="zh-mission-chips">
        <Chip label="版本" value={plan.version ?? '—'} />
        <Chip label="任务" value={`${plan.stats.done}/${plan.stats.total}`} />
        <Chip label="阶段" value={String(plan.phases.length)} />
        <Chip label="场景" value={String(plan.scenarios.length)} />
        <Chip label="待确认" value={String(plan.openQuestions.length)} />
        <Chip
          label="人闸"
          value={plan.config.humanGate ? '开' : '关'}
          warn={!plan.config.humanGate}
        />
      </div>
      {plan.drift?.hasDrift === true ? (
        <p className="zh-mission-warn" data-testid="mission-drift">
          规格漂移：小节 [{plan.drift.sectionChanges.changed.join(', ')}] · 任务 [
          {plan.drift.taskChanges.changed.join(', ')}]
        </p>
      ) : null}
      {plan.issues.length > 0 ? (
        <ul className="zh-mission-issues" data-testid="mission-issues">
          {plan.issues.map((issue) => (
            <li key={`${issue.code}-${issue.taskId ?? ''}`} data-level={issue.level}>
              {issue.code}: {issue.message}
            </li>
          ))}
        </ul>
      ) : null}
      {Object.keys(plan.config.phaseGates).length > 0 ? (
        <p className="zh-mission-note">
          阶段门禁：{Object.keys(plan.config.phaseGates).join(' / ')}
        </p>
      ) : null}
    </div>
  );
}

function Chip(props: { label: string; value: string; warn?: boolean }): ReactNode {
  return (
    <span className="zh-mission-chip" data-warn={props.warn === true ? 'true' : 'false'}>
      <span className="zh-mission-chip-label">{props.label}</span>
      <span className="zh-mission-chip-value">{props.value}</span>
    </span>
  );
}

// ─── 执行控制 ────────────────────────────────────────────────────────────

interface ControlProps {
  plan: MissionPlanView | null;
  dryRun: boolean;
  onDryRunChange(value: boolean): void;
  batchSize: number;
  onBatchSizeChange(value: number): void;
  phase: string;
  onPhaseChange(value: string): void;
  humanGateMode: MissionGateMode;
  onHumanGateModeChange(mode: MissionGateMode): void;
  busy: boolean;
  running: boolean;
  pendingTaskId: string | null;
  onRunNext(dryRun: boolean): void;
  onRunPhase(phase: string, dryRun: boolean, maxTasks: number): void;
  onRunAll(dryRun: boolean, maxTasks: number): void;
  onApprove(): void;
  onAbort(): void;
  onReport(): void;
}

function ControlSection(props: ControlProps): ReactNode {
  const canRun = props.plan?.ok === true && !props.busy;
  return (
    <div className="zh-mission-controls" data-testid="mission-controls">
      <div className="zh-mission-options">
        <label className="zh-mission-option">
          <input
            type="checkbox"
            checked={props.dryRun}
            onChange={(e) => props.onDryRunChange(e.target.checked)}
          />
          仅预演
        </label>
        <label className="zh-mission-option">
          门禁
          <select
            value={props.humanGateMode}
            onChange={(e) => props.onHumanGateModeChange(e.target.value as MissionGateMode)}
          >
            <option value="inherit">跟随配置</option>
            <option value="on">强制开</option>
            <option value="off">强制关</option>
          </select>
        </label>
        <label className="zh-mission-option">
          批大小
          <input
            type="number"
            min={0}
            value={props.batchSize}
            onChange={(e) => props.onBatchSizeChange(Math.max(0, Number(e.target.value) || 0))}
          />
        </label>
        <label className="zh-mission-option">
          阶段
          <select value={props.phase} onChange={(e) => props.onPhaseChange(e.target.value)}>
            <option value="">全部</option>
            {(props.plan?.phases ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.id} · {p.title}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="zh-mission-actions">
        <button
          type="button"
          className="zh-mission-btn zh-mission-btn--primary"
          data-testid="mission-run-next"
          disabled={!canRun}
          onClick={() => props.onRunNext(props.dryRun)}
        >
          执行下一任务
        </button>
        <button
          type="button"
          className="zh-mission-btn"
          data-testid="mission-run-phase"
          disabled={!canRun || props.phase.length === 0}
          onClick={() => props.onRunPhase(props.phase, props.dryRun, props.batchSize)}
        >
          运行本阶段
        </button>
        <button
          type="button"
          className="zh-mission-btn"
          data-testid="mission-run-all"
          disabled={!canRun}
          onClick={() => props.onRunAll(props.dryRun, props.batchSize)}
        >
          连跑全部
        </button>
        <button
          type="button"
          className="zh-mission-btn"
          data-testid="mission-approve"
          disabled={props.busy || props.pendingTaskId === null}
          onClick={props.onApprove}
        >
          批准待决
        </button>
        <button
          type="button"
          className="zh-mission-btn"
          data-testid="mission-report"
          disabled={props.busy || props.plan?.ok !== true}
          onClick={props.onReport}
        >
          生成报告
        </button>
        <button
          type="button"
          className="zh-mission-btn zh-mission-btn--danger"
          data-testid="mission-abort"
          disabled={!props.running}
          onClick={props.onAbort}
          title="中止当前任务（保留已完成的状态与工作区改动）"
        >
          中止运行
        </button>
      </div>
      {props.pendingTaskId !== null ? (
        <p className="zh-mission-note" data-testid="mission-pending">
          待批准：{props.pendingTaskId}
        </p>
      ) : null}
    </div>
  );
}

// ─── 阶段任务表 ──────────────────────────────────────────────────────────

function TaskSection(props: {
  plan: MissionPlanView;
  busy: boolean;
  dryRun: boolean;
  onRunTask(taskId: string, dryRun: boolean): void;
}): ReactNode {
  const doneIds = new Set(
    props.plan.tasks
      .filter((task) => task.status === 'done' || task.state?.status === 'passed')
      .map((task) => task.id),
  );
  return (
    <div className="zh-mission-tasks" data-testid="mission-tasks">
      {props.plan.phases.map((phase) => {
        const tasks = props.plan.tasks.filter((task) => task.phase === phase.id);
        return (
          <section key={phase.id} className="zh-mission-phase">
            <h5 className="zh-mission-phase-title">
              <span>
                {phase.id} · {phase.title}
              </span>
              <span className="zh-mission-phase-count">
                {phase.done}/{phase.total}
              </span>
            </h5>
            <ul className="zh-mission-task-list">
              {tasks.map((task) => (
                <TaskRow
                  key={task.id}
                  task={task}
                  doneIds={doneIds}
                  busy={props.busy}
                  dryRun={props.dryRun}
                  onRun={props.onRunTask}
                />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

function TaskRow(props: {
  task: MissionTaskView;
  doneIds: ReadonlySet<string>;
  busy: boolean;
  dryRun: boolean;
  onRun(taskId: string, dryRun: boolean): void;
}): ReactNode {
  const { task } = props;
  const done = task.status === 'done' || task.state?.status === 'passed';
  const depsReady = task.deps.every((dep) => props.doneIds.has(dep));
  const status = describeTask(task, depsReady);
  return (
    <li className="zh-mission-task" data-status={status.tone}>
      <button
        type="button"
        className="zh-mission-task-id"
        title={`执行 ${task.id}`}
        disabled={props.busy || done || !depsReady}
        onClick={() => props.onRun(task.id, props.dryRun)}
      >
        {task.id}
      </button>
      <span className="zh-mission-task-title">
        {task.deliverables.length > 0 ? task.deliverables.join(', ') : task.phaseTitle}
      </span>
      <span className="zh-mission-task-state">{status.label}</span>
      {task.acceptanceCommands.length > 0 ? (
        <code className="zh-mission-task-cmd" title={task.acceptanceCommands.join(' && ')}>
          {task.acceptanceCommands[0]}
        </code>
      ) : null}
    </li>
  );
}

function describeTask(task: MissionTaskView, depsReady: boolean): { label: string; tone: string } {
  if (task.status === 'done') return { label: '已完成', tone: 'done' };
  if (task.state !== null) {
    return {
      label: STATE_LABELS[task.state.status] ?? task.state.status,
      tone: task.state.status,
    };
  }
  return depsReady ? { label: '就绪', tone: 'ready' } : { label: '等待依赖', tone: 'waiting' };
}

// ─── 最近一次结果 ────────────────────────────────────────────────────────

function RunSummary(props: { run: MissionRunView | MissionBatchView }): ReactNode {
  const run = props.run;
  if ('taskId' in run) {
    return (
      <div className="zh-mission-result" data-testid="mission-last-run" data-final={run.final}>
        <header>
          <strong>{run.taskId}</strong>
          <span className="zh-mission-badge" data-final={run.final}>
            {run.final}
          </span>
          <span className="zh-mission-note">
            尝试 {run.attempts} 次{run.dryRun ? ' · 预演' : ''}
          </span>
        </header>
        {run.guard !== null ? (
          <p className="zh-mission-warn">
            门禁：{run.guard.summary}（{run.guard.codes.join(', ')}）
          </p>
        ) : null}
        {run.pendingDecision !== null ? (
          <p className="zh-mission-warn">
            待决：{run.pendingDecision.kind}
            {run.pendingDecision.phase !== undefined ? ` · 阶段 ${run.pendingDecision.phase}` : ''}
          </p>
        ) : null}
        {run.phaseGate !== null ? (
          <p className="zh-mission-note">
            阶段门禁 {run.phaseGate.phase}：{run.phaseGate.status}
            {run.phaseGate.failedCommands.length > 0
              ? ` · 失败 ${run.phaseGate.failedCommands.join(' | ')}`
              : ''}
          </p>
        ) : null}
        {run.state !== null ? (
          <p className="zh-mission-note">
            {run.state.usage.tokens} tok · ${run.state.usage.costUsd.toFixed(4)} ·{' '}
            {(run.state.usage.wallMs / 1000).toFixed(1)}s
          </p>
        ) : null}
      </div>
    );
  }
  return (
    <div className="zh-mission-result" data-testid="mission-last-batch" data-final={run.final}>
      <header>
        <strong>批次</strong>
        <span className="zh-mission-badge" data-final={run.final}>
          {run.final}
        </span>
        <span className="zh-mission-note">
          {run.status}
          {run.phase !== null ? ` · 阶段 ${run.phase}` : ' · 全部'}
        </span>
      </header>
      <ul className="zh-mission-batch-list">
        {run.tasks.map((task) => (
          <li key={task.taskId} data-final={task.final}>
            {task.taskId} → {task.final}
            {task.message !== null ? `（${task.message}）` : ''}
          </li>
        ))}
      </ul>
    </div>
  );
}

// ─── 持久化执行历史 ──────────────────────────────────────────────────────

const OUTCOME_LABELS: Record<string, string> = {
  running: '运行中',
  passed: '已通过',
  acceptance_failed: '验收失败',
  blocked: '已阻断',
  no_progress: '无进展',
  interrupted: '已中断',
  error: '错误',
};

function HistorySection(props: {
  history: MissionHistoryView | null;
  loading: boolean;
}): ReactNode {
  if (props.history === null) {
    return (
      <p className="zh-mission-empty" data-testid="mission-history-empty">
        {props.loading
          ? '正在读取持久化记录…'
          : '尚无历史记录；点击「刷新」读取 .shanhai/mission 下的状态与批次。'}
      </p>
    );
  }
  const history = props.history;
  return (
    <div className="zh-mission-history" data-testid="mission-history">
      <p className="zh-mission-note">
        状态目录 {history.stateDir} · 批次目录 {history.batchDir}
      </p>
      {history.tasks.length === 0 && history.batches.length === 0 ? (
        <p className="zh-mission-empty">还没有任何执行记录。</p>
      ) : null}
      {history.tasks.length > 0 ? (
        <section className="zh-mission-history-group">
          <h5 className="zh-mission-phase-title">
            <span>任务执行</span>
            <span className="zh-mission-phase-count">{history.tasks.length}</span>
          </h5>
          {history.tasks.map((task) => (
            <HistoryTaskCard key={task.taskId} task={task} />
          ))}
        </section>
      ) : null}
      {history.batches.length > 0 ? (
        <section className="zh-mission-history-group">
          <h5 className="zh-mission-phase-title">
            <span>批次</span>
            <span className="zh-mission-phase-count">{history.batches.length}</span>
          </h5>
          <BatchHistoryTable batches={history.batches} />
        </section>
      ) : null}
    </div>
  );
}

function HistoryTaskCard(props: { task: MissionHistoryTaskView }): ReactNode {
  const task = props.task;
  return (
    <article
      className="zh-mission-history-task"
      data-status={task.status}
      data-testid="mission-history-task"
    >
      <header className="zh-mission-history-head">
        <strong>{task.taskId}</strong>
        <span className="zh-mission-badge" data-final={task.status}>
          {STATE_LABELS[task.status] ?? task.status}
        </span>
        <time>{formatTime(task.updatedAt)}</time>
      </header>
      {task.pendingDecision !== null ? (
        <p className="zh-mission-warn">
          待决：{task.pendingDecision.kind}
          {task.pendingDecision.commands !== undefined
            ? ` · ${task.pendingDecision.commands.join(' | ')}`
            : ''}
        </p>
      ) : null}
      {task.evidenceDir !== null ? (
        <code className="zh-mission-history-evidence">证据：{task.evidenceDir}</code>
      ) : null}
      {task.attempts.length === 0 ? (
        <p className="zh-mission-empty">尚无 attempt 记录</p>
      ) : (
        <table className="zh-mission-history-attempts">
          <thead>
            <tr>
              <th>轮次</th>
              <th>结果</th>
              <th>验收</th>
              <th>tokens</th>
              <th>耗时</th>
              <th>失败命令</th>
            </tr>
          </thead>
          <tbody>
            {task.attempts.map((attempt) => (
              <tr key={attempt.attempt} data-outcome={attempt.outcome}>
                <td>#{attempt.attempt + 1}</td>
                <td>{OUTCOME_LABELS[attempt.outcome] ?? attempt.outcome}</td>
                <td>
                  {attempt.acceptanceOk === null ? '—' : attempt.acceptanceOk ? '通过' : '失败'}
                </td>
                <td>{attempt.tokens}</td>
                <td>{(attempt.wallMs / 1000).toFixed(1)}s</td>
                <td title={attempt.failedCommands.join(' | ')}>
                  {attempt.failedCommands.length > 0 ? attempt.failedCommands.join(' | ') : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </article>
  );
}

function BatchHistoryTable(props: { batches: readonly MissionHistoryBatchView[] }): ReactNode {
  return (
    <table className="zh-mission-history-batches">
      <thead>
        <tr>
          <th>批次</th>
          <th>状态</th>
          <th>范围</th>
          <th>并行</th>
          <th>开始</th>
          <th>任务</th>
        </tr>
      </thead>
      <tbody>
        {props.batches.map((batch) => (
          <tr key={batch.batchId} data-status={batch.status}>
            <td title={batch.batchId}>{shortId(batch.batchId)}</td>
            <td>{batch.status}</td>
            <td>{batch.phase ?? '全部'}</td>
            <td>{batch.parallel}</td>
            <td>{formatTime(batch.createdAt)}</td>
            <td title={batch.tasks.map((t) => `${t.taskId}:${t.final}`).join(' · ')}>
              {batch.tasks.length > 0
                ? batch.tasks.map((t) => `${t.taskId}:${t.final}`).join(' · ')
                : '—'}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function formatTime(value: string): string {
  if (value.length < 19) return value;
  return value.slice(0, 19).replace('T', ' ');
}

function shortId(value: string): string {
  return value.length > 12 ? `${value.slice(0, 6)}…${value.slice(-4)}` : value;
}

// ─── 报告 ────────────────────────────────────────────────────────────────

function ReportBlock(props: { report: MissionReportView }): ReactNode {
  return (
    <details className="zh-mission-report" data-testid="mission-report-block">
      <summary>
        报告 · {props.report.file} · {props.report.stats.done}/{props.report.stats.total}
      </summary>
      <pre className="zh-mission-report-body">{props.report.markdown}</pre>
    </details>
  );
}

// ─── 过程日志 ────────────────────────────────────────────────────────────

function EventSection(props: { events: readonly MissionEventView[]; onClear(): void }): ReactNode {
  const shown = props.events.slice(-60);
  return (
    <div className="zh-mission-events" data-testid="mission-events">
      <header className="zh-mission-events-head">
        <span>过程日志（{props.events.length}）</span>
        <button
          type="button"
          className="zh-mission-link"
          onClick={props.onClear}
          disabled={props.events.length === 0}
        >
          清空
        </button>
      </header>
      {shown.length === 0 ? (
        <p className="zh-mission-empty">暂无事件</p>
      ) : (
        <ol className="zh-mission-log">
          {shown.map((event) => (
            <li
              key={`${event.ts}-${event.kind}-${event.taskId ?? ''}-${summarizeData(event.data)}`}
              data-kind={event.kind}
            >
              <time>{event.ts.slice(11, 19)}</time>
              {event.taskId !== null ? <strong>[{event.taskId}]</strong> : null}
              <span>{event.kind}</span>
              <code>{summarizeData(event.data)}</code>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function summarizeData(data: Record<string, unknown>): string {
  try {
    const text = JSON.stringify(data);
    if (text === undefined) return '';
    return text.length > 120 ? `${text.slice(0, 117)}...` : text;
  } catch {
    return '';
  }
}
