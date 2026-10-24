// W1 mission 层：CLI `mission plan` 集成测试
//   覆盖：自动探测规格、写盘产物、--check 零写盘、baseline 漂移检测与退出码。

import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MissionPlanError, runMissionPlan } from './mission.ts';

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
  '| T0.1 | — | `pyproject.toml` | `uv sync` 后 `python -m demo --help` 退出码 0 |',
  '| T0.2 | T0.1 | `config.py` | `pytest tests/unit/test_config.py` |',
  '',
  '### 15.1 计数与提交',
  '',
  '总计 **2 个任务**（阶段 A 2）。',
].join('\n');

const tempDirs: string[] = [];

async function makeWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'shanhai-mission-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  // 临时目录随系统清理；此处只清空引用，避免跨用例串扰
  tempDirs.length = 0;
});

function baseInput(cwd: string) {
  return {
    cwd,
    specPath: null,
    decisionsPath: null,
    changelogPath: null,
    outDir: null,
    check: false,
    baselinePath: null,
    failOnDrift: false,
    lockedSectionIds: null,
  };
}

describe('cli mission plan', () => {
  it('自动探测 AgentHub.md 风格规格并写盘 backlog + 锁', async () => {
    const dir = await makeWorkspace();
    await writeFile(join(dir, 'AgentHub.md'), SPEC, 'utf8');

    const { report, exitCode } = await runMissionPlan(baseInput(dir));

    expect(exitCode).toBe(0);
    expect(report.ok).toBe(true);
    expect(report.specFile).toBe('AgentHub.md');
    expect(report.version).toBe('1.0');
    expect(report.stats.total).toBe(2);
    expect(report.phases).toEqual([{ id: 'A', title: '地基', tasks: 2 }]);
    expect(report.decisionsFile).toBeNull();
    expect(report.changelogFile).toBeNull();
    expect(report.written).toEqual({
      backlog: '.shanhai/mission/backlog.json',
      lock: '.shanhai/mission/spec.lock.json',
    });

    const backlogRaw = await readFile(join(dir, '.shanhai', 'mission', 'backlog.json'), 'utf8');
    const backlog = JSON.parse(backlogRaw) as { tasks: Array<{ id: string }> };
    expect(backlog.tasks.map((t) => t.id)).toEqual(['T0.1', 'T0.2']);
    expect(existsSync(join(dir, '.shanhai', 'mission', 'spec.lock.json'))).toBe(true);
  });

  it('--check 只校验，不产生任何文件', async () => {
    const dir = await makeWorkspace();
    await writeFile(join(dir, 'AgentHub.md'), SPEC, 'utf8');

    const { report, exitCode } = await runMissionPlan({ ...baseInput(dir), check: true });

    expect(exitCode).toBe(0);
    expect(report.written).toBeNull();
    expect(existsSync(join(dir, '.shanhai'))).toBe(false);
  });

  it('--baseline 能定位验收被改动的任务，并可让退出码变 2', async () => {
    const dir = await makeWorkspace();
    const specPath = join(dir, 'AgentHub.md');
    await writeFile(specPath, SPEC, 'utf8');
    const first = await runMissionPlan(baseInput(dir));
    expect(first.exitCode).toBe(0);

    await writeFile(
      specPath,
      SPEC.replace('`pytest tests/unit/test_config.py`', '`pytest tests/unit/test_config.py -q`'),
      'utf8',
    );
    const second = await runMissionPlan({
      ...baseInput(dir),
      baselinePath: '.shanhai/mission/spec.lock.json',
      failOnDrift: true,
    });

    expect(second.exitCode).toBe(2);
    expect(second.report.drift?.hasDrift).toBe(true);
    expect(second.report.drift?.taskChanges.changed).toEqual(['T0.2']);
  });

  it('规格缺失时抛可识别错误（E_MISSION_SPEC_NOT_FOUND）', async () => {
    const dir = await makeWorkspace();
    await expect(runMissionPlan(baseInput(dir))).rejects.toBeInstanceOf(MissionPlanError);
    await expect(runMissionPlan(baseInput(dir))).rejects.toMatchObject({
      code: 'E_MISSION_SPEC_NOT_FOUND',
    });
  });
});
