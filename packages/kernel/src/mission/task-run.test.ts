// W2 mission 层：单任务执行原语单测
//   覆盖：任务选择（未找到/依赖未完成/已完成/force）、任务书与修复书、
//        验收判定与失败指纹、CHANGELOG 追加、提交标题。

import { describe, expect, it } from 'vitest';
import {
  appendChangelogEntry,
  buildRepairBrief,
  buildTaskBrief,
  type CommandResult,
  describeAcceptance,
  evaluateAcceptance,
  formatCommitMessage,
  selectRunnableTask,
} from './task-run.ts';
import type { MissionBacklog, SpecTask } from './types.ts';

function makeTask(overrides: Partial<SpecTask> = {}): SpecTask {
  return {
    id: 'T0.1',
    phase: 'A',
    phaseTitle: '地基',
    deps: [],
    deliverablesRaw: '`pyproject.toml`、`errors.py`',
    deliverables: ['pyproject.toml', 'errors.py'],
    acceptanceRaw: '`uv sync` 后 `python -m demo --help`',
    acceptanceCommands: ['uv sync', 'python -m demo --help'],
    dodLevel: 'S',
    status: 'pending',
    specLine: 10,
    ...overrides,
  };
}

function makeBacklog(tasks: SpecTask[]): MissionBacklog {
  return {
    schemaVersion: '1',
    generatedAt: '2026-10-24T00:00:00.000Z',
    spec: { file: 'SPEC.md', version: '1.0', hash: 'h' },
    decisions: null,
    changelog: null,
    phases: [{ id: 'A', title: '地基', tasks: tasks.map((t) => t.id) }],
    tasks,
    scenarios: [],
    openQuestions: [],
    stats: { total: tasks.length, done: 0, pending: tasks.length, byPhase: { A: tasks.length } },
  };
}

function result(overrides: Partial<CommandResult> = {}): CommandResult {
  return {
    command: 'pytest tests/unit/test_a.py',
    exitCode: 0,
    stdout: '',
    stderr: '',
    durationMs: 12,
    timedOut: false,
    ...overrides,
  };
}

describe('selectRunnableTask', () => {
  const backlog = makeBacklog([
    makeTask({ id: 'T0.1' }),
    makeTask({ id: 'T0.2', deps: ['T0.1'] }),
    makeTask({ id: 'T0.3', status: 'done' }),
  ]);

  it('任务不存在 → E_MISSION_TASK_NOT_FOUND', () => {
    const r = selectRunnableTask(backlog, 'T9.9');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('E_MISSION_TASK_NOT_FOUND');
  });

  it('依赖未完成 → E_MISSION_DEPS_UNMET 并列出阻塞任务', () => {
    const r = selectRunnableTask(backlog, 'T0.2');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe('E_MISSION_DEPS_UNMET');
      expect(r.blocking).toEqual(['T0.1']);
    }
  });

  it('已完成任务默认拒绝，--force 放行', () => {
    const blocked = selectRunnableTask(backlog, 'T0.3');
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe('E_MISSION_TASK_ALREADY_DONE');

    const forced = selectRunnableTask(backlog, 'T0.3', { force: true });
    expect(forced.ok).toBe(true);
  });

  it('无依赖且未完成 → 可执行', () => {
    const r = selectRunnableTask(backlog, 'T0.1');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.task.id).toBe('T0.1');
  });
});

describe('任务书', () => {
  const task = makeTask();

  it('包含任务 ID、交付、验收命令与禁止改测试的约束', () => {
    const brief = buildTaskBrief(task, {
      specFile: 'SPEC.md',
      specVersion: '1.0',
      workspace: '/ws',
    });
    expect(brief).toContain('T0.1');
    expect(brief).toContain('pyproject.toml');
    expect(brief).toContain('`uv sync`');
    expect(brief).toContain('禁止修改规格文档、验收命令、测试断言');
  });

  it('修复书包含失败命令、退出码与输出片段', () => {
    const report = evaluateAcceptance([
      result({ exitCode: 2, stderr: 'AssertionError: expected 1 to be 2' }),
    ]);
    const brief = buildRepairBrief(task, report, 1);
    expect(brief).toContain('修复尝试 #1');
    expect(brief).toContain('pytest tests/unit/test_a.py');
    expect(brief).toContain('exit=2');
    expect(brief).toContain('AssertionError');
  });
});

describe('evaluateAcceptance', () => {
  it('全部退出码 0 → 通过，签名空', () => {
    const r = evaluateAcceptance([result(), result({ command: 'node x.js' })]);
    expect(r.ok).toBe(true);
    expect(r.failedCommands).toEqual([]);
    expect(r.signature).toBe('');
  });

  it('无验收命令 → 不通过（禁止空验收假装完成）', () => {
    const r = evaluateAcceptance([]);
    expect(r.ok).toBe(false);
    expect(r.signature).not.toBe('');
  });

  it('同一失败 → 指纹稳定；不同失败 → 指纹变化', () => {
    const a = evaluateAcceptance([result({ exitCode: 1, stderr: 'boom\nline2' })]);
    const b = evaluateAcceptance([result({ exitCode: 1, stderr: 'boom\ndifferent' })]);
    const c = evaluateAcceptance([result({ exitCode: 2, stderr: 'boom' })]);
    expect(a.signature).toBe(b.signature);
    expect(a.signature).not.toBe(c.signature);
  });

  it('超时算失败并标记 timedOut', () => {
    const r = evaluateAcceptance([result({ exitCode: 1, timedOut: true })]);
    expect(r.ok).toBe(false);
    expect(r.results[0]?.timedOut).toBe(true);
  });
});

describe('CHANGELOG 与提交标题', () => {
  it('空文件自动补表头并追加一行', () => {
    const out = appendChangelogEntry('', {
      taskId: 'T0.1',
      date: '2026-10-24',
      acceptance: 'uv sync && python -m demo --help',
      result: '通过（退出码 0）',
      note: 'mission auto',
    });
    expect(out).toContain('# Changelog');
    expect(out).toContain('| Task | Date | Acceptance | Result | Note |');
    expect(out).toContain('| T0.1 | 2026-10-24 |');
    expect(out.endsWith('\n')).toBe(true);
  });

  it('已有内容只追加，不改历史行', () => {
    const before =
      '# Changelog\n\n| Task | Date | Acceptance | Result | Note |\n|---|---|---|---|---|\n';
    const out = appendChangelogEntry(before, {
      taskId: 'T0.2',
      date: '2026-10-24',
      acceptance: 'pytest',
      result: '通过',
      note: 'n',
    });
    expect(out.startsWith(before)).toBe(true);
    expect(out.match(/\| T0\.2 \|/g)?.length).toBe(1);
  });

  it('单元格内的竖线与换行被转义', () => {
    const out = appendChangelogEntry('', {
      taskId: 'T0.3',
      date: '2026-10-24',
      acceptance: 'a | b',
      result: '通过\n退出码 0',
      note: 'note',
    });
    const row = out.split('\n').find((l) => l.startsWith('| T0.3'));
    expect(row).toBeDefined();
    expect(row).toContain('a \\| b');
    expect(row).not.toContain('\n');
  });

  it('describeAcceptance 优先使用解析出的命令', () => {
    expect(describeAcceptance(makeTask())).toBe('uv sync && python -m demo --help');
  });

  it('提交标题为 T<ID>: summary 且不超过 72 字符', () => {
    const msg = formatCommitMessage(makeTask());
    expect(msg.startsWith('T0.1: ')).toBe(true);
    expect(msg.length).toBeLessThanOrEqual(72);
  });
});
