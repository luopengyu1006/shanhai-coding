// W1 mission 层：CLI `shanhai mission plan`
//   职责：定位规格/裁决/流水文档 → 编译 backlog + 契约锁 → （可选）写盘 → 输出报告。
//   约束：本文件不启动 run、不访问数据库；--check 模式下零写盘。

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import {
  compileMissionPlan,
  diffSpecLock,
  type MissionPlan,
  parseSpecLockJson,
  type SpecLockDrift,
} from '@shanhai/kernel';

export class MissionPlanError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'MissionPlanError';
    this.code = code;
  }
}

export interface MissionPlanCommandInput {
  cwd: string;
  specPath: string | null;
  decisionsPath: string | null;
  changelogPath: string | null;
  outDir: string | null;
  check: boolean;
  baselinePath: string | null;
  failOnDrift: boolean;
  lockedSectionIds: string[] | null;
}

export interface MissionPlanReport {
  missionCommand: 'plan';
  ok: boolean;
  specFile: string;
  decisionsFile: string | null;
  changelogFile: string | null;
  version: string;
  phases: Array<{ id: string; title: string; tasks: number }>;
  stats: MissionPlan['backlog']['stats'];
  scenarios: Array<{ id: number; title: string }>;
  openQuestions: MissionPlan['backlog']['openQuestions'];
  issues: MissionPlan['issues'];
  drift: SpecLockDrift | null;
  written: { backlog: string; lock: string } | null;
}

export interface MissionPlanResult {
  report: MissionPlanReport;
  exitCode: number;
}

const SPEC_CANDIDATES = ['AgentHub.md', 'docs/AgentHub.md', 'SPEC.md', 'docs/SPEC.md', 'spec.md'];

export interface MissionDocsInput {
  cwd: string;
  specPath: string | null;
  decisionsPath: string | null;
  changelogPath: string | null;
  lockedSectionIds: string[] | null;
}

export interface LoadedMissionPlan {
  plan: MissionPlan;
  specAbs: string;
  decisionsAbs: string | null;
  changelogAbs: string | null;
}

/** 定位三份文档并编译（plan / run 共用；不写盘） */
export async function loadMissionPlan(input: MissionDocsInput): Promise<LoadedMissionPlan> {
  const specAbs = resolveSpecPath(input.cwd, input.specPath);
  const specText = await readFile(specAbs, 'utf8');
  const decisionsAbs = resolveCompanion(
    input.cwd,
    input.decisionsPath,
    dirname(specAbs),
    'DECISIONS.md',
  );
  const changelogAbs = resolveCompanion(
    input.cwd,
    input.changelogPath,
    dirname(specAbs),
    'CHANGELOG.md',
  );
  const decisionsText = decisionsAbs === null ? undefined : await readFile(decisionsAbs, 'utf8');
  const changelogText = changelogAbs === null ? undefined : await readFile(changelogAbs, 'utf8');

  const plan = compileMissionPlan({
    specText,
    specFile: displayPath(input.cwd, specAbs),
    ...(decisionsText !== undefined && decisionsAbs !== null
      ? { decisionsText, decisionsFile: displayPath(input.cwd, decisionsAbs) }
      : {}),
    ...(changelogText !== undefined && changelogAbs !== null
      ? { changelogText, changelogFile: displayPath(input.cwd, changelogAbs) }
      : {}),
    ...(input.lockedSectionIds !== null ? { lockedSectionIds: input.lockedSectionIds } : {}),
  });
  return { plan, specAbs, decisionsAbs, changelogAbs };
}

export async function runMissionPlan(input: MissionPlanCommandInput): Promise<MissionPlanResult> {
  const { plan } = await loadMissionPlan(input);
  const drift = await loadDrift(input.cwd, input.baselinePath, plan);
  const written = input.check ? null : await writeArtifacts(input.cwd, input.outDir, plan);
  const exitCode = computeExitCode(plan, drift, input.failOnDrift);

  return {
    report: {
      missionCommand: 'plan',
      ok: plan.ok,
      specFile: plan.backlog.spec.file,
      decisionsFile: plan.backlog.decisions?.file ?? null,
      changelogFile: plan.backlog.changelog?.file ?? null,
      version: plan.backlog.spec.version,
      phases: plan.backlog.phases.map((p) => ({
        id: p.id,
        title: p.title,
        tasks: p.tasks.length,
      })),
      stats: plan.backlog.stats,
      scenarios: plan.backlog.scenarios,
      openQuestions: plan.backlog.openQuestions,
      issues: plan.issues,
      drift,
      written,
    },
    exitCode,
  };
}

function resolveSpecPath(cwd: string, specPath: string | null): string {
  if (specPath !== null) {
    const abs = resolve(cwd, specPath);
    if (!existsSync(abs)) {
      throw new MissionPlanError('E_MISSION_SPEC_NOT_FOUND', `规格文件不存在：${specPath}`);
    }
    return abs;
  }
  for (const candidate of SPEC_CANDIDATES) {
    const abs = resolve(cwd, candidate);
    if (existsSync(abs)) return abs;
  }
  throw new MissionPlanError(
    'E_MISSION_SPEC_NOT_FOUND',
    `未找到规格文件；请用 --spec 指定（已尝试：${SPEC_CANDIDATES.join(', ')}）`,
  );
}

function resolveCompanion(
  cwd: string,
  explicit: string | null,
  specDir: string,
  filename: string,
): string | null {
  if (explicit !== null) {
    const abs = resolve(cwd, explicit);
    if (!existsSync(abs)) {
      throw new MissionPlanError('E_MISSION_DOC_NOT_FOUND', `文档不存在：${explicit}`);
    }
    return abs;
  }
  const sibling = join(specDir, filename);
  return existsSync(sibling) ? sibling : null;
}

async function loadDrift(
  cwd: string,
  baselinePath: string | null,
  plan: MissionPlan,
): Promise<SpecLockDrift | null> {
  if (baselinePath === null) return null;
  const abs = resolve(cwd, baselinePath);
  if (!existsSync(abs)) {
    throw new MissionPlanError('E_MISSION_BASELINE_NOT_FOUND', `基线锁不存在：${baselinePath}`);
  }
  const baseline = parseSpecLockJson(await readFile(abs, 'utf8'));
  if (baseline === null) {
    throw new MissionPlanError(
      'E_MISSION_BASELINE_INVALID',
      `基线文件不是合法的 spec.lock.json：${baselinePath}`,
    );
  }
  return diffSpecLock(baseline, plan.lock);
}

async function writeArtifacts(
  cwd: string,
  outDir: string | null,
  plan: MissionPlan,
): Promise<{ backlog: string; lock: string }> {
  const dir = outDir === null ? join(cwd, '.shanhai', 'mission') : resolve(cwd, outDir);
  await mkdir(dir, { recursive: true });
  const backlogAbs = join(dir, 'backlog.json');
  const lockAbs = join(dir, 'spec.lock.json');
  await writeFile(backlogAbs, `${JSON.stringify(plan.backlog, null, 2)}\n`, 'utf8');
  await writeFile(lockAbs, `${JSON.stringify(plan.lock, null, 2)}\n`, 'utf8');
  return {
    backlog: displayPath(cwd, backlogAbs),
    lock: displayPath(cwd, lockAbs),
  };
}

function computeExitCode(
  plan: MissionPlan,
  drift: SpecLockDrift | null,
  failOnDrift: boolean,
): number {
  if (!plan.ok) return 2;
  if (failOnDrift && drift?.hasDrift === true) return 2;
  return 0;
}

export function displayPath(cwd: string, abs: string): string {
  const rel = relative(cwd, abs);
  const shown = rel.length === 0 || rel.startsWith('..') ? abs : rel;
  return shown.replace(/\\/g, '/');
}

/** `--locked-sections 3,4,5` → ['3','4','5']；空串返回 null（走默认） */
export function parseLockedSectionIds(raw: string | undefined): string[] | null {
  if (raw === undefined) return null;
  const ids = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return ids.length > 0 ? ids : null;
}
