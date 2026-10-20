// SPEC §9.8 / §19 M4-09 / M4-10 — Skills 加载器 + 自动激活
//   §9.8 Skill 加载策略：
//     1) 启动时**仅**将 name + description + whenNotToUse 注入 system（每个约 40-80 tokens）
//     2) instructions 正文按需加载（分类器判定或 /skill-name 触发）
//     3) 内置 skills 存放 resources/skills/<name>/SKILL.md
//     4) 用户 skills 存放 <userData>/skills/ 与 <workspace>/.shanhai/skills/
//     5) front-matter 解析（YAML 简化版）
//
//   §9.8 触发：
//     * 自动激活：triggers 关键词匹配 + classifier 打分（占位用 jaccard）
//     * 显式激活：/skill-name 触发
//
// §3.2 DI：纯运行时 + 文件系统抽象

import type {
  BuiltinSlashAction,
  SkillDefinition,
  SkillOrigin,
  SlashCommand,
  SlashCommandKind,
} from '@shanhai/contracts';

// ─── 1. 文件系统抽象 ──────────────────────────────────
export interface SkillsFileSystem {
  exists(path: string): Promise<boolean>;
  readFile(path: string): Promise<string>;
  listDir(path: string): Promise<string[]>;
}

// ─── 2. SkillsLoader ──────────────────────────────────
export interface SkillsLoaderOptions {
  searchDirs: string[]; // 低优先级 → 高优先级（后扫到的同名 skill 覆盖先扫到的）
  fs: SkillsFileSystem;
  // 与 searchDirs 对齐的 origin；缺省时按「第一个目录 builtin，其余 user」推断
  dirOrigins?: SkillOrigin[];
  // 当前已激活技能名（防止重复激活）
  activatedSkills?: Set<string>;
}

/** 扫描诊断：坏文件 / 覆盖 / 命名不规范等，用于 UI 与日志排障（不再静默丢弃）。 */
export interface SkillDiagnostic {
  path: string;
  code: 'read_error' | 'invalid_frontmatter' | 'invalid_name' | 'overridden';
  message: string;
}

export interface LoadedSkill extends SkillDefinition {
  // 用于 system 注入的元数据（轻量）
  catalog: {
    name: string;
    displayName: string;
    description: string;
    whenToUse?: string;
    whenNotToUse?: string;
    disableModelInvocation?: boolean;
    userInvocable?: boolean;
  };
  /** 目录式技能的根目录（单文件式为空字符串）；供模型读取 references / scripts */
  directory: string;
  /** 技能目录下的资源文件（相对路径，最多 50 个） */
  resources: string[];
  // 文件路径（用于调试）
  source: string;
}

export class SkillsLoader {
  private readonly skills = new Map<string, LoadedSkill>();
  private readonly dirs: string[];
  private readonly fs: SkillsFileSystem;
  private readonly activatedSkills: Set<string>;
  private readonly dirOrigins: SkillOrigin[] | null;
  private scanDiagnostics: SkillDiagnostic[] = [];

  constructor(opts: SkillsLoaderOptions) {
    this.dirs = opts.searchDirs;
    this.fs = opts.fs;
    this.activatedSkills = opts.activatedSkills ?? new Set<string>();
    this.dirOrigins = opts.dirOrigins ?? null;
  }

  /**
   * 扫描全部搜索目录（支持两种布局，与 DeepSeek Harness 对齐）：
   *   - `<dir>/<skill-name>/SKILL.md`（目录式）
   *   - `<dir>/<skill-name>.md`（单文件式）
   * 同名 skill：后扫描的目录覆盖先扫描的（searchDirs 顺序即优先级，由低到高）。
   * 重复调用等价于 reload：清空后重扫，保留仍存在的已激活项。
   */
  async scan(): Promise<LoadedSkill[]> {
    this.skills.clear();
    this.scanDiagnostics = [];
    for (const dir of this.dirs) {
      if (!(await this.fs.exists(dir))) continue;
      let entries: string[];
      try {
        entries = await this.fs.listDir(dir);
      } catch (e) {
        this.scanDiagnostics.push({
          path: dir,
          code: 'read_error',
          message: `cannot list skill dir: ${(e as Error).message}`,
        });
        continue;
      }
      for (const entry of sortSkillEntries(entries)) {
        const origin = inferOrigin(dir, this.dirs, this.dirOrigins);
        if (entry.toLowerCase().endsWith('.md')) {
          await this.loadSkillFile(`${dir}/${entry}`, entry.replace(/\.md$/i, ''), origin);
        } else {
          const skillFile = `${dir}/${entry}/SKILL.md`;
          if (!(await this.fs.exists(skillFile))) continue;
          await this.loadSkillFile(skillFile, entry, origin, `${dir}/${entry}`);
        }
      }
    }
    // 文件被删除后，清掉悬空的激活标记（避免 activatedInstructions 返回已不存在的项）
    for (const name of [...this.activatedSkills]) {
      if (!this.skills.has(name)) this.activatedSkills.delete(name);
    }
    return [...this.skills.values()];
  }

  private async loadSkillFile(
    path: string,
    baseName: string,
    origin: SkillOrigin,
    skillDir?: string,
  ): Promise<void> {
    let raw: string;
    try {
      raw = await this.fs.readFile(path);
    } catch (e) {
      this.scanDiagnostics.push({
        path,
        code: 'read_error',
        message: (e as Error).message,
      });
      return;
    }
    const skill = parseSkillFile(raw, baseName, path, origin, this.scanDiagnostics);
    if (!skill) return;
    if (skillDir !== undefined) {
      skill.directory = skillDir;
      skill.resources = await this.collectResources(skillDir);
    }
    const previous = this.skills.get(skill.name);
    if (previous) {
      this.scanDiagnostics.push({
        path,
        code: 'overridden',
        message: `skill "${skill.name}" from ${previous.source} overridden by ${path}`,
      });
    }
    this.skills.set(skill.name, skill);
  }

  /**
   * 递归收集技能目录下的资源文件（DSH references / scripts / assets）。
   * 软上限 50 个 + 深度 3，避免大仓库被拖慢；读目录失败视为文件继续。
   */
  private async collectResources(skillDir: string): Promise<string[]> {
    const out: string[] = [];
    const walk = async (abs: string, rel: string, depth: number): Promise<void> => {
      if (out.length >= 50 || depth > 3) return;
      let entries: string[];
      try {
        entries = await this.fs.listDir(abs);
      } catch {
        return;
      }
      for (const entry of [...entries].sort()) {
        if (out.length >= 50) return;
        const childAbs = `${abs}/${entry}`;
        const childRel = rel.length > 0 ? `${rel}/${entry}` : entry;
        if (depth === 0 && entry === 'SKILL.md') continue;
        let children: string[] | null = null;
        try {
          children = await this.fs.listDir(childAbs);
        } catch {
          children = null;
        }
        if (children === null) {
          out.push(childRel);
        } else {
          await walk(childAbs, childRel, depth + 1);
        }
      }
    };
    await walk(skillDir, '', 0);
    return out;
  }

  /** 最近一次 scan 的诊断（空数组表示全部解析成功）。 */
  diagnostics(): readonly SkillDiagnostic[] {
    return this.scanDiagnostics;
  }

  list(): LoadedSkill[] {
    return [...this.skills.values()];
  }

  get(name: string): LoadedSkill | undefined {
    return this.skills.get(name);
  }

  // §9.8 system 注入：仅 name + description + whenToUse / whenNotToUse（轻量）
  catalogForInjection(): Array<{
    name: string;
    displayName: string;
    description: string;
    whenToUse?: string;
    whenNotToUse?: string;
    disableModelInvocation?: boolean;
    userInvocable?: boolean;
  }> {
    return [...this.skills.values()].map((s) => s.catalog);
  }

  // ─── 自动激活判定（§9.8 classifier 占位）──────────
  // 简化版 jaccard 触发匹配；M5-22 接 classifier 模型后替换
  matchTrigger(query: string, threshold = 0.3): Array<{ name: string; score: number }> {
    const qTokens = tokenize(query);
    if (qTokens.length === 0) return [];
    const out: Array<{ name: string; score: number }> = [];
    for (const skill of this.skills.values()) {
      let best = 0;
      for (const trigger of skill.triggers) {
        const tTokens = tokenize(trigger);
        if (tTokens.length === 0) continue;
        const inter = qTokens.filter((t) => tTokens.includes(t)).length;
        const union = new Set([...qTokens, ...tTokens]).size;
        const score = union === 0 ? 0 : inter / union;
        if (score > best) best = score;
      }
      if (best >= threshold) {
        out.push({ name: skill.name, score: best });
      }
    }
    return out.sort((a, b) => b.score - a.score);
  }

  // ─── 显式激活 ─────────────────────────────────────
  activate(name: string): LoadedSkill | null {
    const skill = this.skills.get(name);
    if (!skill) return null;
    this.activatedSkills.add(name);
    return skill;
  }

  isActivated(name: string): boolean {
    return this.activatedSkills.has(name);
  }

  deactivate(name: string): void {
    this.activatedSkills.delete(name);
  }
}

// ─── 3. SlashCommands 注册表（§9.8 + §14.6）─────────────
// M4-11：扩到 §14.6 全部 16 个内置命令 + 内置 action 路由表。
export const DEFAULT_SLASH_COMMANDS: SlashCommand[] = [
  // 1) clear
  {
    name: 'clear',
    description: '清空当前会话上下文',
    args: [],
    kind: 'builtin',
    builtinAction: 'clear',
  },
  // 2) compact
  {
    name: 'compact',
    description: '手动触发上下文压缩',
    args: [],
    kind: 'builtin',
    builtinAction: 'compact',
  },
  // 3) model
  {
    name: 'model',
    description: '切换当前模型',
    args: [{ name: 'name', required: true, description: '模型名' }],
    kind: 'builtin',
    builtinAction: 'model',
  },
  // 4) budget
  {
    name: 'budget',
    description: '查看当前 run 预算',
    args: [],
    kind: 'builtin',
    builtinAction: 'budget',
  },
  // 5) rollback
  {
    name: 'rollback',
    description: '回滚到最近 checkpoint',
    args: [],
    kind: 'builtin',
    builtinAction: 'rollback',
  },
  // 6) memory
  { name: 'memory', description: '记忆面板', args: [], kind: 'builtin', builtinAction: 'memory' },
  // 7) status
  {
    name: 'status',
    description: '会话 / 索引 / 预算 / 模型状态',
    args: [],
    kind: 'builtin',
    builtinAction: 'status',
  },
  // 8) fork
  {
    name: 'fork',
    description: '从当前会话分叉一条新会话',
    args: [{ name: 'at', required: false, description: '从哪个 message seq 分叉' }],
    kind: 'builtin',
    builtinAction: 'fork',
  },
  // 9) label
  {
    name: 'label',
    description: '给当前会话加标签',
    args: [{ name: 'tag', required: true, description: '标签名' }],
    kind: 'builtin',
    builtinAction: 'label',
  },
  // 10) export
  {
    name: 'export',
    description: '导出当前会话',
    args: [{ name: 'format', required: false, description: 'md | json（默认 md）' }],
    kind: 'builtin',
    builtinAction: 'export',
  },
  // 11) import
  {
    name: 'import',
    description: '从文件导入会话',
    args: [{ name: 'path', required: true, description: 'md/json 文件路径' }],
    kind: 'builtin',
    builtinAction: 'import',
  },
  // 12) yolo
  {
    name: 'yolo',
    description: '切换 YOLO 模式（on/off）',
    args: [{ name: 'state', required: false, description: 'on | off' }],
    kind: 'builtin',
    builtinAction: 'yolo',
  },
  // 13) budget-set
  {
    name: 'budget-set',
    description: '设置当前 run 预算',
    args: [
      { name: 'usd', required: false, description: '美元上限' },
      { name: 'tokens', required: false, description: 'token 上限' },
    ],
    kind: 'builtin',
    builtinAction: 'budget-set',
  },
  // 14) memory-list
  {
    name: 'memory-list',
    description: '列出记忆条目（按 layer/kind/status 过滤）',
    args: [
      { name: 'layer', required: false, description: 'longterm | project | working' },
      { name: 'status', required: false, description: 'candidate | active | archived' },
    ],
    kind: 'builtin',
    builtinAction: 'memory-list',
  },
  // 15) skill
  {
    name: 'skill',
    description: '显式激活一个 skill',
    args: [{ name: 'name', required: true, description: 'skill 名（与目录同名）' }],
    kind: 'builtin',
    builtinAction: 'skill',
  },
  // 16) help
  {
    name: 'help',
    description: '列出所有斜杠命令',
    args: [],
    kind: 'builtin',
    builtinAction: 'help',
  },
];

// M4-11：路由层契约 —— 每个 builtinAction 关联一个 handler（异步返回文本结果）。
// handler 由调用方注入（runtime / desktop）。plugins 包只负责注册表 + 路由 + invoke。
// 返回值是结构化结果，UI / CLI 都可消费。
import type { SlashCommandHandler, SlashCommandHandlerResult } from '@shanhai/contracts';

export type { SlashCommandHandler, SlashCommandHandlerResult } from '@shanhai/contracts';

export interface SlashCommandRegistryOptions {
  // 额外命令（如 plugin / skill 注入）
  extras?: SlashCommand[];
  // M4-11：可选 handler 路由表。键是 BuiltinSlashAction，值是 handler。
  // 不传则 invoke() 返回「no handler registered」。
  handlers?: Partial<Record<import('@shanhai/contracts').BuiltinSlashAction, SlashCommandHandler>>;
  // DeepSeek Harness 式：`/<skill-name>` 命令的 handler（加载并返回 skill 正文）
  skillHandler?: SlashCommandHandler;
}

export class SlashCommandRegistry {
  private readonly commands = new Map<string, SlashCommand>();
  private readonly handlers: Map<
    import('@shanhai/contracts').BuiltinSlashAction,
    SlashCommandHandler
  > = new Map();
  // H-3 / ADR-0030：MCP prompt kind 的斜杠命令专用 handler —— invoke 时直调 bridge.getPrompt
  //   渲染真实 messages 文本（不是只返 `/<name>` template）
  private readonly promptHandlers = new Map<string, SlashCommandHandler>();
  private readonly skillHandler: SlashCommandHandler | undefined;

  constructor(opts: SlashCommandRegistryOptions = {}) {
    for (const c of DEFAULT_SLASH_COMMANDS) this.commands.set(c.name, c);
    for (const c of opts.extras ?? []) this.commands.set(c.name, c);
    this.skillHandler = opts.skillHandler;
    if (opts.handlers) {
      for (const [action, handler] of Object.entries(opts.handlers)) {
        if (handler) this.handlers.set(action as never, handler);
      }
    }
  }

  register(cmd: SlashCommand): void {
    if (this.commands.has(cmd.name)) {
      throw new Error(`slash command already registered: ${cmd.name}`);
    }
    this.commands.set(cmd.name, cmd);
  }

  unregister(name: string): void {
    this.commands.delete(name);
  }

  list(): SlashCommand[] {
    return [...this.commands.values()];
  }

  get(name: string): SlashCommand | undefined {
    return this.commands.get(name);
  }

  // §9.8 MCP prompts → 斜杠命令映射
  registerFromMcpPrompt(
    promptName: string,
    description: string,
    args: Array<{ name: string; required: boolean; description: string }>,
  ): void {
    const kind: SlashCommandKind = 'prompt';
    this.commands.set(promptName, {
      name: promptName,
      description,
      args,
      kind,
      template: `/${promptName}`,
    });
  }

  // H-3 / ADR-0030：注册 MCP prompt 斜杠命令 + 渲染 handler
  //   handler 在 invoke('/mcp__<serverId>__<prompt>') 时被调，输入 args=token 数组，返 {text: '...'}
  //   通常 handler 包一层解析 token → { [arg.name]: value } → bridge.getPrompt(serverId, name, args)
  //   → 把 messages[] 文本拼成单字符串返回。
  registerFromMcpPromptWithHandler(
    promptName: string,
    description: string,
    args: Array<{ name: string; required: boolean; description: string }>,
    handler: SlashCommandHandler,
  ): void {
    this.registerFromMcpPrompt(promptName, description, args);
    this.promptHandlers.set(promptName, handler);
  }

  // 测试 / 内部用：取出已注册的 prompt handler
  getPromptHandler(name: string): SlashCommandHandler | undefined {
    return this.promptHandlers.get(name);
  }

  // M4-11：注册/替换某个 builtinAction 的 handler
  registerHandler(action: BuiltinSlashAction, handler: SlashCommandHandler): void {
    this.handlers.set(action, handler);
  }

  hasHandler(action: BuiltinSlashAction): boolean {
    return this.handlers.has(action);
  }

  // M4-11：路由 — 解析 /name arg1 arg2 → 找命令 → 必填校验 → 调 handler
  async invoke(line: string): Promise<SlashCommandHandlerResult> {
    const trimmed = line.trim().replace(/^\//, '');
    if (trimmed.length === 0) {
      return { text: 'empty command; type /help for the list' };
    }
    const tokens = trimmed.split(/\s+/);
    const name = tokens[0] ?? '';
    const args = tokens.slice(1);
    const cmd = this.commands.get(name);
    if (!cmd) {
      return { text: `unknown command: /${name}. Try /help.` };
    }
    const handled = await this.dispatchCmd(cmd, name, args);
    if (handled) return handled;
    if (cmd.kind === 'skill' && cmd.skillName) {
      if (this.skillHandler) return await this.skillHandler(cmd, args);
      return { text: `activate skill: ${cmd.skillName}` };
    }
    if (!cmd.builtinAction) {
      return { text: `no builtin action for /${name}` };
    }
    const missing = findFirstMissingRequired(cmd, args);
    if (missing !== null) {
      return {
        text: `missing required arg: ${missing}\nusage: /${name} ${cmd.args
          .map((a) => (a.required ? `<${a.name}>` : `[${a.name}]`))
          .join(' ')}`,
      };
    }
    const handler = this.handlers.get(cmd.builtinAction);
    if (!handler) {
      return { text: `no handler registered for builtin action: ${cmd.builtinAction}` };
    }
    return await handler(cmd, args);
  }

  // H-3 / ADR-0030：拆 cognitive complexity
  //   优先尝试 prompt handler（真渲染 messages），fallback 旧 template 路径
  private async dispatchCmd(
    cmd: SlashCommand,
    name: string,
    args: readonly string[],
  ): Promise<SlashCommandHandlerResult | null> {
    if (cmd.kind !== 'prompt') return null;
    const promptHandler = this.promptHandlers.get(name);
    if (promptHandler) return await promptHandler(cmd, args);
    if (cmd.template) return { text: cmd.template };
    return null;
  }
}

// H-3 / ADR-0030：拆 cognitive complexity —— required args 校验独立函数
function findFirstMissingRequired(cmd: SlashCommand, args: readonly string[]): string | null {
  for (const arg of cmd.args) {
    if (arg.required && !args.includes(arg.name) && args.length < cmd.args.length) {
      return arg.name;
    }
  }
  return null;
}

// ─── 4. 工具函数 ─────────────────────────────────────
// DSH 兼容：目录式 `<name>/SKILL.md` 与单文件式 `<name>.md` 并存时，
//   先处理单文件、再处理目录（同目录下目录式优先）。
function sortSkillEntries(entries: readonly string[]): string[] {
  return [...entries].sort((a, b) => {
    const aFile = a.toLowerCase().endsWith('.md') ? 0 : 1;
    const bFile = b.toLowerCase().endsWith('.md') ? 0 : 1;
    if (aFile !== bFile) return aFile - bFile;
    return a.localeCompare(b);
  });
}

function splitFrontmatter(raw: string): { frontmatter: string; body: string } | null {
  const normalized = raw.replace(/^\uFEFF/, '');
  const lines = normalized.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return null;
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]?.trim() === '---') {
      end = i;
      break;
    }
  }
  if (end < 0) return null;
  return {
    frontmatter: lines.slice(1, end).join('\n'),
    body: lines
      .slice(end + 1)
      .join('\n')
      .trim(),
  };
}

function parseSkillFile(
  raw: string,
  _baseName: string,
  path: string,
  origin: SkillOrigin,
  diagnostics: SkillDiagnostic[],
): LoadedSkill | null {
  const split = splitFrontmatter(raw);
  if (!split) {
    diagnostics.push({
      path,
      code: 'invalid_frontmatter',
      message: 'missing or unterminated YAML frontmatter (--- ... ---)',
    });
    return null;
  }
  const fm = parseFrontmatter(split.frontmatter);
  if (!fm.name) {
    diagnostics.push({
      path,
      code: 'invalid_frontmatter',
      message: 'frontmatter.name is required',
    });
    return null;
  }
  if (!fm.description) {
    diagnostics.push({
      path,
      code: 'invalid_frontmatter',
      message: 'frontmatter.description is required',
    });
    return null;
  }
  // DSH 约定 kebab-case；不合法只告警、不丢弃（兼容既有用户 skill）
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(fm.name)) {
    diagnostics.push({
      path,
      code: 'invalid_name',
      message: `skill name "${fm.name}" should be kebab-case (e.g. my-skill)`,
    });
  }
  const displayName = fm.displayName ?? fm.name;
  return {
    name: fm.name,
    displayName,
    description: fm.description,
    triggers: fm.triggers ?? [],
    instructions: split.body,
    ...(fm.allowedTools ? { allowedTools: fm.allowedTools } : {}),
    ...(fm.whenToUse ? { whenToUse: fm.whenToUse } : {}),
    ...(fm.whenNotToUse ? { whenNotToUse: fm.whenNotToUse } : {}),
    ...(fm.disableModelInvocation === true ? { disableModelInvocation: true } : {}),
    ...(fm.userInvocable === false ? { userInvocable: false } : {}),
    origin,
    catalog: {
      name: fm.name,
      displayName,
      description: fm.description,
      ...(fm.whenToUse ? { whenToUse: fm.whenToUse } : {}),
      ...(fm.whenNotToUse ? { whenNotToUse: fm.whenNotToUse } : {}),
      ...(fm.disableModelInvocation === true ? { disableModelInvocation: true } : {}),
      ...(fm.userInvocable === false ? { userInvocable: false } : {}),
    },
    directory: '',
    resources: [],
    source: path,
  };
}

interface ParsedFrontmatter {
  name?: string;
  displayName?: string;
  description?: string;
  whenToUse?: string;
  whenNotToUse?: string;
  triggers?: string[];
  allowedTools?: string[];
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
}

/**
 * 轻量 YAML frontmatter 解析（支持 DSH / Claude Skill 常见写法）：
 *   - `key: value` / `key: "quoted: value"` / `key: '...'`
 *   - 行内数组 `[a, b]` 与逗号串 `a, b`
 *   - 列表项 `- a`（下一行起）
 *   - 块标量 `key: |` / `key: >`（多行 description）
 *   - 键名兼容 camelCase / snake_case / kebab-case（allowed-tools / allowedTools）
 * 未识别的键静默忽略（如 license / metadata）。
 */
function parseFrontmatter(raw: string): ParsedFrontmatter {
  const out: ParsedFrontmatter = {};
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    const m = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = normalizeFrontmatterKey(m[1] ?? '');
    let value = (m[2] ?? '').trim();

    if (/^[|>][+-]?$/.test(value)) {
      const folded = value.startsWith('>');
      const block: string[] = [];
      let j = i + 1;
      for (; j < lines.length; j += 1) {
        const next = lines[j] ?? '';
        if (next.trim().length > 0 && !/^\s/.test(next)) break;
        block.push(next);
      }
      i = j - 1;
      const dedented = dedent(block);
      value = folded
        ? dedented
            .map((l) => l.trim())
            .join(' ')
            .trim()
        : dedented.join('\n').trim();
      assignScalar(out, key, value);
      continue;
    }

    if (value.length === 0) {
      const items: string[] = [];
      let j = i + 1;
      for (; j < lines.length; j += 1) {
        const next = lines[j] ?? '';
        const item = next.match(/^\s*-\s+(.*)$/);
        if (!item) {
          if (next.trim().length === 0) continue;
          break;
        }
        items.push(stripQuotes((item[1] ?? '').trim()));
      }
      i = j - 1;
      assignList(out, key, items);
      continue;
    }

    assignScalar(out, key, stripQuotes(value));
  }
  return out;
}

function normalizeFrontmatterKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, '');
}

function assignScalar(out: ParsedFrontmatter, key: string, value: string): void {
  switch (key) {
    case 'name':
      out.name = value;
      break;
    case 'displayname':
      out.displayName = value;
      break;
    case 'description':
      out.description = value;
      break;
    case 'whentouse':
      out.whenToUse = value;
      break;
    case 'whennottouse':
      out.whenNotToUse = value;
      break;
    case 'disablemodelinvocation':
      out.disableModelInvocation = parseBoolean(value);
      break;
    case 'userinvocable':
      out.userInvocable = parseBoolean(value);
      break;
    case 'triggers':
      out.triggers = parseInlineList(value);
      break;
    case 'allowedtools':
      out.allowedTools = parseInlineList(value);
      break;
    default:
      break;
  }
}

function assignList(out: ParsedFrontmatter, key: string, items: string[]): void {
  if (key === 'triggers') out.triggers = items.filter(Boolean);
  if (key === 'allowedtools') out.allowedTools = items.filter(Boolean);
}

function parseInlineList(value: string): string[] {
  const inner = value.trim().replace(/^\[/, '').replace(/\]$/, '');
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i] ?? '';
    if (quote !== null) {
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
        current += ch + (inner[i + 1] ?? '');
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ',') {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts.map((s) => stripQuotes(s.trim())).filter((s) => s.length > 0);
}

function parseBoolean(value: string): boolean {
  const v = value.trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes' || v === 'on';
}

function stripQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if (first === '"' && last === '"') {
      // YAML 双引号标量与 JSON 转义兼容：还原 \\ 与 \"
      return value.slice(1, -1).replace(/\\(["\\])/g, '$1');
    }
    if (first === "'" && last === "'") {
      // YAML 单引号：'' 表示一个 '
      return value.slice(1, -1).replace(/''/g, "'");
    }
  }
  return value;
}

function dedent(lines: readonly string[]): string[] {
  const indents = lines
    .filter((l) => l.trim().length > 0)
    .map((l) => (l.match(/^\s*/)?.[0] ?? '').length);
  const min = indents.length > 0 ? Math.min(...indents) : 0;
  return lines.map((l) => l.slice(min));
}

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9一-鿿]+/)
    .filter((t) => t.length > 0);
}

function inferOrigin(dir: string, dirs: string[], origins: SkillOrigin[] | null): SkillOrigin {
  const index = dirs.indexOf(dir);
  if (origins !== null && index >= 0) {
    const explicit = origins[index];
    if (explicit !== undefined) return explicit;
  }
  // 第一个目录通常为 builtin
  if (dir === dirs[0]) return 'builtin';
  return 'user';
}

// ─── 5. 工厂 ────────────────────────────────────────
export function createSkillsLoader(opts: SkillsLoaderOptions): SkillsLoader {
  return new SkillsLoader(opts);
}

export function createSlashCommandRegistry(
  opts?: SlashCommandRegistryOptions,
): SlashCommandRegistry {
  return new SlashCommandRegistry(opts);
}

// ─── 6. §14.6 全部 16 个内置命令（默认值由 DEFAULT_SLASH_COMMANDS 提供）──
// 占位：可扩展 register() 增加 builtinAction handler 关联到具体实现
//   * /clear       — MemoryService.clearSessionMemory()
//   * /compact     — Orchestrator.compactContext()
//   * /model       — ModelRouter.setActiveModel()
//   * /budget      — BudgetGovernor.snapshot()
//   * /rollback    — ShadowGit.rollback()
//   * /memory      — MemoryPanel.open()
//   * /status      — Telemetry.status()
//   * /fork        — SessionRepo.fork()
//   * /label       — SessionRepo.label()
//   * /export      — SessionRepo.export()
//   * /import      — SessionRepo.import()
//   * /yolo        — Guard.toggleYolo()
//   * /budget-set  — BudgetGovernor.set()
//   * /memory-list — MemoryService.list()
//   * /skill       — SkillsLoader.activate() (动态)
//   * /help        — SlashCommandRegistry.list()
