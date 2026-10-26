// W6 mission 层：批量连跑与并行 worktree 合并测试

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { type MissionBatchInput, runMissionBatch } from './mission-batch.ts';
import type { MissionEvent } from './mission-events.ts';
import { runMissionReport } from './mission-report.ts';
import type { AgentRunRequest } from './mission-run.ts';

const execFileP = promisify(execFile);

const SPEC = [
  '# Demo 设计文档（v1.0 基线）',
  '',
  '## 3. 分层',
  '',
  '只有 L0 可以访问数据库。',
  '',
  '## 15. 任务 DAG（阶段制）',
  '',
  '### 阶段 A：地基',
  '',
  '| ID | 依赖 | 交付 | 验收命令 |',
  '|---|---|---|---|',
  '| T0.1 | — | `check.js` | `node check.js` |',
  '| T0.2 | T0.1 | `next.js` | `node check.js` |',
  '',
  '### 15.1 计数与提交',
  '',
  '总计 **2 个任务**（阶段 A 2）。',
].join('\n');

const SPEC_PARALLEL = [
  '# Demo 设计文档（v1.0 基线）',
  '',
  '## 3. 分层',
  '',
  '只有 L0 可以访问数据库。',
  '',
  '## 15. 任务 DAG（阶段制）',
  '',
  '### 阶段 A：地基',
  '',
  '| ID | 依赖 | 交付 | 验收命令 |',
  '|---|---|---|---|',
  "| T0.1 | — | `src1.txt` | `node -e \"process.exit(require('fs').existsSync('src1.txt')?0:1)\"` |",
  "| T0.2 | — | `src2.txt` | `node -e \"process.exit(require('fs').existsSync('src2.txt')?0:1)\"` |",
  '',
  '### 15.1 计数与提交',
  '',
  '总计 **2 个任务**（阶段 A 2）。',
].join('\n');

interface Env {
  specDir: string;
  workspace: string;
}

const tempDirs: string[] = [];

async function makeEnv(checkScript: string, specText: string = SPEC): Promise<Env> {
  const root = await mkdtemp(join(tmpdir(), 'shanhai-mission-batch-'));
  tempDirs.push(root);
  const specDir = join(root, 'spec');
  const workspace = join(root, 'workspace');
  await mkdir(specDir, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(join(specDir, 'AgentHub.md'), specText, 'utf8');
  await writeFile(join(workspace, 'check.js'), checkScript, 'utf8');
  return { specDir, workspace };
}

async function writeMissionConfig(env: Env, config: unknown): Promise<void> {
  await mkdir(join(env.specDir, '.shanhai', 'mission'), { recursive: true });
  await writeFile(
    join(env.specDir, '.shanhai', 'mission', 'config.json'),
    JSON.stringify(config),
    'utf8',
  );
}

const noopAgent = async () => ({ status: 'completed' as const, detail: 'ok' });

function batchInput(env: Env, overrides: Partial<MissionBatchInput> = {}): MissionBatchInput {
  return {
    cwd: env.specDir,
    specPath: null,
    decisionsPath: null,
    changelogPath: null,
    lockedSectionIds: ['3'],
    workspace: env.workspace,
    dataDir: join(env.specDir, '.shanhai', 'data'),
    dryRun: false,
    maxRepair: 0,
    timeoutSec: 30,
    commit: false,
    evidenceDir: null,
    force: false,
    model: null,
    frozenPaths: null,
    baselinePath: null,
    humanGate: null,
    budget: null,
    resume: false,
    fresh: false,
    runAgent: noopAgent,
    phase: null,
    all: true,
    maxTasks: 0,
    parallel: 1,
    ...overrides,
  };
}

async function initGit(workspace: string): Promise<void> {
  await execFileP('git', ['init', '-q'], { cwd: workspace, windowsHide: true });
  await execFileP('git', ['add', '-A'], { cwd: workspace, windowsHide: true });
  await execFileP(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init'],
    { cwd: workspace, windowsHide: true },
  );
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('mission batch · 串行连跑', () => {
  it('按 DAG 连续推进全部任务并写 CHANGELOG', async () => {
    const env = await makeEnv('process.exit(0)');

    const { report, exitCode } = await runMissionBatch(batchInput(env));

    expect(exitCode).toBe(0);
    expect(report.final).toBe('completed');
    expect(report.tasks.map((t) => [t.taskId, t.final])).toEqual([
      ['T0.1', 'passed'],
      ['T0.2', 'passed'],
    ]);
    const changelog = await readFile(join(env.specDir, 'CHANGELOG.md'), 'utf8');
    expect(changelog).toContain('| T0.1 |');
    expect(changelog).toContain('| T0.2 |');
    expect(report.state?.file).toBeDefined();
  });

  it('显式 evidence dir 时按任务隔离 result.json', async () => {
    const env = await makeEnv('process.exit(0)');

    await runMissionBatch(batchInput(env, { evidenceDir: 'evidence-batch' }));

    for (const taskId of ['T0.1', 'T0.2']) {
      const resultFile = join(env.specDir, 'evidence-batch', taskId, 'result.json');
      expect(existsSync(resultFile)).toBe(true);
      const payload = JSON.parse(await readFile(resultFile, 'utf8')) as { taskId: string };
      expect(payload.taskId).toBe(taskId);
    }
    // 不再写到批次根目录，避免任务间互相覆盖
    expect(existsSync(join(env.specDir, 'evidence-batch', 'result.json'))).toBe(false);
  });

  it('--max-tasks 限制推进数量', async () => {
    const env = await makeEnv('process.exit(0)');
    const { report, exitCode } = await runMissionBatch(batchInput(env, { maxTasks: 1 }));
    expect(exitCode).toBe(0);
    expect(report.status).toBe('max_tasks');
    expect(report.tasks).toHaveLength(1);
  });

  it('遇到人闸（阶段闭环）→ stopped / awaiting_human，退出码 3', async () => {
    const env = await makeEnv('process.exit(0)');
    await writeMissionConfig(env, { humanGate: true, phaseGates: { A: ['node check.js'] } });

    const { report, exitCode } = await runMissionBatch(batchInput(env));

    expect(exitCode).toBe(3);
    expect(report.final).toBe('stopped');
    expect(report.status).toBe('awaiting_human');
    expect(report.tasks.at(-1)?.final).toBe('awaiting_human');
  });

  it('dry-run 只给出第一批可执行任务，不落状态', async () => {
    const env = await makeEnv('process.exit(0)');
    const { report, exitCode } = await runMissionBatch(batchInput(env, { dryRun: true }));
    expect(exitCode).toBe(0);
    expect(report.final).toBe('dry_run');
    expect(report.tasks.map((t) => t.taskId)).toEqual(['T0.1']);
    expect(report.state).toBeNull();
  });
});

describe('mission batch · 过程事件与报告', () => {
  it('串行连跑发出批次事件并透传单任务事件', async () => {
    const env = await makeEnv('process.exit(0)');
    const events: MissionEvent[] = [];
    const { report, exitCode } = await runMissionBatch(
      batchInput(env, { onEvent: (event) => events.push(event) }),
    );

    expect(exitCode).toBe(0);
    expect(report.final).toBe('completed');
    const kinds = events.map((event) => event.kind);
    expect(kinds).toEqual(
      expect.arrayContaining([
        'mission.batch.started',
        'mission.batch.task',
        'mission.batch.finished',
        'mission.attempt.finished',
      ]),
    );
    const started = events.find((event) => event.kind === 'mission.batch.started');
    expect(started?.data['remaining']).toBe(2);
    const finished = events.find((event) => event.kind === 'mission.batch.finished');
    expect(finished?.data).toMatchObject({ status: 'completed', completed: 2, total: 2 });
    const taskEvents = events.filter((event) => event.kind === 'mission.batch.task');
    expect(taskEvents.map((event) => event.taskId)).toEqual(['T0.1', 'T0.2']);
  });

  it('报告包含批次区块与任务明细', async () => {
    const env = await makeEnv('process.exit(0)');
    await runMissionBatch(batchInput(env));

    const { report } = await runMissionReport({
      cwd: env.specDir,
      specPath: null,
      decisionsPath: null,
      changelogPath: null,
      lockedSectionIds: ['3'],
      workspace: env.workspace,
      outPath: null,
    });

    expect(report.markdown).toContain('## 批次');
    expect(report.markdown).toContain('| T0.1 |');
    expect(report.markdown).toContain('| T0.2 |');
  });
});

describe('mission batch · 并行 worktree', () => {
  it('两个互不依赖的任务并行执行、合并、复跑验收', async () => {
    const env = await makeEnv('process.exit(0)', SPEC_PARALLEL);
    await initGit(env.workspace);
    const runAgent = async (req: AgentRunRequest) => {
      const file = req.task.id === 'T0.1' ? 'src1.txt' : 'src2.txt';
      await writeFile(join(req.workspace, file), 'ok', 'utf8');
      return { status: 'completed' as const, detail: `wrote ${file}` };
    };

    const { report, exitCode } = await runMissionBatch(
      batchInput(env, { parallel: 2, humanGate: false, runAgent }),
    );

    expect(exitCode).toBe(0);
    expect(report.final).toBe('completed');
    expect(report.tasks.every((t) => t.final === 'passed')).toBe(true);
    // 合并后主工作区同时拥有两个交付物与两条 CHANGELOG
    expect(await readFile(join(env.workspace, 'src1.txt'), 'utf8')).toBe('ok');
    expect(await readFile(join(env.workspace, 'src2.txt'), 'utf8')).toBe('ok');
    const changelog = await readFile(join(env.workspace, 'CHANGELOG.md'), 'utf8');
    expect(changelog).toContain('| T0.1 |');
    expect(changelog).toContain('| T0.2 |');
    // 成功合并后 worktree 已清理
    expect(report.tasks.every((t) => t.worktree === null)).toBe(true);
  });

  it('并行子任务伪造 CHANGELOG → 任务 blocked，主台账不受影响', async () => {
    const env = await makeEnv('process.exit(0)', SPEC_PARALLEL);
    await writeFile(join(env.workspace, 'CHANGELOG.md'), '# Changelog\n', 'utf8');
    await initGit(env.workspace);
    const runAgent = async (req: AgentRunRequest) => {
      await writeFile(join(req.workspace, 'src1.txt'), 'ok', 'utf8');
      await writeFile(join(req.workspace, 'CHANGELOG.md'), '| T9.9 | forged |\n', 'utf8');
      return { status: 'completed' as const, detail: 'forged ledger' };
    };

    const { report, exitCode } = await runMissionBatch(
      batchInput(env, { parallel: 2, humanGate: false, runAgent }),
    );

    expect(exitCode).toBe(1);
    expect(report.status).toBe('blocked');
    const main = await readFile(join(env.workspace, 'CHANGELOG.md'), 'utf8');
    expect(main).not.toContain('T9.9');
  });

  it('非 git 仓库 → E_MISSION_PARALLEL_REQUIRES_GIT', async () => {
    const env = await makeEnv('process.exit(0)', SPEC_PARALLEL);
    await expect(
      runMissionBatch(batchInput(env, { parallel: 2, humanGate: false })),
    ).rejects.toMatchObject({ code: 'E_MISSION_PARALLEL_REQUIRES_GIT' });
  });

  it('并行 + humanGate=on → E_MISSION_PARALLEL_GATE_CONFLICT', async () => {
    const env = await makeEnv('process.exit(0)', SPEC_PARALLEL);
    await initGit(env.workspace);
    await expect(
      runMissionBatch(batchInput(env, { parallel: 2, humanGate: true })),
    ).rejects.toMatchObject({ code: 'E_MISSION_PARALLEL_GATE_CONFLICT' });
  });
});
