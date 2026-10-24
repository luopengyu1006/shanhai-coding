// W2 mission 层：单任务执行原语
//   定位：把「选中一个可跑任务 → 生成任务书 → 判定验收 → 写流水」做成纯函数，
//         便于单测；真正的进程执行与 git 操作留在 CLI 的 mission-run。

import { hashText } from './spec-lock.ts';
import type { MissionBacklog, SpecTask } from './types.ts';

export interface CommandResult {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

export interface AcceptanceReport {
  ok: boolean;
  results: CommandResult[];
  failedCommands: string[];
  /** 失败指纹：命令 + 退出码 + 首行错误；成功时为空串 */
  signature: string;
}

export interface ChangelogEntry {
  taskId: string;
  /** YYYY-MM-DD */
  date: string;
  acceptance: string;
  result: string;
  note: string;
}

export type TaskSelection =
  | { ok: true; task: SpecTask }
  | {
      ok: false;
      code: 'E_MISSION_TASK_NOT_FOUND' | 'E_MISSION_DEPS_UNMET' | 'E_MISSION_TASK_ALREADY_DONE';
      message: string;
      blocking: string[];
    };

/** 选出可执行任务：存在、依赖已完成、自身未完成（force 可忽略最后一条） */
export function selectRunnableTask(
  backlog: MissionBacklog,
  taskId: string,
  opts: { force?: boolean } = {},
): TaskSelection {
  const byId = new Map(backlog.tasks.map((t) => [t.id, t]));
  const task = byId.get(taskId);
  if (task === undefined) {
    return {
      ok: false,
      code: 'E_MISSION_TASK_NOT_FOUND',
      message: `任务 ${taskId} 不在 backlog 中`,
      blocking: [],
    };
  }
  const blocking = task.deps.filter((dep) => byId.get(dep)?.status !== 'done');
  if (blocking.length > 0) {
    return {
      ok: false,
      code: 'E_MISSION_DEPS_UNMET',
      message: `任务 ${taskId} 的依赖尚未完成：${blocking.join(', ')}`,
      blocking,
    };
  }
  if (task.status === 'done' && opts.force !== true) {
    return {
      ok: false,
      code: 'E_MISSION_TASK_ALREADY_DONE',
      message: `任务 ${taskId} 已标记完成（如确需重跑请加 --force）`,
      blocking: [],
    };
  }
  return { ok: true, task };
}

export interface TaskBriefContext {
  specFile: string;
  specVersion: string;
  workspace: string;
}

/** 首次尝试的任务书：只描述当前任务，禁止提前实现后续阶段 */
export function buildTaskBrief(task: SpecTask, ctx: TaskBriefContext): string {
  const commands =
    task.acceptanceCommands.length > 0 ? task.acceptanceCommands : ['(未解析出命令)'];
  return [
    `你是 mission 执行者。本次只完成一个规格任务：${task.id}。`,
    '',
    '## 任务',
    `- ID: ${task.id}`,
    `- 阶段: ${task.phase} ${task.phaseTitle}`.trimEnd(),
    `- 交付: ${task.deliverables.length > 0 ? task.deliverables.join('、') : '(未声明)'}`,
    `- DoD 级别: ${task.dodLevel}`,
    `- 工作区: ${ctx.workspace}`,
    `- 规格: ${ctx.specFile} v${ctx.specVersion}`,
    '',
    '## 验收命令（必须全部退出码为 0）',
    ...commands.map((c, i) => `${i + 1}. \`${c}\``),
    '',
    '## 约束',
    '- 只实现本任务验收所需的最小改动；不做后续任务，不做无关重构。',
    '- 必须真实执行上面的验收命令，并确保每条退出码为 0。',
    '- 禁止修改规格文档、验收命令、测试断言来让验收通过。',
    '- 完成后调用 finish_run；summary 写清改了哪些文件、验收命令的真实结果。',
  ].join('\n');
}

/** 修复尝试的任务书：带上上一轮的失败证据，要求最小修复 */
export function buildRepairBrief(
  task: SpecTask,
  previous: AcceptanceReport,
  attempt: number,
): string {
  const failures = previous.results
    .filter((r) => r.exitCode !== 0 || r.timedOut)
    .map((r) => {
      const status = r.timedOut ? 'TIMEOUT' : `exit=${r.exitCode}`;
      const output = clip(firstNonEmpty(r.stderr, r.stdout), 1200);
      return [`### \`${r.command}\` (${status})`, '```', output, '```'].join('\n');
    });
  return [
    `修复尝试 #${attempt}：任务 ${task.id} 的验收未通过。`,
    '',
    '## 失败证据',
    ...failures,
    '',
    '## 要求',
    '- 只修复导致失败的最小原因；不要重写已通过的部分。',
    '- 逐条重跑验收命令，确保退出码为 0。',
    '- 禁止修改规格、验收命令或测试断言。',
  ].join('\n');
}

export function evaluateAcceptance(results: readonly CommandResult[]): AcceptanceReport {
  const failed = results.filter((r) => r.timedOut || r.exitCode !== 0);
  const ok = results.length > 0 && failed.length === 0;
  const signature = ok
    ? ''
    : hashText(
        failed
          .map(
            (r) =>
              `${r.command}|${r.timedOut ? 'timeout' : String(r.exitCode)}|${
                firstNonEmpty(r.stderr, r.stdout).split('\n')[0]?.trim() ?? ''
              }`,
          )
          .sort()
          .join(';'),
      );
  return {
    ok,
    results: [...results],
    failedCommands: failed.map((r) => r.command),
    signature,
  };
}

export function formatChangelogRow(entry: ChangelogEntry): string {
  const cells = [entry.taskId, entry.date, entry.acceptance, entry.result, entry.note].map(cell);
  return `| ${cells.join(' | ')} |`;
}

const CHANGELOG_HEADER = [
  '# Changelog',
  '',
  'Append one line per completed task: `T<ID> | <date> | <acceptance command> | <pass/fail> | <note>`',
  '',
  '| Task | Date | Acceptance | Result | Note |',
  '|---|---|---|---|---|',
  '',
].join('\n');

/** 追加一行任务流水；空文件自动补表头。已存在同任务历史行时保留（流水只追加） */
export function appendChangelogEntry(text: string, entry: ChangelogEntry): string {
  const base = text.trim().length === 0 ? CHANGELOG_HEADER : text;
  const withNewline = base.endsWith('\n') ? base : `${base}\n`;
  return `${withNewline}${formatChangelogRow(entry)}\n`;
}

/** `T<ID>: <summary>`，summary 取前三个交付物，避免超长提交标题 */
export function formatCommitMessage(task: SpecTask): string {
  const summary =
    task.deliverables.length > 0 ? task.deliverables.slice(0, 3).join('、') : 'mission task';
  const message = `${task.id}: ${summary}`;
  return message.length > 72 ? `${message.slice(0, 71)}…` : message;
}

/** 验收汇总文本（写 CHANGELOG 的 Acceptance 列） */
export function describeAcceptance(task: SpecTask): string {
  return task.acceptanceCommands.length > 0
    ? task.acceptanceCommands.join(' && ')
    : task.acceptanceRaw;
}

export function firstNonEmpty(a: string, b: string): string {
  if (a.trim().length > 0) return a;
  return b;
}

export function clip(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n…[truncated]`;
}

function cell(value: string): string {
  return value.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
}
