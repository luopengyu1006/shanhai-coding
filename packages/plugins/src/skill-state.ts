// §19 M4-09 / ADR-0052 — Skills 激活 / 禁用状态持久化
//
//   背景（本次修复）：设置页「激活」按钮此前只翻转 SkillsLoader 进程内的
//     activatedSkills Set，与模型侧三条链路（system 目录注入 / skill 工具 load /
//     classifier 自动激活）完全脱钩 —— 于是「未激活的 skill 在会话里照样能被模型
//     调用」。本模块把「激活 / 禁用」提升为**全局持久化**的状态表：
//
//       <dataDir>/skills.json  { version, activated: string[], disabled: string[] }
//
//     - activated：用户显式激活 → 模型可见 / 可 load / 可被 classifier 命中
//     - disabled：用户显式禁用 → 优先级**高于** activated；模型完全不可见、
//       不可 load、斜杠命令也不可用；禁用时自动取消激活
//     - 两者都是白名单语义：默认（无记录）= 未激活 = 模型不可见
//
//   §0.4 显式失败：文件不存在 / 解析失败 → 兜底空状态（等价「全部未激活」）；
//     写盘失败不阻塞调用方（调用方内存里的状态已经更新）。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const SKILL_STATE_VERSION = 1 as const;

export interface SkillStateFile {
  version: typeof SKILL_STATE_VERSION;
  /** 用户显式激活的 skill 名（白名单） */
  activated: string[];
  /** 用户显式禁用的 skill 名（优先级高于 activated） */
  disabled: string[];
}

/** §19 M4-09：状态文件路径约定 —— 与 mcp.json 同级，位于 <dataDir> 下 */
export function resolveSkillStatePath(dataDir: string): string {
  return join(dataDir, 'skills.json');
}

export function defaultSkillStateFile(): SkillStateFile {
  return { version: SKILL_STATE_VERSION, activated: [], disabled: [] };
}

function toNameList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (name.length > 0) out.add(name);
  }
  return [...out].sort();
}

/** 宽松归一：任何非法结构都退化成「空名单」，绝不抛错 */
export function normalizeSkillStateFile(raw: unknown): SkillStateFile {
  if (raw === null || typeof raw !== 'object') return defaultSkillStateFile();
  const obj = raw as { activated?: unknown; disabled?: unknown };
  return {
    version: SKILL_STATE_VERSION,
    activated: toNameList(obj.activated),
    disabled: toNameList(obj.disabled),
  };
}

/** 读取 <dataDir>/skills.json；不存在 / 解析失败 → 空状态 */
export function readSkillStateAt(dataDir: string): SkillStateFile {
  const path = resolveSkillStatePath(dataDir);
  if (!existsSync(path)) return defaultSkillStateFile();
  try {
    return normalizeSkillStateFile(JSON.parse(readFileSync(path, 'utf-8')));
  } catch {
    return defaultSkillStateFile();
  }
}

/** 写回 <dataDir>/skills.json；写失败不抛（§0.4 显式失败但不阻塞） */
export function writeSkillStateAt(dataDir: string, state: SkillStateFile): void {
  const path = resolveSkillStatePath(dataDir);
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
  } catch {
    // 内存状态已是最新；下次启动可能丢失本次改动 —— 不阻塞调用方
  }
}

/**
 * 内存态状态表（唯一真值来源）。
 *   - `isActivated` 已内建「禁用优先」语义：disabled 命中时一律视为未激活。
 *   - `setActivated(name, true)` 对已禁用的 skill 是 no-op —— 必须先「启用」再「激活」。
 */
export class SkillStateStore {
  private readonly activated = new Set<string>();
  private readonly disabled = new Set<string>();

  constructor(initial?: Partial<SkillStateFile>) {
    for (const name of initial?.activated ?? []) this.activated.add(name);
    for (const name of initial?.disabled ?? []) this.disabled.add(name);
  }

  /** 激活且未被禁用 */
  isActivated(name: string): boolean {
    return this.activated.has(name) && !this.disabled.has(name);
  }

  /** 纯激活标记（不含禁用判定）—— 诊断用 */
  hasActivatedFlag(name: string): boolean {
    return this.activated.has(name);
  }

  isDisabled(name: string): boolean {
    return this.disabled.has(name);
  }

  setActivated(name: string, on: boolean): void {
    if (on) {
      // 禁用优先：已禁用的 skill 不能被直接激活
      if (this.disabled.has(name)) return;
      this.activated.add(name);
      return;
    }
    this.activated.delete(name);
  }

  setDisabled(name: string, on: boolean): void {
    if (on) {
      this.disabled.add(name);
      // 禁用即取消激活（避免「禁用 + 已激活」矛盾态）
      this.activated.delete(name);
      return;
    }
    this.disabled.delete(name);
  }

  activatedNames(): string[] {
    return [...this.activated].sort();
  }

  disabledNames(): string[] {
    return [...this.disabled].sort();
  }

  toFile(): SkillStateFile {
    return {
      version: SKILL_STATE_VERSION,
      activated: this.activatedNames(),
      disabled: this.disabledNames(),
    };
  }
}
