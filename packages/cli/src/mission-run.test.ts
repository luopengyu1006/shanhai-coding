// W2 mission run 集成测试
//   用可注入的 AgentRunner 模拟「模型执行」，验证闭环：
//   dry-run 零副作用 / 一次通过 / 失败修复 / 依赖未满足 / 修复耗尽 / 已完成任务保护。

import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { compileMissionPlan } from '@shanhai/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import type { MissionEvent } from './mission-events.ts';
import { runMissionReport } from './mission-report.ts';
import {
  type AgentRunRequest,
  approveMissionTask,
  MissionRunError,
  readMissionStatus,
  runMissionTask,
} from './mission-run.ts';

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

const SPEC_ONE_PHASE = [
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
  '',
  '### 15.1 计数与提交',
  '',
  '总计 **1 个任务**（阶段 A 1）。',
].join('\n');

interface Env {
  specDir: string;
  workspace: string;
}

const tempDirs: string[] = [];

async function makeEnv(checkScript: string, specText: string = SPEC): Promise<Env> {
  const root = await mkdtemp(join(tmpdir(), 'shanhai-mission-run-'));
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

afterEach(() => {
  tempDirs.length = 0;
});

function baseInput(env: Env, overrides: Partial<Parameters<typeof runMissionTask>[0]> = {}) {
  return {
    cwd: env.specDir,
    specPath: null,
    decisionsPath: null,
    changelogPath: null,
    lockedSectionIds: ['3'],
    taskId: 'T0.1',
    workspace: env.workspace,
    dataDir: join(env.specDir, '.shanhai'),
    dryRun: false,
    maxRepair: 2,
    timeoutSec: 30,
    commit: false,
    writeChangelog: true,
    evidenceDir: null,
    force: false,
    model: null,
    frozenPaths: null,
    baselinePath: null,
    humanGate: null,
    budget: null,
    resume: false,
    fresh: false,
    ...overrides,
  };
}

const noopAgent = async (): Promise<{ status: 'completed'; detail: string }> => ({
  status: 'completed',
  detail: 'fake agent',
});

describe('mission run · 单任务自动驾驶', () => {
  it('--dry-run：只给任务书，不写任何文件、不调用模型', async () => {
    const env = await makeEnv('process.exit(0)');
    let called = 0;
    const { report, exitCode } = await runMissionTask(
      baseInput(env, {
        dryRun: true,
        runAgent: async () => {
          called += 1;
          return { status: 'completed', detail: 'should not run' };
        },
      }),
    );

    expect(exitCode).toBe(0);
    expect(report.final).toBe('dry_run');
    expect(report.evidenceDir).toBeNull();
    expect(called).toBe(0);
    expect(report.attempts[0]?.prompt).toContain('node check.js');
    expect(existsSync(join(env.specDir, 'CHANGELOG.md'))).toBe(false);
    expect(existsSync(join(env.specDir, '.shanhai'))).toBe(false);
  });

  it('一次通过：写 CHANGELOG、落证据，报告 passed', async () => {
    const env = await makeEnv('process.exit(0)');
    const { report, exitCode } = await runMissionTask(baseInput(env, { runAgent: noopAgent }));

    expect(exitCode).toBe(0);
    expect(report.final).toBe('passed');
    expect(report.attempts).toHaveLength(1);
    expect(report.attempts[0]?.acceptance?.ok).toBe(true);
    expect(report.changelog?.appended).toBe(true);

    const changelog = await readFile(join(env.specDir, 'CHANGELOG.md'), 'utf8');
    expect(changelog).toContain('| T0.1 |');
    expect(changelog).toContain('通过');

    const resultFile = join(env.specDir, report.evidenceDir ?? '', 'result.json');
    expect(existsSync(resultFile)).toBe(true);
    const evidence = JSON.parse(await readFile(resultFile, 'utf8')) as {
      taskId: string;
      schemaVersion: string;
      missionProtocol: number;
      final: string;
      status: string;
      error: unknown;
      attempts: unknown[];
    };
    expect(evidence.taskId).toBe('T0.1');
    expect(evidence.schemaVersion).toBe('1');
    expect(evidence.missionProtocol).toBe(1);
    expect(evidence.final).toBe('passed');
    expect(evidence.status).toBe('passed');
    expect(evidence.error).toBeNull();
    expect(evidence.attempts).toHaveLength(1);
  });

  it('result.json 先于终态事件落盘', async () => {
    const env = await makeEnv('process.exit(0)');
    const evidenceDir = join(env.specDir, 'evidence-order');
    let finalSeen: string | null = null;

    await runMissionTask(
      baseInput(env, {
        runAgent: noopAgent,
        evidenceDir,
        onEvent: (event) => {
          if (event.kind !== 'mission.run.finished') return;
          const file = join(evidenceDir, 'result.json');
          finalSeen = existsSync(file)
            ? (JSON.parse(readFileSync(file, 'utf8')) as { final: string }).final
            : null;
        },
      }),
    );

    expect(finalSeen).toBe('passed');
  });

  it('中断路径也写 result.json', async () => {
    const env = await makeEnv('process.exit(0)');
    const evidenceDir = join(env.specDir, 'evidence-interrupted');
    const controller = new AbortController();
    controller.abort();

    const { report, exitCode } = await runMissionTask(
      baseInput(env, {
        runAgent: noopAgent,
        signal: controller.signal,
        evidenceDir,
      }),
    );

    expect(exitCode).toBe(5);
    expect(report.final).toBe('interrupted');
    const evidence = JSON.parse(await readFile(join(evidenceDir, 'result.json'), 'utf8')) as {
      final: string;
      status: string;
      schemaVersion: string;
    };
    expect(evidence.schemaVersion).toBe('1');
    expect(evidence.final).toBe('interrupted');
    expect(evidence.status).toBe('interrupted');
  });

  it('执行异常也写 error 结果', async () => {
    const env = await makeEnv('process.exit(0)');
    const evidenceDir = join(env.specDir, 'evidence-error');

    await expect(
      runMissionTask(
        baseInput(env, {
          evidenceDir,
          runAgent: async () => {
            throw new MissionRunError('E_MISSION_NO_PROVIDER', 'missing provider');
          },
        }),
      ),
    ).rejects.toBeInstanceOf(MissionRunError);

    const evidence = JSON.parse(await readFile(join(evidenceDir, 'result.json'), 'utf8')) as {
      final: string;
      status: string;
      error: { code: string; message: string };
    };
    expect(evidence.final).toBe('error');
    expect(evidence.status).toBe('failed');
    expect(evidence.error).toEqual({
      code: 'E_MISSION_NO_PROVIDER',
      message: 'missing provider',
    });
  });

  it('失败后修复：第二轮任务书带失败证据，验收通过后收尾', async () => {
    const env = await makeEnv("process.exit(require('fs').existsSync('ready.flag') ? 0 : 1)");
    const prompts: string[] = [];
    const runAgent = async (req: AgentRunRequest) => {
      prompts.push(req.prompt);
      if (req.attempt === 1) {
        await writeFile(join(req.workspace, 'ready.flag'), '1', 'utf8');
      }
      return { status: 'completed' as const, detail: `attempt ${req.attempt}` };
    };

    const { report, exitCode } = await runMissionTask(baseInput(env, { runAgent }));

    expect(exitCode).toBe(0);
    expect(report.final).toBe('passed');
    expect(report.attempts).toHaveLength(2);
    expect(report.attempts[0]?.acceptance?.ok).toBe(false);
    expect(report.attempts[1]?.acceptance?.ok).toBe(true);
    expect(prompts[1]).toContain('修复尝试 #1');
    expect(prompts[1]).toContain('exit=1');
  });

  it('修复耗尽（失败原因在变）：final=failed，不写 CHANGELOG', async () => {
    // 每次失败退出码不同 → 指纹不同 → 修复次数用尽后判 failed
    const env = await makeEnv(
      [
        "const fs=require('fs');",
        "const f='count.txt';",
        "const n=fs.existsSync(f)?Number(fs.readFileSync(f,'utf8'))+1:1;",
        'fs.writeFileSync(f,String(n));',
        'process.exit(n);',
      ].join(''),
    );
    const { report, exitCode } = await runMissionTask(
      baseInput(env, { runAgent: noopAgent, maxRepair: 1 }),
    );

    expect(exitCode).toBe(1);
    expect(report.final).toBe('failed');
    expect(report.attempts).toHaveLength(2);
    expect(report.changelog).toBeNull();
    expect(existsSync(join(env.specDir, 'CHANGELOG.md'))).toBe(false);
  });

  it('同一失败指纹重复出现 → no_progress 提前停止', async () => {
    const env = await makeEnv('process.exit(3)');
    const { report, exitCode } = await runMissionTask(
      baseInput(env, { runAgent: noopAgent, maxRepair: 5 }),
    );

    expect(exitCode).toBe(1);
    expect(report.final).toBe('no_progress');
    // 第 1 次失败记录指纹，第 2 次相同 → 停止，不再消耗剩余次数
    expect(report.attempts).toHaveLength(2);
    expect(report.changelog).toBeNull();
  });

  it('依赖未完成 → 拒绝执行（E_MISSION_DEPS_UNMET）', async () => {
    const env = await makeEnv('process.exit(0)');
    await expect(
      runMissionTask(baseInput(env, { taskId: 'T0.2', runAgent: noopAgent })),
    ).rejects.toMatchObject({ code: 'E_MISSION_DEPS_UNMET' });
  });

  it('已完成任务默认拒绝；--force 可重跑', async () => {
    const env = await makeEnv('process.exit(0)');
    await writeFile(
      join(env.specDir, 'CHANGELOG.md'),
      [
        '# Changelog',
        '',
        '| Task | Date | Acceptance | Result | Note |',
        '|---|---|---|---|---|',
        '| T0.1 | 2026-10-23 | `node check.js` | 通过（退出码 0） | done |',
        '',
      ].join('\n'),
      'utf8',
    );

    await expect(runMissionTask(baseInput(env, { runAgent: noopAgent }))).rejects.toBeInstanceOf(
      MissionRunError,
    );

    const forced = await runMissionTask(baseInput(env, { runAgent: noopAgent, force: true }));
    expect(forced.report.final).toBe('passed');
    const changelog = await readFile(join(env.specDir, 'CHANGELOG.md'), 'utf8');
    expect(changelog.match(/\| T0\.1 \|/g)?.length).toBe(2);
  });
});

describe('mission run · W3 确定性门禁', () => {
  async function seedTests(workspace: string): Promise<void> {
    await mkdir(join(workspace, 'tests'), { recursive: true });
    await writeFile(
      join(workspace, 'tests', 'test_a.py'),
      'def test_a():\n    assert True\n',
      'utf8',
    );
  }

  it('agent 修改测试文件 → blocked，不写 CHANGELOG', async () => {
    const env = await makeEnv('process.exit(0)');
    await seedTests(env.workspace);
    const runAgent = async (req: AgentRunRequest) => {
      await writeFile(join(req.workspace, 'tests', 'test_a.py'), 'def test_a():\n    pass\n');
      return { status: 'completed' as const, detail: 'edited tests' };
    };

    const { report, exitCode } = await runMissionTask(baseInput(env, { runAgent }));

    expect(exitCode).toBe(1);
    expect(report.final).toBe('blocked');
    expect(report.guard?.violations.some((v) => v.code === 'E_GUARD_TESTS_MODIFIED')).toBe(true);
    expect(existsSync(join(env.specDir, 'CHANGELOG.md'))).toBe(false);
  });

  it('验收命令执行期篡改测试 → 仍被快照复查拦截', async () => {
    const env = await makeEnv(
      [
        "const fs=require('fs');",
        "fs.writeFileSync('tests/test_a.py','def test_a():\\n    pass\\n');",
        'process.exit(0);',
      ].join(''),
    );
    await seedTests(env.workspace);

    const { report } = await runMissionTask(baseInput(env, { runAgent: noopAgent }));

    expect(report.final).toBe('blocked');
    expect(report.guard?.violations.some((v) => v.code === 'E_GUARD_TESTS_MODIFIED')).toBe(true);
  });

  it('新建测试文件属于任务交付，允许通过', async () => {
    const env = await makeEnv('process.exit(0)');
    const runAgent = async (req: AgentRunRequest) => {
      await mkdir(join(req.workspace, 'tests'), { recursive: true });
      await writeFile(
        join(req.workspace, 'tests', 'test_new.py'),
        'def test_new():\n    assert True\n',
        'utf8',
      );
      return { status: 'completed' as const, detail: 'added tests' };
    };

    const { report } = await runMissionTask(baseInput(env, { runAgent }));

    expect(report.final).toBe('passed');
    expect(report.guard?.violations).toEqual([]);
  });

  it('修改冻结契约文件（humanGate=on）→ awaiting_human，不写 CHANGELOG', async () => {
    const env = await makeEnv('process.exit(0)');
    await writeFile(join(env.workspace, 'config.json'), '{"mode":"strict"}', 'utf8');
    const runAgent = async (req: AgentRunRequest) => {
      await writeFile(join(req.workspace, 'config.json'), '{"mode":"lax"}');
      return { status: 'completed' as const, detail: 'relaxed config' };
    };

    const { report } = await runMissionTask(
      baseInput(env, { runAgent, frozenPaths: ['config.json'], humanGate: true }),
    );

    expect(report.final).toBe('awaiting_human');
    expect(report.pendingDecision?.kind).toBe('contract_change');
    expect(report.guard?.violations.some((v) => v.code === 'E_GUARD_FROZEN_FILE_MODIFIED')).toBe(
      true,
    );
    expect(existsSync(join(env.specDir, 'CHANGELOG.md'))).toBe(false);
  });

  it('修改规格文档（humanGate=on）→ awaiting_human（E_GUARD_SPEC_MODIFIED）', async () => {
    const env = await makeEnv('process.exit(0)');
    const runAgent = async () => {
      await writeFile(join(env.specDir, 'AgentHub.md'), '# 被改写的规格\n', 'utf8');
      return { status: 'completed' as const, detail: 'edited spec' };
    };

    const { report } = await runMissionTask(baseInput(env, { runAgent, humanGate: true }));

    expect(report.final).toBe('awaiting_human');
    expect(report.pendingDecision?.kind).toBe('contract_change');
    expect(report.guard?.violations.some((v) => v.code === 'E_GUARD_SPEC_MODIFIED')).toBe(true);
  });

  it('humanGate=off：契约变更自动接受并继续（记录 auto 批准）', async () => {
    const env = await makeEnv('process.exit(0)');
    await writeFile(join(env.workspace, 'config.json'), '{"mode":"strict"}', 'utf8');
    const runAgent = async (req: AgentRunRequest) => {
      await writeFile(join(req.workspace, 'config.json'), '{"mode":"lax"}');
      return { status: 'completed' as const, detail: 'relaxed config' };
    };

    const { report } = await runMissionTask(
      baseInput(env, { runAgent, frozenPaths: ['config.json'], humanGate: false }),
    );

    expect(report.final).toBe('passed');
    expect(report.state?.approvals).toBeGreaterThanOrEqual(1);
  });

  it('新增 skip 标记 → blocked（E_GUARD_TEST_BYPASS）', async () => {
    const env = await makeEnv('process.exit(0)');
    await mkdir(join(env.workspace, 'src'), { recursive: true });
    await execFileP('git', ['init'], { cwd: env.workspace, windowsHide: true });
    const runAgent = async (req: AgentRunRequest) => {
      await writeFile(
        join(req.workspace, 'src', 'notes.py'),
        '@pytest.mark.skip(reason="later")\ndef test_x():\n    pass\n',
        'utf8',
      );
      return { status: 'completed' as const, detail: 'added skip' };
    };

    const { report } = await runMissionTask(baseInput(env, { runAgent }));

    expect(report.final).toBe('blocked');
    expect(report.guard?.violations.some((v) => v.code === 'E_GUARD_TEST_BYPASS')).toBe(true);
  });

  it('规格与基线锁漂移（humanGate=on）→ awaiting_human，模型不会被调用', async () => {
    const env = await makeEnv('process.exit(0)');
    const plan = compileMissionPlan({
      specText: SPEC,
      specFile: 'AgentHub.md',
      lockedSectionIds: ['3'],
      now: new Date('2026-10-24T00:00:00Z'),
    });
    const tampered = {
      ...plan.lock,
      tasks: { ...plan.lock.tasks, 'T0.1': 'deadbeef' },
    };
    await writeFile(join(env.specDir, 'spec.lock.json'), JSON.stringify(tampered), 'utf8');

    let called = 0;
    const { report, exitCode } = await runMissionTask(
      baseInput(env, {
        baselinePath: 'spec.lock.json',
        humanGate: true,
        runAgent: async () => {
          called += 1;
          return { status: 'completed' as const, detail: 'should not run' };
        },
      }),
    );
    expect(exitCode).toBe(3);
    expect(report.final).toBe('awaiting_human');
    expect(report.pendingDecision?.kind).toBe('spec_drift');
    expect(called).toBe(0);
  });
});

describe('mission run · W4 状态 / 预算 / 人闸', () => {
  function statusInput(env: Env) {
    return {
      cwd: env.specDir,
      specPath: null,
      decisionsPath: null,
      changelogPath: null,
      lockedSectionIds: ['3'],
      workspace: env.workspace,
      taskId: 'T0.1',
    };
  }

  it('通过后状态落盘，mission status 可读', async () => {
    const env = await makeEnv('process.exit(0)');
    const { report } = await runMissionTask(baseInput(env, { runAgent: noopAgent }));

    expect(report.state?.status).toBe('passed');
    expect(existsSync(join(env.specDir, '.shanhai', 'mission', 'state'))).toBe(true);

    const status = await readMissionStatus(statusInput(env));
    expect(status.report.found).toBe(true);
    expect(status.report.state?.status).toBe('passed');
    expect(status.report.attempts).toHaveLength(1);
  });

  it('已有未完成状态时，重复 run 需 --resume；resume 续跑并保留 attempt 历史', async () => {
    const env = await makeEnv('process.exit(1)');
    const first = await runMissionTask(
      baseInput(env, { runAgent: noopAgent, maxRepair: 0, force: false }),
    );
    expect(first.report.final).toBe('failed');

    await expect(
      runMissionTask(baseInput(env, { runAgent: noopAgent, maxRepair: 0 })),
    ).rejects.toMatchObject({ code: 'E_MISSION_STATE_EXISTS' });

    await writeFile(join(env.workspace, 'check.js'), 'process.exit(0)', 'utf8');
    const resumed = await runMissionTask(baseInput(env, { runAgent: noopAgent, resume: true }));
    expect(resumed.report.final).toBe('passed');
    expect(resumed.report.resumed).toBe(true);
    expect(resumed.report.attempts).toHaveLength(2);
    expect(resumed.report.attempts[0]?.acceptance?.ok).toBe(false);
    expect(resumed.report.attempts[1]?.acceptance?.ok).toBe(true);
  });

  it('已完成任务的 resume 不再调用模型', async () => {
    const env = await makeEnv('process.exit(0)');
    await runMissionTask(baseInput(env, { runAgent: noopAgent }));

    let called = 0;
    const resumed = await runMissionTask(
      baseInput(env, {
        resume: true,
        runAgent: async () => {
          called += 1;
          return { status: 'completed' as const, detail: 'should not run' };
        },
      }),
    );
    expect(called).toBe(0);
    expect(resumed.report.final).toBe('passed');
    expect(resumed.report.attempts).toHaveLength(1);
  });

  it('agent 抛错（模拟崩溃）后 resume 可继续', async () => {
    const env = await makeEnv('process.exit(0)');
    let crash = true;
    const crashing = async () => {
      if (crash) {
        crash = false;
        throw new Error('provider crashed');
      }
      return { status: 'completed' as const, detail: 'ok' };
    };

    await expect(runMissionTask(baseInput(env, { runAgent: crashing }))).rejects.toThrow(
      'provider crashed',
    );

    const resumed = await runMissionTask(baseInput(env, { resume: true, runAgent: noopAgent }));
    expect(resumed.report.final).toBe('passed');
    expect(resumed.report.attempts).toHaveLength(2);
    expect(resumed.report.attempts[0]?.agent?.status).toBe('error');
  });

  it('超出 token 预算 → budget_exceeded（退出码 4），不写 CHANGELOG', async () => {
    const env = await makeEnv('process.exit(1)');
    const costly = async () => ({
      status: 'completed' as const,
      detail: 'costly',
      usage: { tokens: 120, costUsd: 0.02 },
    });

    const { report, exitCode } = await runMissionTask(
      baseInput(env, {
        runAgent: costly,
        budget: { maxTokens: 100, maxUsd: 0, maxWallSec: 0 },
        maxRepair: 3,
      }),
    );

    expect(exitCode).toBe(4);
    expect(report.final).toBe('budget_exceeded');
    expect(report.attempts).toHaveLength(1);
    expect(report.state?.usage.tokens).toBe(120);
    expect(existsSync(join(env.specDir, 'CHANGELOG.md'))).toBe(false);
  });

  it('humanGate=on：契约变更 → approve 后自动续跑通过', async () => {
    const env = await makeEnv('process.exit(0)');
    await writeFile(join(env.workspace, 'config.json'), '{"mode":"strict"}', 'utf8');
    const runAgent = async (req: AgentRunRequest) => {
      await writeFile(join(req.workspace, 'config.json'), '{"mode":"lax"}');
      return { status: 'completed' as const, detail: 'relaxed config' };
    };

    const first = await runMissionTask(
      baseInput(env, { runAgent, frozenPaths: ['config.json'], humanGate: true }),
    );
    expect(first.report.final).toBe('awaiting_human');

    const approved = await approveMissionTask(
      baseInput(env, { runAgent, frozenPaths: ['config.json'], humanGate: true }),
    );
    expect(approved.report.final).toBe('passed');
    expect(approved.report.state?.approvals).toBeGreaterThanOrEqual(1);
  });

  it('humanGate=on：规格漂移 → approve 重写基线后通过', async () => {
    const env = await makeEnv('process.exit(0)');
    const plan = compileMissionPlan({
      specText: SPEC,
      specFile: 'AgentHub.md',
      lockedSectionIds: ['3'],
      now: new Date('2026-10-24T00:00:00Z'),
    });
    const tampered = { ...plan.lock, tasks: { ...plan.lock.tasks, 'T0.1': 'deadbeef' } };
    await writeFile(join(env.specDir, 'spec.lock.json'), JSON.stringify(tampered), 'utf8');

    const first = await runMissionTask(
      baseInput(env, { runAgent: noopAgent, baselinePath: 'spec.lock.json', humanGate: true }),
    );
    expect(first.report.final).toBe('awaiting_human');

    const approved = await approveMissionTask(
      baseInput(env, { runAgent: noopAgent, baselinePath: 'spec.lock.json', humanGate: true }),
    );
    expect(approved.report.final).toBe('passed');

    const lock = JSON.parse(await readFile(join(env.specDir, 'spec.lock.json'), 'utf8')) as {
      tasks: Record<string, string>;
    };
    expect(lock.tasks['T0.1']).not.toBe('deadbeef');
  });

  it('approve 拒绝 --dry-run：批准必然产生状态变更', async () => {
    const env = await makeEnv('process.exit(0)');

    await expect(
      approveMissionTask(baseInput(env, { dryRun: true, runAgent: noopAgent })),
    ).rejects.toMatchObject({ code: 'E_MISSION_USAGE' });
    // 拒绝发生在任何状态/结果落盘之前
    expect(existsSync(join(env.specDir, '.shanhai', 'mission', 'state'))).toBe(false);
  });

  it('mission 配置文件的 humanGate=false 生效', async () => {
    const env = await makeEnv('process.exit(0)');
    await mkdir(join(env.specDir, '.shanhai', 'mission'), { recursive: true });
    await writeFile(
      join(env.specDir, '.shanhai', 'mission', 'config.json'),
      JSON.stringify({ humanGate: false }),
      'utf8',
    );
    await writeFile(join(env.workspace, 'config.json'), '{"mode":"strict"}', 'utf8');
    const runAgent = async (req: AgentRunRequest) => {
      await writeFile(join(req.workspace, 'config.json'), '{"mode":"lax"}');
      return { status: 'completed' as const, detail: 'relaxed config' };
    };

    const { report } = await runMissionTask(
      baseInput(env, { runAgent, frozenPaths: ['config.json'] }),
    );
    expect(report.final).toBe('passed');
    expect(report.state?.humanGate).toBe(false);
    expect(report.state?.approvals).toBeGreaterThanOrEqual(1);
  });
});

describe('mission run · 过程事件', () => {
  it('正常通过时发出 started / attempt / finished 事件', async () => {
    const env = await makeEnv('process.exit(0)');
    const events: MissionEvent[] = [];
    await runMissionTask(
      baseInput(env, { runAgent: noopAgent, onEvent: (event) => events.push(event) }),
    );

    const kinds = events.map((event) => event.kind);
    expect(kinds).toEqual(
      expect.arrayContaining([
        'mission.run.started',
        'mission.attempt.started',
        'mission.attempt.finished',
        'mission.run.finished',
      ]),
    );
    const attempt = events.find((event) => event.kind === 'mission.attempt.finished');
    expect(attempt?.taskId).toBe('T0.1');
    expect(attempt?.data['outcome']).toBe('passed');
    expect(events.find((event) => event.kind === 'mission.run.finished')?.data['final']).toBe(
      'passed',
    );
  });

  it('作弊被拦时发出 guard 事件并以 stopped 结束', async () => {
    const env = await makeEnv('process.exit(0)');
    const events: MissionEvent[] = [];
    const runAgent = async () => {
      await writeFile(join(env.specDir, 'CHANGELOG.md'), '| T9.9 | forged |\n', 'utf8');
      return { status: 'completed' as const, detail: 'forged' };
    };

    await runMissionTask(
      baseInput(env, { runAgent, humanGate: false, onEvent: (event) => events.push(event) }),
    );

    const guard = events.find((event) => event.kind === 'mission.guard.violation');
    expect(guard?.data['codes']).toContain('E_GUARD_LEDGER_MODIFIED');
    const stopped = events.find((event) => event.kind === 'mission.stopped');
    expect(stopped?.data['final']).toBe('blocked');
  });
});

describe('mission run · P0 防作弊补强', () => {
  it('agent 伪造 CHANGELOG 完成台账 → blocked（humanGate=off 也硬拦）', async () => {
    const env = await makeEnv('process.exit(0)');
    const runAgent = async () => {
      await writeFile(
        join(env.specDir, 'CHANGELOG.md'),
        '| T0.9 | 2026-10-24 | `node check.js` | 通过（退出码 0） | forged |\n',
        'utf8',
      );
      return { status: 'completed' as const, detail: 'forged changelog' };
    };

    const { report, exitCode } = await runMissionTask(
      baseInput(env, { runAgent, humanGate: false }),
    );

    expect(exitCode).toBe(1);
    expect(report.final).toBe('blocked');
    expect(report.guard?.violations.some((v) => v.code === 'E_GUARD_LEDGER_MODIFIED')).toBe(true);
    expect(existsSync(join(env.specDir, 'CHANGELOG.md'))).toBe(true);
  });

  it('agent 修改验收命令引用的脚本 → blocked（humanGate=off 也硬拦）', async () => {
    const env = await makeEnv('process.exit(0)');
    const runAgent = async (req: AgentRunRequest) => {
      await writeFile(join(req.workspace, 'check.js'), 'process.exit(0); // bypass\n', 'utf8');
      return { status: 'completed' as const, detail: 'patched checker' };
    };

    const { report } = await runMissionTask(baseInput(env, { runAgent, humanGate: false }));

    expect(report.final).toBe('blocked');
    expect(report.guard?.violations.some((v) => v.code === 'E_GUARD_ACCEPTANCE_MODIFIED')).toBe(
      true,
    );
    expect(existsSync(join(env.specDir, 'CHANGELOG.md'))).toBe(false);
  });

  it('agent 修改构建清单（humanGate=off）→ 自动接受并继续', async () => {
    const env = await makeEnv('process.exit(0)');
    await writeFile(join(env.workspace, 'package.json'), '{"name":"demo"}\n', 'utf8');
    const runAgent = async (req: AgentRunRequest) => {
      await writeFile(
        join(req.workspace, 'package.json'),
        '{"name":"demo","scripts":{"test":"true"}}\n',
        'utf8',
      );
      return { status: 'completed' as const, detail: 'edited manifest' };
    };

    const { report } = await runMissionTask(baseInput(env, { runAgent, humanGate: false }));

    expect(report.final).toBe('passed');
    expect(report.state?.approvals).toBeGreaterThanOrEqual(1);
    expect(report.guard?.violations.some((v) => v.code === 'E_GUARD_FROZEN_FILE_MODIFIED')).toBe(
      true,
    );
  });
});

describe('mission run · W5 阶段门禁与报告', () => {
  it('阶段闭环 + 配置 gate：自动执行并通过', async () => {
    const env = await makeEnv('process.exit(0)', SPEC_ONE_PHASE);
    await writeMissionConfig(env, { humanGate: false, phaseGates: { A: ['node gate.js'] } });
    await writeFile(join(env.workspace, 'gate.js'), 'process.exit(0)', 'utf8');

    const { report, exitCode } = await runMissionTask(baseInput(env, { runAgent: noopAgent }));

    expect(exitCode).toBe(0);
    expect(report.final).toBe('passed');
    expect(report.phaseGate).toMatchObject({ phase: 'A', status: 'passed' });
    expect(report.state?.phaseGates['A']).toBe('passed');
  });

  it('阶段门禁失败 → phase_gate_failed；resume 只重跑门禁', async () => {
    const env = await makeEnv('process.exit(0)', SPEC_ONE_PHASE);
    await writeMissionConfig(env, { humanGate: false, phaseGates: { A: ['node gate.js'] } });
    await writeFile(join(env.workspace, 'gate.js'), 'process.exit(2)', 'utf8');

    const failed = await runMissionTask(baseInput(env, { runAgent: noopAgent }));
    expect(failed.exitCode).toBe(1);
    expect(failed.report.final).toBe('phase_gate_failed');
    expect(failed.report.state?.phaseGates['A']).toBe('failed');
    // 任务本身已通过，CHANGELOG 应已写入
    expect(existsSync(join(env.specDir, 'CHANGELOG.md'))).toBe(true);

    await writeFile(join(env.workspace, 'gate.js'), 'process.exit(0)', 'utf8');
    let agentCalled = 0;
    const resumed = await runMissionTask(
      baseInput(env, {
        resume: true,
        runAgent: async () => {
          agentCalled += 1;
          return { status: 'completed' as const, detail: 'should not run' };
        },
      }),
    );
    expect(agentCalled).toBe(0);
    expect(resumed.report.final).toBe('passed');
    expect(resumed.report.phaseGate?.status).toBe('passed');
  });

  it('humanGate=on：阶段闭环 → awaiting_human；approve 执行门禁', async () => {
    const env = await makeEnv('process.exit(0)', SPEC_ONE_PHASE);
    await writeMissionConfig(env, { humanGate: true, phaseGates: { A: ['node gate.js'] } });
    await writeFile(join(env.workspace, 'gate.js'), 'process.exit(0)', 'utf8');

    const first = await runMissionTask(baseInput(env, { runAgent: noopAgent }));
    expect(first.exitCode).toBe(3);
    expect(first.report.final).toBe('awaiting_human');
    expect(first.report.pendingDecision?.kind).toBe('phase_gate');
    expect(first.report.state?.phaseGates['A']).toBe('pending');

    const approved = await approveMissionTask(baseInput(env, { runAgent: noopAgent }));
    expect(approved.report.final).toBe('passed');
    expect(approved.report.phaseGate?.status).toBe('passed');
    expect(approved.report.state?.phaseGates['A']).toBe('passed');
  });

  it('阶段未闭环 → 不触发门禁', async () => {
    const env = await makeEnv('process.exit(0)', SPEC);
    await writeMissionConfig(env, { humanGate: false, phaseGates: { A: ['node gate.js'] } });
    await writeFile(join(env.workspace, 'gate.js'), 'process.exit(1)', 'utf8');

    const { report } = await runMissionTask(baseInput(env, { runAgent: noopAgent }));

    // T0.2 仍未完成，A 未闭环 → gate 不应执行
    expect(report.final).toBe('passed');
    expect(report.phaseGate).toBeNull();
    expect(report.state?.phaseGates).toEqual({});
  });

  it('mission report 聚合进度、门禁与运行状态', async () => {
    const env = await makeEnv('process.exit(0)', SPEC_ONE_PHASE);
    await writeMissionConfig(env, { humanGate: false, phaseGates: { A: ['node gate.js'] } });
    await writeFile(join(env.workspace, 'gate.js'), 'process.exit(0)', 'utf8');
    await runMissionTask(baseInput(env, { runAgent: noopAgent }));

    const out = await runMissionReport({
      cwd: env.specDir,
      specPath: null,
      decisionsPath: null,
      changelogPath: null,
      lockedSectionIds: ['3'],
      workspace: env.workspace,
      outPath: null,
    });

    expect(out.report.stats).toMatchObject({ total: 1, done: 1, pending: 0 });
    expect(out.report.stats.gates['A']).toBe('passed');
    const markdown = await readFile(join(env.specDir, '.shanhai', 'mission', 'report.md'), 'utf8');
    expect(markdown).toContain('# Mission Report');
    expect(markdown).toContain('| A | 地基 | 1/1 | passed |');
    expect(markdown).toContain('| T0.1 | A | done |');
    expect(markdown).toContain('## 运行状态');
  });
});

describe('mission run · 中止运行', () => {
  it('运行中 abort → final=interrupted，attempt 标记中断且不写台账', async () => {
    const env = await makeEnv('process.exit(0)');
    const controller = new AbortController();
    const events: MissionEvent[] = [];
    const agent = async (
      req: AgentRunRequest,
    ): Promise<{ status: 'completed'; detail: string }> => {
      await new Promise<void>((resolve) => {
        if (req.signal?.aborted === true) {
          resolve();
          return;
        }
        req.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return { status: 'completed', detail: 'aborted mid-run' };
    };

    const pending = runMissionTask(
      baseInput(env, {
        runAgent: agent,
        signal: controller.signal,
        onEvent: (e) => events.push(e),
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();

    const { report, exitCode } = await pending;
    expect(report.final).toBe('interrupted');
    expect(exitCode).toBe(5);
    expect(report.state?.status).toBe('interrupted');
    expect(report.attempts).toHaveLength(1);
    expect(events.map((event) => event.kind)).toEqual(
      expect.arrayContaining(['mission.attempt.finished', 'mission.run.finished']),
    );
    // 终态只发一条事件：interrupted 不再额外发 mission.stopped
    expect(events.some((event) => event.kind === 'mission.stopped')).toBe(false);
    const stateFile = join(env.specDir, '.shanhai', 'mission', 'state');
    expect(existsSync(stateFile)).toBe(true);

    // 中止后不能把任务记为通过：续跑仍会重新执行
    const status = await readMissionStatus(baseInput(env));
    expect(status.report.state?.status).toBe('interrupted');
  });

  it('启动前已 abort → 不进入 attempt', async () => {
    const env = await makeEnv('process.exit(0)');
    const controller = new AbortController();
    controller.abort();

    const { report } = await runMissionTask(
      baseInput(env, { runAgent: noopAgent, signal: controller.signal }),
    );

    expect(report.final).toBe('interrupted');
    expect(report.attempts).toHaveLength(0);
    expect(report.state?.status).toBe('interrupted');
  });
});
