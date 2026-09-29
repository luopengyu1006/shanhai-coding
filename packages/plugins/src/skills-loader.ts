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
  SkillFrontmatter,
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
  searchDirs: string[]; // [builtinDir, userDir, projectDir]
  fs: SkillsFileSystem;
  // 当前已激活技能名（防止重复激活）
  activatedSkills?: Set<string>;
}

export interface LoadedSkill extends SkillDefinition {
  // 用于 system 注入的元数据（轻量）
  catalog: {
    name: string;
    displayName: string;
    description: string;
    whenNotToUse?: string;
  };
  // 文件路径（用于调试）
  source: string;
}

export class SkillsLoader {
  private readonly skills = new Map<string, LoadedSkill>();
  private readonly dirs: string[];
  private readonly fs: SkillsFileSystem;
  private readonly activatedSkills: Set<string>;

  constructor(opts: SkillsLoaderOptions) {
    this.dirs = opts.searchDirs;
    this.fs = opts.fs;
    this.activatedSkills = opts.activatedSkills ?? new Set<string>();
  }

  async scan(): Promise<LoadedSkill[]> {
    for (const dir of this.dirs) {
      if (!(await this.fs.exists(dir))) continue;
      const entries = await this.fs.listDir(dir);
      for (const entry of entries) {
        const skillDir = `${dir}/${entry}`;
        const skillFile = `${skillDir}/SKILL.md`;
        if (!(await this.fs.exists(skillFile))) continue;
        try {
          const raw = await this.fs.readFile(skillFile);
          const skill = parseSkillFile(raw, entry, skillFile, inferOrigin(dir, this.dirs));
          if (skill) this.skills.set(skill.name, skill);
        } catch {}
      }
    }
    return [...this.skills.values()];
  }

  list(): LoadedSkill[] {
    return [...this.skills.values()];
  }

  get(name: string): LoadedSkill | undefined {
    return this.skills.get(name);
  }

  // §9.8 system 注入：仅 name + description + whenNotToUse（轻量）
  catalogForInjection(): Array<{
    name: string;
    displayName: string;
    description: string;
    whenNotToUse?: string;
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
export type SlashCommandHandlerResult = {
  // 给用户看的文本（CLI 直接打印；UI 在输入框附近提示）
  text: string;
  // 可选：触发副作用事件（标记前端组件刷新等）
  refresh?: 'memory' | 'session' | 'budget' | 'config' | null;
  // 可选：弹出 UI（modal / confirm）
  prompt?: 'confirm_yolo' | 'pick_session' | 'pick_memory' | null;
};

export type SlashCommandHandler = (
  cmd: SlashCommand,
  args: readonly string[],
) => Promise<SlashCommandHandlerResult>;

export interface SlashCommandRegistryOptions {
  // 额外命令（如 plugin / skill 注入）
  extras?: SlashCommand[];
  // M4-11：可选 handler 路由表。键是 BuiltinSlashAction，值是 handler。
  // 不传则 invoke() 返回「no handler registered」。
  handlers?: Partial<Record<import('@shanhai/contracts').BuiltinSlashAction, SlashCommandHandler>>;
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

  constructor(opts: SlashCommandRegistryOptions = {}) {
    for (const c of DEFAULT_SLASH_COMMANDS) this.commands.set(c.name, c);
    for (const c of opts.extras ?? []) this.commands.set(c.name, c);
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
function parseSkillFile(
  raw: string,
  _name: string,
  path: string,
  origin: SkillOrigin,
): LoadedSkill | null {
  // 简化 front-matter（--- ... ---）
  if (!raw.startsWith('---')) return null;
  const end = raw.indexOf('\n---', 3);
  if (end < 0) return null;
  const fmRaw = raw.slice(3, end).trim();
  const body = raw.slice(end + 4).trim();

  const fm = parseFrontmatter(fmRaw);
  if (!fm.name || !fm.displayName || !fm.description) return null;

  return {
    name: fm.name,
    displayName: fm.displayName,
    description: fm.description,
    triggers: fm.triggers ?? [],
    instructions: body,
    ...(fm.allowedTools ? { allowedTools: fm.allowedTools } : {}),
    ...(fm.whenNotToUse ? { whenNotToUse: fm.whenNotToUse } : {}),
    origin,
    catalog: {
      name: fm.name,
      displayName: fm.displayName,
      description: fm.description,
      ...(fm.whenNotToUse ? { whenNotToUse: fm.whenNotToUse } : {}),
    },
    source: path,
  };
}

function parseFrontmatter(
  raw: string,
): Partial<SkillFrontmatter> & { triggers?: string[]; allowedTools?: string[] } {
  const out: Partial<SkillFrontmatter> & { triggers?: string[]; allowedTools?: string[] } = {};
  for (const line of raw.split('\n')) {
    const m = line.match(/^([a-zA-Z_]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1] ?? '';
    const value = (m[2] ?? '').trim();
    switch (key) {
      case 'name':
        out.name = value;
        break;
      case 'displayName':
        out.displayName = value;
        break;
      case 'description':
        out.description = value;
        break;
      case 'whenNotToUse':
        out.whenNotToUse = value;
        break;
      case 'triggers': {
        // 简化的 YAML 数组：[a, b] 或 a, b
        const inner = value.replace(/^\[/, '').replace(/\]$/, '');
        out.triggers = inner
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      }
      case 'allowedTools': {
        const inner = value.replace(/^\[/, '').replace(/\]$/, '');
        out.allowedTools = inner
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      }
    }
  }
  return out;
}

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9一-鿿]+/)
    .filter((t) => t.length > 0);
}

function inferOrigin(dir: string, dirs: string[]): SkillOrigin {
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
