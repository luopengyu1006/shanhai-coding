// SPEC §9.8 / §19 M4-09 — Skills 加载器运行时装配层
//
//   SkillsLoader（skills-loader.ts）只暴露 front-matter 解析 + 触发匹配 + 激活状态；
//   本文件在此之上加一个 runtime-friendly 薄壳：
//     1) NodeFileSystem adapter（基于 node:fs/promises）
//     2) SkillsLoaderRuntime 包装：单实例、scan 幂等、按 builtin / user / plugin 三源
//     3) 暴露 catalog（系统注入用）+ activate / deactivate（用于 /skill slash 命令）
//     4) 暴露 SkillActivateResult 包含 typed text（激活后正文）供 caller 写入上下文
//
// §3.2 DI：kernel / desktop / cli 都通过 §9.5 已有 onAfterBoot 模式接入本层；
//   SkillsLoaderRuntime 在 plugins 包内，runtime 拿到 ToolRegistry 后调
//   `await runtime.attachSkills(skillsLoaderRuntime)` 完成斜杠命令注册。
//
// §0.1 hard rule 5（verify）：本文件必须有 vitest 单测覆盖；扫描 / 激活 / 失败降级全分支。

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { SkillOrigin, SlashCommand } from '@shanhai/contracts';
import type { LoadedSkill } from './skills-loader.ts';
import { type SkillsFileSystem, SkillsLoader } from './skills-loader.ts';

export interface SkillsLoaderRuntimeDeps {
  // §9.8 三源扫描目录（顺序敏感：builtin → user → project）。
  // builtinDir 通常是 <package>/resources/skills/
  // userDir 通常是 <userData>/skills
  // projectDir 通常是 <workspaceRoot>/.shanhai/skills
  builtinDir: string;
  userDir: string;
  projectDir: string;
  // 可选：自定义 fs（测试可注入内存 fs）
  fs?: SkillsFileSystem;
}

/**
 * §9.8 / §19 M4-09 验收口径（精简版）：
 *   - 三源扫描完成 → list() 非空可枚举
 *   - 同名 skill：builtin < user < project 优先级（后扫到的覆盖前）
 *   - 未激活：catalogForInjection 只含 name + description + whenNotToUse
 *   - 激活后：instructions 正文 + allowedTools 可被调用方读取
 *
 * M4-10 自动激活：本类不动 classifier；matchTrigger() 已暴露给上层调用
 * M4-11 斜杠命令：本类不动 SlashCommandRegistry 集成（仅返回 activated 列表给上层）
 */
export class SkillsLoaderRuntime {
  private readonly loader: SkillsLoader;
  private readonly fs: SkillsFileSystem;
  private scanned = false;

  constructor(opts: SkillsLoaderRuntimeDeps) {
    const fsImpl: SkillsFileSystem = opts.fs ?? createNodeSkillsFileSystem();
    this.fs = fsImpl;
    this.searchDirs = { builtin: opts.builtinDir, user: opts.userDir, project: opts.projectDir };
    this.loader = new SkillsLoader({
      searchDirs: [opts.builtinDir, opts.userDir, opts.projectDir],
      fs: fsImpl,
    });
  }

  /**
   * 扫描三源目录，构建内存 catalog。
   * §0.1 hard rule 9：本函数幂等；重复调用不抛，重复扫描亦不破坏已有激活状态。
   */
  async scan(): Promise<LoadedSkill[]> {
    const built = await this.loader.scan();
    this.scanned = true;
    return built;
  }

  /** 已加载的 skills（按目录顺序：builtin → user → project）；空数组表示未扫描或全空 */
  list(): LoadedSkill[] {
    return this.scanned ? this.loader.list() : [];
  }

  /**
   * 注入到 system prompt 的轻量元数据（§9.8 catalog 段）：
   *   每条约 40-80 tokens；instructions 按需加载（matchTrigger / activate 时）。
   */
  catalogForInjection(): Array<{
    name: string;
    displayName: string;
    description: string;
    whenNotToUse?: string;
  }> {
    return this.scanned ? this.loader.catalogForInjection() : [];
  }

  /** 触发匹配（§9.8 classifier 占位 —— 简化 jaccard）；M4-10 接 classifier 后可替换 */
  matchTrigger(query: string, threshold?: number): Array<{ name: string; score: number }> {
    if (!this.scanned) return [];
    return this.loader.matchTrigger(query, threshold);
  }

  /**
   * 显式激活（/skill <name> 命中后调用）。
   * 返回激活后的 skill 完整内容（含 instructions 正文），null 表示未找到。
   */
  activate(name: string): LoadedSkill | null {
    return this.scanned ? this.loader.activate(name) : null;
  }

  isActivated(name: string): boolean {
    return this.scanned ? this.loader.isActivated(name) : false;
  }

  deactivate(name: string): void {
    if (this.scanned) this.loader.deactivate(name);
  }

  /** 已激活的全部 skill（instructions 正文供 caller 拼接到上下文） */
  activatedInstructions(): Array<LoadedSkill> {
    if (!this.scanned) return [];
    return this.loader
      .list()
      .filter((s) => this.loader.isActivated(s.name))
      .map((s) => s);
  }

  /**
   * 把每个已激活 skill 转成 slash command（kind='skill'）。
   * §14.6 第 15 项 '/skill <name>' 命令已内置；本方法把每个 skill 也注册为可调用命令。
   * 与 M4-11（16 个内置命令 handler 路由）正交 —— caller 把结果传给 SlashCommandRegistry。
   */
  buildSkillSlashCommands(): SlashCommand[] {
    if (!this.scanned) return [];
    return this.loader.list().map((s) => ({
      name: s.name,
      description: s.description,
      args: [],
      kind: 'skill' as const,
      skillName: s.name,
    }));
  }

  /** 当前三源根目录（用于诊断 / UI 展示） */
  readonly searchDirs: { builtin: string; user: string; project: string };

  /** 给上层做 catalog 视图用：name / origin / displayName / description / whenNotToUse / triggers */
  catalogView(): Array<{
    name: string;
    origin: SkillOrigin;
    displayName: string;
    description: string;
    whenNotToUse?: string;
    triggers: readonly string[];
    activated: boolean;
    source: string;
  }> {
    if (!this.scanned) return [];
    return this.loader.list().map((s) => ({
      name: s.name,
      origin: s.origin,
      displayName: s.displayName,
      description: s.description,
      ...(s.whenNotToUse ? { whenNotToUse: s.whenNotToUse } : {}),
      triggers: s.triggers,
      activated: this.loader.isActivated(s.name),
      source: s.source,
    }));
  }
}

/**
 * §9.8 默认三源目录（相对路径在运行时由 caller 提供；本文件不写死）：
 *   - builtinDir：packages/plugins/resources/skills/（仓库内置 skill 模板）
 *   - userDir：<userData>/skills
 *   - projectDir：<workspaceRoot>/.shanhai/skills
 *
 * §0.4 显式失败：本函数返回 defaultSearchDirs（仅字符串），不强制存在；scan 时
 *   §9.8 失败目录被静默跳过（filesystem 不存在 → 跳过；front-matter 解析失败 → 跳过）。
 */
export function defaultSearchDirs(opts: {
  builtinDir: string;
  userDir: string;
  projectDir: string;
}): { builtin: string; user: string; project: string } {
  return { builtin: opts.builtinDir, user: opts.userDir, project: opts.projectDir };
}

/** Node 文件系统实现（基于 node:fs/promises）—— 可被测试替身覆盖 */
export function createNodeSkillsFileSystem(): SkillsFileSystem {
  return {
    async exists(p: string): Promise<boolean> {
      try {
        await readdir(p);
        return true;
      } catch {
        return false;
      }
    },
    async readFile(p: string): Promise<string> {
      return readFile(p, 'utf-8');
    },
    async listDir(p: string): Promise<string[]> {
      const entries = await readdir(p, { withFileTypes: true });
      return entries.filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => e.name);
    },
  };
}

// ─── 测试替身：内存文件系统（被 skills-loader-runtime.test.ts 使用） ───
export interface InMemoryFsEntry {
  kind: 'file' | 'dir';
  content?: string;
}

export class InMemorySkillsFileSystem implements SkillsFileSystem {
  private readonly root: Map<string, InMemoryFsEntry>;
  constructor(files: Record<string, InMemoryFsEntry>) {
    this.root = new Map(Object.entries(files));
  }

  async exists(p: string): Promise<boolean> {
    return this.findEntry(p) !== null;
  }
  async readFile(p: string): Promise<string> {
    const e = this.findEntry(p);
    if (!e || e.kind !== 'file') throw new Error(`not a file: ${p}`);
    return e.content ?? '';
  }
  async listDir(p: string): Promise<string[]> {
    const children = new Set<string>();
    const normalized = p.replace(/\\/g, '/');
    for (const key of this.root.keys()) {
      const k = key.replace(/\\/g, '/');
      if (k === normalized) continue;
      if (!k.startsWith(`${normalized}/`)) continue;
      const tail = k.slice(normalized.length + 1);
      if (tail.length === 0) continue;
      const seg = tail.split('/')[0];
      if (seg) children.add(seg);
    }
    return [...children];
  }

  private findEntry(p: string): InMemoryFsEntry | null {
    const normalized = p.replace(/\\/g, '/');
    if (this.root.has(normalized)) {
      return this.root.get(normalized) ?? null;
    }
    return null;
  }
}

/** 构造一个最小可用的 SKILL.md front-matter 字符串（供测试） */
export function makeSkillMd(opts: {
  name: string;
  displayName: string;
  description: string;
  triggers?: readonly string[];
  whenNotToUse?: string;
  allowedTools?: readonly string[];
  instructions?: string;
}): string {
  const lines = ['---'];
  lines.push(`name: ${opts.name}`);
  lines.push(`displayName: ${opts.displayName}`);
  lines.push(`description: ${opts.description}`);
  if (opts.triggers && opts.triggers.length > 0) {
    lines.push(`triggers: [${opts.triggers.join(', ')}]`);
  }
  if (opts.whenNotToUse) {
    lines.push(`whenNotToUse: ${opts.whenNotToUse}`);
  }
  if (opts.allowedTools && opts.allowedTools.length > 0) {
    lines.push(`allowedTools: [${opts.allowedTools.join(', ')}]`);
  }
  lines.push('---');
  lines.push('');
  lines.push(opts.instructions ?? `# ${opts.displayName}\n\n默认 instructions。`);
  return lines.join('\n');
}

/** 把 in-memory fs 的目录键归一化（测试用） */
export function joinFsKey(...parts: readonly string[]): string {
  return path.posix.join(...parts.map((p) => p.replace(/\\/g, '/')));
}
