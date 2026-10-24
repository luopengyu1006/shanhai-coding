// W4 mission 层：mission 配置
//   独立文件 <cwd>/.shanhai/mission/config.json，不进入全局 config schema：
//     - 避免动 VibeCoding 的既有配置解析
//     - 每个目标项目可以带自己的策略（humanGate / 预算 / 模型分工）

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_BUDGET, type MissionBudget } from './mission-state.ts';

export interface MissionModels {
  planner: string | null;
  executor: string | null;
  repair: string | null;
}

export interface MissionGuardConfig {
  /** 自动冻结构建/依赖清单（pyproject.toml、package.json 等） */
  protectManifests: boolean;
  /** 额外冻结路径（相对 workspace） */
  extraFrozenPaths: string[];
}

export interface MissionConfig {
  humanGate: boolean;
  budget: MissionBudget;
  models: MissionModels;
  /** 阶段门禁命令：阶段 id（或 `*`）→ 命令列表；未配置 = 不做门禁 */
  phaseGates: Record<string, string[]>;
  guard: MissionGuardConfig;
}

export class MissionConfigError extends Error {
  readonly code = 'E_MISSION_CONFIG';

  constructor(message: string) {
    super(message);
    this.name = 'MissionConfigError';
  }
}

export const DEFAULT_MISSION_CONFIG: MissionConfig = {
  humanGate: true,
  budget: DEFAULT_BUDGET,
  models: { planner: null, executor: null, repair: null },
  phaseGates: {},
  guard: { protectManifests: true, extraFrozenPaths: [] },
};

export function missionConfigPath(cwd: string): string {
  return join(cwd, '.shanhai', 'mission', 'config.json');
}

/** 读取 mission 配置；文件不存在 → 默认值；字段非法 → 明确报错 */
export async function loadMissionConfig(cwd: string): Promise<MissionConfig> {
  const path = missionConfigPath(cwd);
  if (!existsSync(path)) return DEFAULT_MISSION_CONFIG;
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new MissionConfigError(`${path} 不是合法 JSON`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new MissionConfigError(`${path} 顶层必须是对象`);
  }
  const raw = value as Record<string, unknown>;
  const humanGate =
    raw['humanGate'] === undefined ? DEFAULT_MISSION_CONFIG.humanGate : raw['humanGate'];
  if (typeof humanGate !== 'boolean') {
    throw new MissionConfigError(`${path}: humanGate 必须是布尔值`);
  }
  const budget = { ...DEFAULT_BUDGET };
  const rawBudget = raw['budget'];
  if (rawBudget !== undefined) {
    if (typeof rawBudget !== 'object' || rawBudget === null || Array.isArray(rawBudget)) {
      throw new MissionConfigError(`${path}: budget 必须是对象`);
    }
    const b = rawBudget as Record<string, unknown>;
    budget.maxTokensPerTask = readNonNegative(b['maxTokensPerTask'], 'budget.maxTokensPerTask');
    budget.maxUsdPerTask = readNonNegative(b['maxUsdPerTask'], 'budget.maxUsdPerTask');
    budget.maxWallSecPerTask = readNonNegative(b['maxWallSecPerTask'], 'budget.maxWallSecPerTask');
  }
  const models: MissionModels = { ...DEFAULT_MISSION_CONFIG.models };
  const rawModels = raw['models'];
  if (rawModels !== undefined) {
    if (typeof rawModels !== 'object' || rawModels === null || Array.isArray(rawModels)) {
      throw new MissionConfigError(`${path}: models 必须是对象`);
    }
    const m = rawModels as Record<string, unknown>;
    models.planner = readModelName(m['planner'], 'models.planner');
    models.executor = readModelName(m['executor'], 'models.executor');
    models.repair = readModelName(m['repair'], 'models.repair');
  }
  const phaseGates = readPhaseGates(raw['phaseGates'], path);
  const guard = readGuard(raw['guard'], path);
  return { humanGate, budget, models, phaseGates, guard };
}

function readNonNegative(value: unknown, field: string): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new MissionConfigError(`${field} 必须是非负数字`);
  }
  return value;
}

function readModelName(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new MissionConfigError(`${field} 必须是非空字符串或 null`);
  }
  return value.trim();
}

function readGuard(value: unknown, path: string): MissionGuardConfig {
  if (value === undefined) return { protectManifests: true, extraFrozenPaths: [] };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new MissionConfigError(`${path}: guard 必须是对象`);
  }
  const raw = value as Record<string, unknown>;
  const protectManifests = raw['protectManifests'] ?? true;
  if (typeof protectManifests !== 'boolean') {
    throw new MissionConfigError(`${path}: guard.protectManifests 必须是布尔值`);
  }
  const extraFrozenPaths: string[] = [];
  const extra = raw['extraFrozenPaths'];
  if (extra !== undefined) {
    if (!Array.isArray(extra)) {
      throw new MissionConfigError(`${path}: guard.extraFrozenPaths 必须是字符串数组`);
    }
    for (const item of extra) {
      if (typeof item !== 'string' || item.trim().length === 0) {
        throw new MissionConfigError(`${path}: guard.extraFrozenPaths 含非法路径`);
      }
      extraFrozenPaths.push(item.trim());
    }
  }
  return { protectManifests, extraFrozenPaths };
}

function readPhaseGates(value: unknown, path: string): Record<string, string[]> {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new MissionConfigError(`${path}: phaseGates 必须是 { 阶段: [命令] } 对象`);
  }
  const out: Record<string, string[]> = {};
  for (const [phase, raw] of Object.entries(value as Record<string, unknown>)) {
    if (phase.trim().length === 0) {
      throw new MissionConfigError(`${path}: phaseGates 的阶段键不能为空`);
    }
    if (!Array.isArray(raw)) {
      throw new MissionConfigError(`${path}: phaseGates.${phase} 必须是命令数组`);
    }
    const commands = raw.map((item) => {
      if (typeof item !== 'string' || item.trim().length === 0) {
        throw new MissionConfigError(`${path}: phaseGates.${phase} 含非法命令`);
      }
      return item.trim();
    });
    out[phase.trim()] = commands;
  }
  return out;
}
