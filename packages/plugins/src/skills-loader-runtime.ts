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

import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { SkillOrigin, SlashCommand } from '@shanhai/contracts';
import { readSkillStateAt, SkillStateStore, writeSkillStateAt } from './skill-state.ts';
import type { LoadedSkill, SkillDiagnostic } from './skills-loader.ts';
import { type SkillsFileSystem, SkillsLoader } from './skills-loader.ts';

/** 一个搜索根目录（path + 该目录的 origin 标签）。优先级由数组顺序决定（后者覆盖前者）。 */
export interface SkillsSearchDir {
  path: string;
  origin: SkillOrigin;
}

export interface SkillsLoaderRuntimeDeps {
  // 旧三源接口（向后兼容）：builtin → user → project（后者优先级更高）
  builtinDir?: string;
  userDir?: string;
  projectDir?: string;
  // DSH 兼容：显式给出完整搜索目录列表（优先于三源字段）
  searchDirs?: SkillsSearchDir[];
  // 可选：自定义 fs（测试可注入内存 fs）
  fs?: SkillsFileSystem;
  /**
   * 激活 / 禁用状态存储（全局持久化的真值来源）。
   *   缺省 → 从 dataDir/skills.json 读取；dataDir 也缺省 → 纯内存态（不落盘）。
   */
  state?: SkillStateStore;
  /** 状态持久化目录（<dataDir>）；缺省 → 不落盘（进程内生效）。 */
  dataDir?: string | null;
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
  /** 实际生效的搜索目录（由低到高优先级）；用于诊断 / UI 展示 */
  readonly searchDirs: SkillsSearchDir[];
  /** 激活 / 禁用状态（模型侧三处门禁的唯一真值来源） */
  private readonly state: SkillStateStore;
  /** 状态持久化目录；null → 不落盘 */
  private readonly dataDir: string | null;

  constructor(opts: SkillsLoaderRuntimeDeps) {
    const fsImpl: SkillsFileSystem = opts.fs ?? createNodeSkillsFileSystem();
    this.fs = fsImpl;
    this.searchDirs = opts.searchDirs ?? buildLegacySearchDirs(opts);
    this.dataDir = opts.dataDir ?? null;
    this.state =
      opts.state ??
      new SkillStateStore(this.dataDir === null ? undefined : readSkillStateAt(this.dataDir));
    this.loader = new SkillsLoader({
      searchDirs: this.searchDirs.map((d) => d.path),
      dirOrigins: this.searchDirs.map((d) => d.origin),
      fs: fsImpl,
    });
  }

  // ─── 状态门禁（激活 / 禁用） ──────────────────────────────────────────
  //
  //   语义（用户确认口径）：
  //     - 激活 = 模型可直接使用：进 <available_skills> 目录、skill 工具可 load、
  //       classifier 可自动命中
  //     - 未激活 = 模型完全看不到也调不到（白名单语义）
  //     - 禁用 = 优先级高于激活；模型完全不可见 / 不可 load / 斜杠命令不可用

  /** 状态存储（诊断 / 持久化用） */
  stateStore(): SkillStateStore {
    return this.state;
  }

  /** 是否「模型可用」= 已激活且未禁用 */
  isEnabled(name: string): boolean {
    return this.state.isActivated(name);
  }

  /** 是否被用户显式禁用 */
  isDisabled(name: string): boolean {
    return this.state.isDisabled(name);
  }

  /** 把内存状态落盘（无 dataDir → no-op） */
  private persistState(): void {
    if (this.dataDir === null) return;
    writeSkillStateAt(this.dataDir, this.state.toFile());
  }

  /**
   * 扫描全部搜索目录，构建内存 catalog。
   * §0.1 hard rule 9：本函数幂等；重复调用等价于 reload（保留仍存在的已激活状态）。
   */
  async scan(): Promise<LoadedSkill[]> {
    const built = await this.loader.scan();
    this.scanned = true;
    return built;
  }

  /** 重新扫描磁盘上的 skill（新增 / 修改 / 删除后无需重启）。 */
  async reload(): Promise<LoadedSkill[]> {
    return this.scan();
  }

  /**
   * 项目级技能根目录（最高优先级搜索根，默认 <workspace>/.dsh/skills）。
   * create_skill 用它落盘，保证写出的文件一定在 loader 的扫描范围内。
   */
  projectSkillsDir(): string | null {
    return this.searchDirs[this.searchDirs.length - 1]?.path ?? null;
  }

  /**
   * 模型可见的 skills（白名单语义：已激活且未禁用）。
   *   §19 M4-09 修复：未激活的 skill 不再进入模型侧任何链路。
   *   UI / catalog 视图请用 listAll()。
   */
  list(): LoadedSkill[] {
    if (!this.scanned) return [];
    return this.loader.list().filter((s) => this.state.isActivated(s.name));
  }

  /** 全部已扫描的 skills（含未激活 / 已禁用）—— 供 UI 与内部编排使用 */
  listAll(): LoadedSkill[] {
    return this.scanned ? this.loader.list() : [];
  }

  /**
   * 按名取完整 skill（模型侧入口）。
   *   未扫描 / 未找到 / 未激活 / 已禁用 → null（模型拿不到正文）。
   *   用户显式触发的路径请用 loadForUser()。
   */
  load(name: string): LoadedSkill | null {
    if (!this.scanned) return null;
    const skill = this.loader.get(name);
    if (!skill) return null;
    if (!this.state.isActivated(name)) return null;
    return skill;
  }

  /**
   * 用户显式触发时的取用（斜杠命令）：
   *   已禁用 → null（禁用后不再能使用）；未激活 → 仍可取（调用方随后显式激活）。
   */
  loadForUser(name: string): LoadedSkill | null {
    if (!this.scanned) return null;
    if (this.state.isDisabled(name)) return null;
    return this.loader.get(name) ?? null;
  }

  /** 最近一次 scan 的诊断（坏文件 / 覆盖 / 命名告警） */
  diagnostics(): readonly SkillDiagnostic[] {
    return this.scanned ? this.loader.diagnostics() : [];
  }

  /**
   * 注入到 system prompt 的轻量元数据（§9.8 catalog 段）：
   *   每条约 40-80 tokens；instructions 按需加载（matchTrigger / activate 时）。
   * DSH 语义：`disable-model-invocation: true` 的技能不进入模型可见目录。
   */
  catalogForInjection(): Array<{
    name: string;
    displayName: string;
    description: string;
    whenToUse?: string;
    whenNotToUse?: string;
    disableModelInvocation?: boolean;
    userInvocable?: boolean;
  }> {
    if (!this.scanned) return [];
    return (
      this.loader
        .catalogForInjection()
        .filter((s) => s.disableModelInvocation !== true)
        // §19 M4-09 修复：只有「已激活且未禁用」的 skill 进入模型可见目录
        .filter((s) => this.state.isActivated(s.name))
    );
  }

  /**
   * 触发匹配（§9.8 classifier 占位 —— 简化 jaccard）；M4-10 接 classifier 后可替换。
   *   §19 M4-09 修复：只对「已激活且未禁用」的 skill 匹配 —— 自动激活不会
   *   把用户未激活的 skill 拉起来。
   */
  matchTrigger(query: string, threshold?: number): Array<{ name: string; score: number }> {
    if (!this.scanned) return [];
    return this.loader.matchTrigger(query, threshold).filter((h) => this.state.isActivated(h.name));
  }

  /**
   * 显式激活（设置页「激活」按钮 / 用户斜杠命令）。
   *   - 未找到 / 未扫描 / 已禁用 → null
   *   - 成功 → 写入持久化状态 + 内存状态，立即对模型生效
   * 返回激活后的 skill 完整内容（含 instructions 正文）。
   */
  activate(name: string): LoadedSkill | null {
    if (!this.scanned) return null;
    const skill = this.loader.get(name);
    if (!skill) return null;
    // 禁用优先：已禁用的 skill 不可激活
    if (this.state.isDisabled(name)) return null;
    this.state.setActivated(name, true);
    this.loader.activate(name);
    this.persistState();
    return skill;
  }

  /** 「已激活」= 模型可用（已激活且未禁用） */
  isActivated(name: string): boolean {
    return this.state.isActivated(name);
  }

  /** 取消激活（模型侧立即不可见 / 不可 load） */
  deactivate(name: string): void {
    this.state.setActivated(name, false);
    if (this.scanned) this.loader.deactivate(name);
    this.persistState();
  }

  /**
   * 禁用 skill（用户显式禁用）。
   *   禁用后：模型完全不可见 / 不可 load / classifier 不再匹配 / 斜杠命令不可用；
   *   同时取消激活（避免「禁用 + 已激活」矛盾态）。
   */
  disable(name: string): boolean {
    if (!this.scanned) return false;
    const skill = this.loader.get(name);
    if (!skill) return false;
    this.state.setDisabled(name, true);
    this.loader.deactivate(name);
    this.persistState();
    return true;
  }

  /** 解除禁用（恢复为「未激活」—— 需用户再点激活才能被模型使用） */
  enable(name: string): boolean {
    if (!this.scanned) return false;
    const skill = this.loader.get(name);
    if (!skill) return false;
    this.state.setDisabled(name, false);
    this.persistState();
    return true;
  }

  /** 已激活的全部 skill（instructions 正文供 caller 拼接到上下文） */
  activatedInstructions(): Array<LoadedSkill> {
    if (!this.scanned) return [];
    return this.loader.list().filter((s) => this.state.isActivated(s.name));
  }

  /**
   * 把每个已激活 skill 转成 slash command（kind='skill'）。
   * §14.6 第 15 项 '/skill <name>' 命令已内置；本方法把每个 skill 也注册为可调用命令。
   * 与 M4-11（16 个内置命令 handler 路由）正交 —— caller 把结果传给 SlashCommandRegistry。
   */
  buildSkillSlashCommands(): SlashCommand[] {
    if (!this.scanned) return [];
    return (
      this.loader
        .list()
        // 禁用优先：已禁用的 skill 不注册斜杠命令
        .filter((s) => !this.state.isDisabled(s.name))
        .filter((s) => s.userInvocable !== false)
        .map((s) => ({
          name: s.name,
          description: s.description,
          args: [],
          kind: 'skill' as const,
          skillName: s.name,
        }))
    );
  }

  /** 给上层做 catalog 视图用：name / origin / displayName / description / whenToUse / whenNotToUse / triggers */
  catalogView(): Array<{
    name: string;
    origin: SkillOrigin;
    displayName: string;
    description: string;
    whenToUse?: string;
    whenNotToUse?: string;
    disableModelInvocation?: boolean;
    userInvocable?: boolean;
    resourceCount?: number;
    triggers: readonly string[];
    activated: boolean;
    /** 用户显式禁用（§19 M4-09 修复：禁用优先级高于激活） */
    disabled: boolean;
    source: string;
  }> {
    if (!this.scanned) return [];
    return this.loader.list().map((s) => ({
      name: s.name,
      origin: s.origin,
      displayName: s.displayName,
      description: s.description,
      ...(s.whenToUse ? { whenToUse: s.whenToUse } : {}),
      ...(s.whenNotToUse ? { whenNotToUse: s.whenNotToUse } : {}),
      ...(s.disableModelInvocation === true ? { disableModelInvocation: true } : {}),
      ...(s.userInvocable === false ? { userInvocable: false } : {}),
      ...(s.resources.length > 0 ? { resourceCount: s.resources.length } : {}),
      triggers: s.triggers,
      activated: this.state.isActivated(s.name),
      disabled: this.state.isDisabled(s.name),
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

function buildLegacySearchDirs(opts: SkillsLoaderRuntimeDeps): SkillsSearchDir[] {
  const dirs: SkillsSearchDir[] = [];
  if (opts.builtinDir) dirs.push({ path: opts.builtinDir, origin: 'builtin' });
  if (opts.userDir) dirs.push({ path: opts.userDir, origin: 'user' });
  if (opts.projectDir) dirs.push({ path: opts.projectDir, origin: 'user' });
  return dirs;
}

/**
 * DeepSeek Harness 兼容的默认搜索目录（优先级由低到高，同名后者覆盖前者）：
 *   builtin                      → <dataDir>/skills/builtin
 *   ~/.agents/skills             → 跨工具 / 跨项目的用户级兜底
 *   ~/.dsh/skills                → 用户级
 *   <workspace>/.shanhai/skills  → 山海自有项目级目录
 *   <workspace>/.agents/skills   → AGENTS 规范项目级目录
 *   <workspace>/.dsh/skills      → DSH 项目级目录（最高优先级）
 * 目录不存在时由 scan 静默跳过。
 */
export function defaultDshSearchDirs(opts: {
  dataDir: string;
  workspaceRoot: string;
  homeDir?: string;
}): SkillsSearchDir[] {
  const home = opts.homeDir ?? homedir();
  return [
    { path: path.join(opts.dataDir, 'skills', 'builtin'), origin: 'builtin' },
    { path: path.join(home, '.agents', 'skills'), origin: 'user' },
    { path: path.join(home, '.dsh', 'skills'), origin: 'user' },
    { path: path.join(opts.workspaceRoot, '.shanhai', 'skills'), origin: 'user' },
    { path: path.join(opts.workspaceRoot, '.agents', 'skills'), origin: 'user' },
    { path: path.join(opts.workspaceRoot, '.dsh', 'skills'), origin: 'user' },
  ];
}

/** Node 文件系统实现（基于 node:fs/promises）—— 可被测试替身覆盖 */
export function createNodeSkillsFileSystem(): SkillsFileSystem {
  return {
    async exists(p: string): Promise<boolean> {
      // 注意：必须用 stat 而不是 readdir —— readdir 对「文件」会抛 ENOTDIR，
      //   导致 <name>/SKILL.md 这类目录式技能被误判为不存在而静默跳过。
      try {
        await stat(p);
        return true;
      } catch {
        return false;
      }
    },
    async readFile(p: string): Promise<string> {
      return readFile(p, 'utf-8');
    },
    async listDir(p: string): Promise<string[]> {
      // 同时返回目录与文件：目录式 <name>/SKILL.md 与单文件式 <name>.md 都支持。
      const entries = await readdir(p, { withFileTypes: true });
      return entries
        .filter((e) => e.isDirectory() || e.isFile() || e.isSymbolicLink())
        .map((e) => e.name);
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

  /** 测试用：新增 / 覆盖一个文件（驱动 reload 场景） */
  setFile(p: string, content: string): void {
    this.root.set(p.replace(/\\/g, '/'), { kind: 'file', content });
  }

  async exists(p: string): Promise<boolean> {
    return this.findEntry(p) !== null;
  }
  async readFile(p: string): Promise<string> {
    const e = this.findEntry(p);
    if (e?.kind !== 'file') throw new Error(`not a file: ${p}`);
    return e.content ?? '';
  }
  async listDir(p: string): Promise<string[]> {
    const exact = this.findEntry(p);
    // 显式登记为 file 的键不是目录 → 抛错（资源遍历据此区分文件 / 目录）
    if (exact?.kind === 'file') throw new Error(`not a dir: ${p}`);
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
