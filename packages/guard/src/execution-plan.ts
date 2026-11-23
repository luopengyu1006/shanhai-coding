import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve as resolvePath } from 'node:path';
import type { CommandRiskFlag, PermissionTier, ToolEffect } from '@shanhai/contracts';
import { analyzeCommand, tokenize } from './command-analyzer.ts';
import { normalizePath } from './paths.ts';
import { WorkspaceBinder } from './workspace.ts';

export type PlannedIntent = 'read' | 'write' | 'delete';

export interface PlannedPath {
  raw: string;
  absolute: string;
  intent: PlannedIntent;
  source: string;
}

export interface PlannedCommand {
  raw: string;
  executable: string | null;
  cwd: string;
  readonly: boolean;
  riskFlags: CommandRiskFlag[];
  paths: PlannedPath[];
}

export interface ExecutionPlan {
  toolName: string;
  tier: PermissionTier;
  effectiveTier: PermissionTier;
  paths: PlannedPath[];
  commands: PlannedCommand[];
  unknownSemantics: boolean;
  summary: string;
}

export interface BuildPlanInput {
  toolName: string;
  tier: PermissionTier;
  args: Record<string, unknown> | undefined;
  binder: WorkspaceBinder;
  defaultCwd?: string;
  /**
   * 工具自述的副作用（ToolManifest.effects）。给出时按声明构建计划，
   *   不再从 args 猜路径——这是「生成 / 读取 skill」等目标路径在执行期才算出
   *   的工具能被正确判定的唯一途径。
   */
  effects?: readonly ToolEffect[];
}

const READ_PATH_KEYS = [
  'path',
  'paths',
  'file',
  'files',
  'dir',
  'dirs',
  'root',
  'cwd',
  'script',
  'entry',
  'source',
  'workspaceRoot',
] as const;

const WRITE_PATH_KEYS = ['path', 'paths', 'targets', 'destination', 'file', 'files'] as const;

const FILE_COMMANDS = new Set([
  'cat',
  'head',
  'tail',
  'wc',
  'stat',
  'file',
  'rm',
  'rmdir',
  'mv',
  'cp',
  'mkdir',
  'touch',
  'chmod',
  'chown',
  'tee',
  'less',
  'more',
  'nl',
  'od',
  'xxd',
]);

/**
 * PowerShell 文件操作 cmdlet（步骤 3/4）。
 *   这些 cmdlet 的参数是「裸文件名」而非显式路径（Remove-Item a.txt），
 *   不登记的话 a.txt 不会被识别成路径，也就无法判定删除意图。
 */
const POWERSHELL_FILE_COMMANDS = new Set([
  'remove-item',
  'set-content',
  'add-content',
  'out-file',
  'copy-item',
  'move-item',
  'new-item',
  'rename-item',
  'get-content',
  'get-childitem',
  'select-string',
  'test-path',
  'join-path',
  'resolve-path',
  'split-path',
  // Windows cmd 的文件删除 / 复制，参数同样是裸文件名
  'del',
  'erase',
  'copy',
  'xcopy',
  'robocopy',
  'type',
]);

const STRICT_READONLY = new Set([
  'ls',
  'll',
  'dir',
  'pwd',
  'cat',
  'type',
  'head',
  'tail',
  'wc',
  'file',
  'stat',
  'which',
  'where',
  'echo',
  'printf',
  'date',
  'sort',
  'uniq',
  'cut',
  'tr',
  'grep',
  'rg',
  'fd',
  'find',
  'findstr',
  'more',
  'less',
  'awk',
  'sed',
  'git',
  'tsc',
  'biome',
  'eslint',
  'vitest',
  'jest',
  'npm',
  'pnpm',
  'npx',
  'yarn',
  'bun',
  'node',
  'python',
  'python3',
  'py',
]);

/**
 * PowerShell 只读 cmdlet（步骤 3）。
 *   Windows 上模型大量使用 Get-ChildItem / Select-String 这类写法，
 *   过去因可执行名不在白名单而全部弹窗。
 *   只放行「读」语义前缀：Get-/Select-/Test-/Measure-/Show-；
 *   写 cmdlet（Set-/New-/Remove-/Add-/Out-File/Start-Process…）不在此列。
 */
const POWERSHELL_READONLY_PREFIXES = ['get-', 'select-', 'test-', 'measure-', 'show-'];
const POWERSHELL_READONLY_EXACT = new Set([
  'compare-object',
  'resolve-path',
  'split-path',
  'join-path',
  'write-host',
  'write-output',
  'read-host',
  'out-host',
  // 排版类 cmdlet 只影响展示，不写文件（format 不在磁盘格式化白名单里，命中前缀也不会误放行 format-volume）
  'format-table',
  'format-list',
  'format-wide',
  'format-custom',
  'format-hex',
]);

/**
 * 包管理器只读脚本（步骤 3）。
 *   `pnpm test` / `pnpm vitest run` / `pnpm --filter X test` / `pnpm run lint`
 *   语义相同，过去只有裸 `pnpm test` 命中白名单。
 */
const PACKAGE_MANAGER_READONLY_SCRIPTS = new Set([
  'test',
  'tests',
  'lint',
  'typecheck',
  'type-check',
  'check-types',
  'build',
  'verify',
  'check',
  'list',
  'ls',
  'why',
  'outdated',
  'vitest',
  'jest',
  'tsc',
  'biome',
  'eslint',
]);

/** 包管理器「放行即安全」的顶层子命令（与其后参数无关） */
const PACKAGE_MANAGER_READONLY_SUBCOMMANDS = new Set(['why', 'list', 'ls', 'outdated', 'licenses']);

/** 支持同一套只读脚本判定的包管理器 */
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

const WRITE_COMMANDS = new Set([
  'rm',
  'rmdir',
  'mv',
  'cp',
  'mkdir',
  'touch',
  'chmod',
  'chown',
  'tee',
  'truncate',
  'shred',
]);

/**
 * 删除类可执行体：参数语义是 delete（不可逆）。
 *   与 WRITE_COMMANDS 分开，因为删除需要「强提醒」而写入只需「弱提醒」（步骤 4）。
 */
const DELETE_COMMANDS = new Set(['rm', 'rmdir', 'del', 'erase', 'unlink', 'shred', 'remove-item']);

/** PowerShell 写入类 cmdlet：参数语义是 write */
const POWERSHELL_WRITE_COMMANDS = new Set([
  'set-content',
  'add-content',
  'out-file',
  'copy-item',
  'move-item',
  'new-item',
  'rename-item',
]);

const CRITICAL_RISK: ReadonlySet<CommandRiskFlag> = new Set<CommandRiskFlag>([
  'destructive_rm',
  'destructive_disk',
  'permission_change',
  'elevated_shell',
  'downloads_script',
]);

const PATCH_LINE = /^\*\*\* (Add|Update|Delete) File: (.+)$/;
const PATCH_MOVE = /^\*\*\* Move to: (.+)$/;

export function buildExecutionPlan(input: BuildPlanInput): ExecutionPlan {
  const { toolName, tier, args, binder } = input;
  const base = input.defaultCwd ?? binder.root;

  // 步骤 1：工具自述了副作用 → 以声明为事实来源，不再猜 args 键名。
  //   但带 shell 命令的工具（run_command / terminal_*）仍走命令语义解析：
  //   它的副作用写在命令文本里，effects 只能覆盖路径部分。
  if (input.effects !== undefined && !carriesShellCommand(toolName, args)) {
    return planFromEffects(toolName, tier, input.effects, args, binder, base);
  }

  if (toolName === 'apply_patch') return planApplyPatch(toolName, tier, args, binder, base);
  if (toolName.startsWith('git_')) return planGit(toolName, tier, args, binder, base);
  if (toolName === 'project_verify') return planProjectVerify(toolName, tier, args, binder, base);
  if (toolName === 'run_command' || toolName === 'terminal_exec') {
    return planShell(toolName, tier, args, binder, base);
  }
  // ADR-0094：terminal_send 的载荷在 args.data（可多行），逐行过命令语义解析。
  //   修复缺口：carriesShellCommand 把 terminal_send 列入「携带 shell 命令」名单，
  //   但旧实现没有分支处理它，planShell 只读 args.command → data 完全不进解析，
  //   rm -rf / 经 send 发送零审查零升格（run_command 同命令却升 destructive）。
  if (toolName === 'terminal_send') {
    return planTerminalSend(toolName, tier, args, binder, base);
  }
  // 未知工具但携带 shell 命令（MCP 包装 / 兼容层）：按命令语义解析，而不是直接放行
  if ((tier === 'execute' || tier === 'destructive') && typeof args?.['command'] === 'string') {
    return planShell(toolName, tier, args, binder, base);
  }
  return planGeneric(toolName, tier, args, binder, base);
}

function carriesShellCommand(toolName: string, args: Record<string, unknown> | undefined): boolean {
  if (toolName === 'run_command' || toolName === 'terminal_exec' || toolName === 'terminal_send') {
    return true;
  }
  return typeof args?.['command'] === 'string' && args['command'].trim() !== '';
}

/**
 * 「严格只读」命令白名单（比 Guard 的常规只读判定更保守）。
 *
 * 为什么需要比 Guard 更严的一层：
 *   Guard 的 STRICT_READONLY 含 `pnpm` / `npm` / `vitest` / `tsc` / `node` / `python` 等，
 *   它们在具体子命令下可能写盘（`pnpm build` 写 dist/、`vitest --update` 写快照）。
 *   而「本轮到底改了哪些文件」的判定要求「确实一个字节都没改」，
 *   因此这里只收录「无论怎么传参都不写盘」的纯读取命令。
 *
 * 明确排除：find（可 -delete/-exec）、sed（可 -i）、awk（可写文件）、
 *   包管理器与解释器（node/python/pnpm/npm/yarn/bun/npx）、tsc/biome/eslint/vitest/jest。
 */
const STRICTLY_READONLY_EXECUTABLES = new Set([
  'ls',
  'll',
  'dir',
  'pwd',
  'cat',
  'type',
  'head',
  'tail',
  'wc',
  'file',
  'stat',
  'which',
  'where',
  'echo',
  'printf',
  'date',
  'sort',
  'uniq',
  'cut',
  'tr',
  'grep',
  'rg',
  'fd',
  'findstr',
  'more',
  'less',
]);

/**
 * 判断一次 execute 类工具调用是否「严格只读」（确定不会改动任何文件）。
 *
 * 判定复用 buildExecutionPlan 的命令语义解析（步骤 3 的只读白名单、危险标记等），
 *   保证「Guard 认为是只读的」与「快照也认为是只读的」是同一套标准；
 *   再叠加上面的严格白名单，把「可能写盘」的包管理器 / 解释器排除掉。
 *
 * 保守原则：解析不出命令、任何写意图、任何不确定的情况 → 一律返回 false。
 */
export function isStrictlyReadonlyShellCall(
  toolName: string,
  tier: PermissionTier,
  args: Record<string, unknown> | undefined,
  workspaceRoot: string,
): boolean {
  if (tier !== 'execute' && tier !== 'destructive') return false;
  let binder: WorkspaceBinder;
  try {
    // requireExisting 缺省 false → 纯词法绑定，不触碰文件系统
    binder = new WorkspaceBinder({ root: workspaceRoot });
  } catch {
    return false;
  }
  let plan: ExecutionPlan;
  try {
    plan = buildExecutionPlan({ toolName, tier, args, binder });
  } catch {
    return false;
  }
  // 解析不出任何命令（如 project_verify / 未知工具）→ 无法证明只读
  if (plan.commands.length === 0) return false;
  // 有任何写/删意图（重定向、rm、cp 等）→ 不是只读
  if (plan.paths.some((p) => p.intent !== 'read')) return false;
  for (const cmd of plan.commands) {
    if (!cmd.readonly) return false;
    const exe = cmd.executable ? stripWindowsExeSuffix(cmd.executable).toLowerCase() : '';
    if (exe === '') return false;
    // git：其只读子命令由 guard 的 isReadonlyGit 判定（已排除 commit/checkout 等）
    if (exe === 'git') continue;
    if (!STRICTLY_READONLY_EXECUTABLES.has(exe)) return false;
  }
  return true;
}

/**
 * 判断一次工具调用是否「完全只读」（不会改动任何文件）。
 *
 * 用途（轮次快照的归属判定）：
 *   execute 类工具（run_command / terminal_*）的副作用写在命令文本里，
 *   无法枚举出「改了哪些文件」。若命令其实只读（ls / git status / pnpm test），
 *   本轮其实一个字节都没改 → 不应被当成「不透明写入」：
 *     * 否则会白白触发一次全工作区 diff（扫盘）；
 *     * 而且回退时的归属判定会因为「说不清谁改的」而退化成不可靠。
 *
 * 判定复用 buildExecutionPlan 的同一套命令语义解析（步骤 3 的只读白名单等），
 *   保证「Guard 认为是只读的」与「快照也认为是只读的」是同一套标准。
 *
 * 保守原则：解析不出任何命令、路径解析失败、任何写意图 → 一律返回 false。
 */
export function isReadonlyToolCall(
  toolName: string,
  tier: PermissionTier,
  args: Record<string, unknown> | undefined,
  workspaceRoot: string,
): boolean {
  let binder: WorkspaceBinder;
  try {
    // requireExisting 缺省 false → 纯词法绑定，不触碰文件系统
    binder = new WorkspaceBinder({ root: workspaceRoot });
  } catch {
    return false;
  }
  let plan: ExecutionPlan;
  try {
    plan = buildExecutionPlan({ toolName, tier, args, binder });
  } catch {
    return false;
  }
  // 有任何写/删意图 → 不是只读
  if (plan.paths.some((p) => p.intent !== 'read')) return false;
  // 解析不出命令（如 project_verify / 未知工具）→ 无法证明只读
  if (plan.commands.length === 0) return false;
  return plan.commands.every((c) => c.readonly);
}

/**
 * 按 ToolManifest.effects 构建计划（步骤 1）。
 *
 * 相对 planGeneric 的关键改进：
 *   - 目标路径由工具声明（含 $home / $workspace 语义），因此「执行期才算出路径」
 *     的工具（create_skill）也能被准确判定，既不误报也不漏报；
 *   - in_process 副作用（todo_write / memory_*）不产生路径，
 *     语义从 unknown 变为已知，不再触发惩罚性升格（步骤 2）。
 */
function planFromEffects(
  toolName: string,
  tier: PermissionTier,
  effects: readonly ToolEffect[],
  args: Record<string, unknown> | undefined,
  binder: WorkspaceBinder,
  base: string,
): ExecutionPlan {
  const paths: PlannedPath[] = [];
  for (const effect of effects) {
    if (!effectApplies(effect, args)) continue;
    if (effect.kind === 'in_process') continue;
    const absolute = resolveEffectPath(effect.path, binder, base);
    paths.push({
      raw: effect.path,
      absolute,
      intent: effect.kind,
      source: `effects:${effect.kind}:${effect.scope}`,
    });
  }
  // 声明了 effects 就意味着语义已知：即使本次全部条件不命中 / 全是 in_process，
  // 也不算未知——工具作者已经说清了它会做什么。
  return finishPlan({ toolName, tier, paths, commands: [], unknownSemantics: false });
}

/** effects.when 条件判定：缺省恒真；多个条件之间是「或」，equals:null 表示参数缺省 */
function effectApplies(effect: ToolEffect, args: Record<string, unknown> | undefined): boolean {
  if (effect.when === undefined || effect.when.length === 0) return true;
  return effect.when.some((cond) => {
    const actual = args?.[cond.key];
    if (cond.equals === null) return actual === undefined || actual === null;
    return actual === cond.equals;
  });
}

/** 求值 effects 里的路径占位符：$home / $workspace / 普通路径 */
function resolveEffectPath(raw: string, binder: WorkspaceBinder, base: string): string {
  if (raw === '$home' || raw.startsWith('$home/') || raw.startsWith('$home\\')) {
    return resolvePath(homedir(), raw.slice('$home'.length).replace(/^[\\/]+/, ''));
  }
  if (raw === '$workspace' || raw.startsWith('$workspace/') || raw.startsWith('$workspace\\')) {
    return resolvePath(binder.root, raw.slice('$workspace'.length).replace(/^[\\/]+/, ''));
  }
  const expanded = expandHome(raw);
  return isAbsolute(expanded) ? resolvePath(expanded) : resolvePath(base, expanded);
}

function planGeneric(
  toolName: string,
  tier: PermissionTier,
  args: Record<string, unknown> | undefined,
  binder: WorkspaceBinder,
  base: string,
): ExecutionPlan {
  const paths: PlannedPath[] = [];
  const keys = tier === 'read' ? READ_PATH_KEYS : WRITE_PATH_KEYS;
  const intent: PlannedIntent = tier === 'read' ? 'read' : 'write';
  for (const key of keys) {
    for (const raw of asPathValues(args?.[key])) {
      paths.push(plannedPath(raw, base, intent, key, binder));
    }
  }
  // 步骤 2：解析不出路径 ≠ 更危险。unknownSemantics 只描述「语义未知」这一事实，
  //   真正的保守处理由 computeEffectiveTier 按 manifest tier 分级决定，
  //   不在这里直接把 write 工具抬到 execute。
  const unknownSemantics = tier !== 'read' && paths.length === 0;
  return finishPlan({ toolName, tier, paths, commands: [], unknownSemantics });
}

function planApplyPatch(
  toolName: string,
  tier: PermissionTier,
  args: Record<string, unknown> | undefined,
  binder: WorkspaceBinder,
  base: string,
): ExecutionPlan {
  const root =
    typeof args?.['workspaceRoot'] === 'string' ? (args['workspaceRoot'] as string) : base;
  const paths: PlannedPath[] = [];
  const patch = typeof args?.['patch'] === 'string' ? (args['patch'] as string) : '';
  for (const line of patch.split(/\r?\n/)) {
    const file = PATCH_LINE.exec(line);
    if (file?.[2]) {
      const intent: PlannedIntent = file[1] === 'Delete' ? 'delete' : 'write';
      paths.push(plannedPath(file[2].trim(), root, intent, 'patch', binder));
      continue;
    }
    const move = PATCH_MOVE.exec(line);
    if (move?.[1]) paths.push(plannedPath(move[1].trim(), root, 'write', 'patch:move', binder));
  }
  for (const raw of asPathValues(args?.['readFiles'])) {
    paths.push(plannedPath(raw, root, 'read', 'readFiles', binder));
  }
  if (typeof args?.['workspaceRoot'] === 'string') {
    paths.push(plannedPath(args['workspaceRoot'] as string, base, 'read', 'workspaceRoot', binder));
  }
  return finishPlan({ toolName, tier, paths, commands: [], unknownSemantics: paths.length === 0 });
}

function planGit(
  toolName: string,
  tier: PermissionTier,
  args: Record<string, unknown> | undefined,
  binder: WorkspaceBinder,
  base: string,
): ExecutionPlan {
  const root =
    typeof args?.['workspaceRoot'] === 'string' ? (args['workspaceRoot'] as string) : base;
  const cwd = binder.resolve(root);
  const paths: PlannedPath[] = [plannedPath(root, base, 'read', 'workspaceRoot', binder)];
  const spec = gitCommandSpec(toolName, args);
  if (spec === null) {
    return finishPlan({ toolName, tier, paths, commands: [], unknownSemantics: true });
  }
  const command = buildCommand(spec.command, cwd, binder, { fileCommand: false });
  return finishPlan({ toolName, tier, paths, commands: [command], unknownSemantics: false });
}

function gitCommandSpec(
  toolName: string,
  args: Record<string, unknown> | undefined,
): { command: string } | null {
  const action = typeof args?.['action'] === 'string' ? (args['action'] as string) : '';
  const name = typeof args?.['name'] === 'string' ? (args['name'] as string) : '';
  const stashId = typeof args?.['stashId'] === 'string' ? (args['stashId'] as string) : '';
  switch (toolName) {
    case 'git_status':
      return { command: 'git status' };
    case 'git_diff':
      return { command: 'git diff --stat' };
    case 'git_log':
      return { command: 'git log' };
    case 'git_show':
      return { command: 'git show' };
    case 'git_blame':
      return { command: 'git blame' };
    case 'git_commit':
      return { command: 'git commit' };
    case 'git_branch':
      if (action === 'list') return { command: 'git branch --list' };
      if (action === 'delete') return { command: `git branch -D ${name}` };
      if (action === 'create') return { command: `git branch ${name}` };
      if (action === 'switch') return { command: `git switch ${name}` };
      return { command: `git branch ${action}` };
    case 'git_stash':
      if (action === 'list') return { command: 'git stash list' };
      if (action === 'drop') return { command: `git stash drop ${stashId}` };
      return { command: `git stash ${action}` };
    default:
      return null;
  }
}

function planProjectVerify(
  toolName: string,
  tier: PermissionTier,
  args: Record<string, unknown> | undefined,
  binder: WorkspaceBinder,
  base: string,
): ExecutionPlan {
  const root =
    typeof args?.['workspaceRoot'] === 'string' ? (args['workspaceRoot'] as string) : base;
  const cwd = binder.resolve(root);
  const md = typeof args?.['path'] === 'string' ? (args['path'] as string) : 'AGENTS.md';
  const paths = [
    plannedPath(root, base, 'read', 'workspaceRoot', binder),
    plannedPath(md, cwd, 'read', 'path', binder),
  ];
  const command: PlannedCommand = {
    raw: 'project_verify',
    executable: 'project_verify',
    cwd,
    readonly: false,
    riskFlags: [],
    paths: [],
  };
  return finishPlan({ toolName, tier, paths, commands: [command], unknownSemantics: false });
}

function planShell(
  toolName: string,
  tier: PermissionTier,
  args: Record<string, unknown> | undefined,
  binder: WorkspaceBinder,
  base: string,
): ExecutionPlan {
  const raw = typeof args?.['command'] === 'string' ? (args['command'] as string) : '';
  const cwd = binder.resolve(typeof args?.['cwd'] === 'string' ? (args['cwd'] as string) : base);
  const paths: PlannedPath[] = [plannedPath(cwd, base, 'read', 'cwd', binder)];
  if (raw.trim() === '') {
    return finishPlan({ toolName, tier, paths, commands: [], unknownSemantics: true });
  }
  const commands = buildShellCommands(raw, cwd, binder);
  return finishPlan({ toolName, tier, paths, commands, unknownSemantics: false });
}

/**
 * ADR-0094：terminal_send 的命令计划。
 *   data 可能是命令（通常）、REPL 表达式或交互程序回答；逐行尝试解析，
 *   解析不出的行不产生 command（不会误报），能解析的行与 run_command 同规 ——
 *   destructive riskFlags 正常升格（rm -rf / 必弹窗），只读命令（ls / tail -f）不惩罚。
 */
function planTerminalSend(
  toolName: string,
  tier: PermissionTier,
  args: Record<string, unknown> | undefined,
  binder: WorkspaceBinder,
  base: string,
): ExecutionPlan {
  const raw = typeof args?.['data'] === 'string' ? (args['data'] as string) : '';
  // 会话 cwd 由 terminal_create 决定，Guard 拿不到会话历史；保守以工作区根为基准。
  const cwd = base;
  const paths: PlannedPath[] = [plannedPath(cwd, base, 'read', 'cwd', binder)];
  if (raw.trim() === '') {
    return finishPlan({ toolName, tier, paths, commands: [], unknownSemantics: true });
  }
  const commands: PlannedCommand[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    commands.push(...buildShellCommands(line, cwd, binder));
  }
  return finishPlan({ toolName, tier, paths, commands, unknownSemantics: commands.length === 0 });
}

function buildShellCommands(raw: string, cwd: string, binder: WorkspaceBinder): PlannedCommand[] {
  const tokens = tokenize(raw);
  const globalFlags = analyzeCommand(raw, cwd).riskFactors;
  const segments: Array<Array<{ kind: string; value: string }>> = [[]];
  for (const t of tokens) {
    if (t.kind === 'op') {
      segments.push([]);
      continue;
    }
    segments[segments.length - 1]?.push({ kind: t.kind, value: t.value });
  }
  const out: PlannedCommand[] = [];
  let currentCwd = cwd;
  for (const segment of segments) {
    if (segment.length === 0) continue;
    const words = segment.map((t) => ({ ...t, value: stripQuotes(t.value) }));
    const cdTarget = cdTargetOf(words);
    if (cdTarget !== null) {
      currentCwd = binder.resolve(cdTarget, currentCwd);
      out.push({
        raw: `cd ${cdTarget}`,
        executable: 'cd',
        cwd: currentCwd,
        readonly: true,
        riskFlags: [],
        paths: [plannedPath(cdTarget, cwd, 'read', 'cd', binder)],
      });
      continue;
    }
    const rawSegment = words.map((w) => w.value).join(' ');
    const command = buildCommand(rawSegment, currentCwd, binder, {
      fileCommand: false,
      words,
    });
    command.riskFlags = [...new Set([...command.riskFlags, ...globalFlags])];
    if (globalFlags.some((f) => CRITICAL_RISK.has(f))) command.readonly = false;
    out.push(command);
  }
  return out;
}

function buildCommand(
  raw: string,
  cwd: string,
  binder: WorkspaceBinder,
  opts: { fileCommand: boolean; words?: Array<{ kind: string; value: string }> },
): PlannedCommand {
  const words =
    opts.words ??
    tokenize(raw).map((t) => ({ kind: t.kind as string, value: stripQuotes(t.value) }));
  const analysis = analyzeCommand(raw, cwd);
  const argv = leadingArgv(words);
  const executable = argv[0] ?? null;
  const fileCommand =
    FILE_COMMANDS.has(executable ?? '') ||
    (executable !== null && POWERSHELL_FILE_COMMANDS.has(executable.toLowerCase())) ||
    opts.fileCommand;
  const paths: PlannedPath[] = [];
  const source = 'command';
  let execSeen = false;

  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (!word) continue;
    if (word.kind === 'redirect') {
      const target = nextRedirectTarget(words, i);
      if (target !== null) {
        paths.push(plannedPath(target, cwd, 'write', `${source}:redirect`, binder));
      }
      continue;
    }
    if (word.kind !== 'word') continue;
    if (!execSeen) {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word.value)) continue;
      execSeen = true;
      continue;
    }
    if (isFdNumber(word.value, words, i)) continue;
    if (word.value.startsWith('-')) continue;
    if (!isPathWord(word.value, fileCommand, executable)) continue;
    paths.push(plannedPath(word.value, cwd, 'read', source, binder));
  }

  // rm / del 等删除类命令不走 markWritePaths —— 它们的目标语义是 delete，
  //   交给下面的 DELETE_COMMANDS 分支标记（步骤 4）。
  if (
    executable !== null &&
    WRITE_COMMANDS.has(stripWindowsExeSuffix(executable)) &&
    !DELETE_COMMANDS.has(stripWindowsExeSuffix(executable).toLowerCase())
  ) {
    markWritePaths(paths, executable);
  }
  if (
    executable !== null &&
    POWERSHELL_WRITE_COMMANDS.has(stripWindowsExeSuffix(executable).toLowerCase())
  ) {
    for (const p of paths) {
      if (p.intent === 'read') p.intent = 'write';
    }
  }
  const argvWords = words.filter((w) => w.kind === 'word').map((w) => w.value);
  if (executable === 'sed' && argvWords.some((a) => a === '-i' || a.startsWith('--in-place'))) {
    markWritePaths(paths, executable);
  }
  if (executable === 'find' && argvWords.includes('-delete')) {
    markWritePaths(paths, executable);
  }
  // 步骤 4：删除类命令的路径语义标为 delete（不可逆），
  //   让「工作区内删除」也走强提醒，而不是与普通写入一样降级为 notice。
  if (executable !== null && DELETE_COMMANDS.has(stripWindowsExeSuffix(executable).toLowerCase())) {
    for (const p of paths) {
      if (p.intent === 'read') p.intent = 'delete';
    }
  }
  if (
    executable !== null &&
    stripWindowsExeSuffix(executable).toLowerCase() === 'git' &&
    !isReadonlyGit(words, analysis.riskFactors)
  ) {
    paths.push(plannedPath(cwd, cwd, 'write', 'git', binder));
  }

  return {
    raw,
    executable,
    cwd,
    readonly: isReadonlyCommand(executable, words, analysis.riskFactors, paths),
    riskFlags: analysis.riskFactors,
    paths,
  };
}

function markWritePaths(paths: PlannedPath[], executable: string): void {
  const keepReadFirst = executable === 'mv' || executable === 'cp';
  let index = 0;
  for (const p of paths) {
    if (keepReadFirst && index === 0) {
      index += 1;
      continue;
    }
    p.intent = 'write';
    index += 1;
  }
}

function isReadonlyCommand(
  executable: string | null,
  words: ReadonlyArray<{ kind: string; value: string }>,
  flags: readonly CommandRiskFlag[],
  paths: readonly PlannedPath[],
): boolean {
  if (executable === null) return false;
  // 写路径 / 危险标记是硬否决：先于任何白名单判定，
  //   保证 `pnpm run build` 之类即使命中脚本名也不会因写产物被放行。
  if (paths.some((p) => p.intent !== 'read')) return false;
  if (flags.some((f) => CRITICAL_RISK.has(f))) return false;

  // args 含可执行名本身（args[0] === executable），子命令从 args[1] 起。
  const args = words.filter((w) => w.kind === 'word').map((w) => w.value);
  const sub = args.slice(1);

  // 步骤 3：PowerShell 只读 cmdlet（Get-/Select-/Test-…）
  if (isPowerShellReadonly(executable)) return true;

  // Windows 上常写成 where.exe / git.exe / pnpm.cmd
  if (!STRICT_READONLY.has(stripWindowsExeSuffix(executable))) return false;

  if (
    executable === 'find' &&
    sub.some((a) => ['-delete', '-exec', '-execdir', '-ok'].includes(a))
  ) {
    return false;
  }
  if (executable === 'sed' && sub.some((a) => a === '-i' || a.startsWith('-i'))) return false;
  if (
    executable === 'node' ||
    executable === 'python' ||
    executable === 'python3' ||
    executable === 'py'
  ) {
    if (sub.length === 0) return true;
    return sub.some((a) => a === '--version' || a === '-v' || a === '-V');
  }
  if (executable === 'tsc') {
    return sub.includes('--noEmit') || sub.includes('-v') || sub.includes('--version');
  }
  if (PACKAGE_MANAGERS.has(stripWindowsExeSuffix(executable))) {
    return isReadonlyPackageManager(sub);
  }
  if (executable === 'npx') return isReadonlyNpx(sub);
  if (stripWindowsExeSuffix(executable).toLowerCase() === 'git') {
    return isReadonlyGit(words, flags);
  }
  return true;
}

/** 去掉 Windows 可执行文件后缀：where.exe → where，pnpm.cmd → pnpm */
function stripWindowsExeSuffix(name: string): string {
  return name.replace(/\.(?:exe|cmd|bat|ps1)$/i, '');
}

/** 步骤 3：PowerShell 只读 cmdlet 判定（Windows 上 Get-ChildItem / Select-String 等） */
function isPowerShellReadonly(executable: string): boolean {
  const name = executable.toLowerCase();
  if (POWERSHELL_READONLY_EXACT.has(name)) return true;
  return POWERSHELL_READONLY_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * 步骤 3：包管理器只读判定。
 *
 * 覆盖此前缺口（同一语义、写法不同却被弹窗）：
 *   pnpm test / pnpm vitest run / pnpm --filter X test / pnpm -F X run lint
 *   npm run typecheck / pnpm exec vitest run / yarn test / bun test
 * 仍不放行（真写入或不可静态审查）：install / add / remove / publish / dlx / create。
 */
function isReadonlyPackageManager(args: readonly string[]): boolean {
  const meaningful = stripPackageManagerGlobals(args);
  const sub = meaningful[0] ?? '';

  if (PACKAGE_MANAGER_READONLY_SUBCOMMANDS.has(sub)) return true;
  if (['--version', '-v'].includes(sub)) return true;

  // pnpm exec <cmd> / npm exec <cmd>：透传给 exec 的命令按其自身规则判定
  if (sub === 'exec') return isReadonlyForwardedTool(meaningful.slice(1));

  // `run <script>`：pnpm/npm 可省略 run
  const script = sub === 'run' ? (meaningful[1] ?? '') : sub;
  if (PACKAGE_MANAGER_READONLY_SCRIPTS.has(script)) {
    // 放行前再否决一次显式写入意图（如 `pnpm test -- --write`）
    return !args.some((a) => WRITE_INTENT_FLAGS.has(a));
  }
  return false;
}

/**
 * 去掉包管理器全局开关，让子命令落到 args[0]。
 *   需连带跳过「带值的开关」（--filter X / -C dir），否则 @scope/pkg 会被当成子命令。
 */
function stripPackageManagerGlobals(args: readonly string[]): string[] {
  const out: string[] = [];
  let skipNext = false;
  for (const arg of args) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (PACKAGE_MANAGER_VALUE_FLAGS.has(arg)) {
      skipNext = true;
      continue;
    }
    if (PACKAGE_MANAGER_GLOBAL_FLAGS.has(arg)) continue;
    out.push(arg);
  }
  return out;
}

/** pnpm exec / npm exec 之后的透传命令 */
function isReadonlyForwardedTool(rest: readonly string[]): boolean {
  const name = rest[0] ?? '';
  if (name === '') return false;
  if (name === 'tsc') return rest.includes('--noEmit');
  if (['vitest', 'jest'].includes(name)) return !rest.some((a) => WRITE_INTENT_FLAGS.has(a));
  if (['biome', 'eslint', 'prettier', 'oxlint'].includes(name)) {
    return !rest.some((a) => WRITE_INTENT_FLAGS.has(a));
  }
  if (name === 'prettier' && rest.includes('--write')) return false;
  return false;
}

/** pnpm/npm 全局开关：出现在子命令前不改变语义（--filter X / -F X / -C dir） */
const PACKAGE_MANAGER_GLOBAL_FLAGS = new Set([
  '--workspace-root',
  '-w',
  '--silent',
  '--reporter',
  '--no-frozen-lockfile',
  '--frozen-lockfile',
]);

/** 带值的全局开关：需连带跳过其取值，否则取值会被误当成子命令 */
const PACKAGE_MANAGER_VALUE_FLAGS = new Set([
  '--filter',
  '-F',
  '--filter-prod',
  '--dir',
  '-C',
  '--loglevel',
]);

/** 显式写入意图标记：命中即否决只读放行 */
const WRITE_INTENT_FLAGS = new Set([
  '--write',
  '-w',
  '--fix',
  '--force',
  '--publish',
  '--output',
  '-o',
  '--out',
  '--out-dir',
]);

/** npx / npx <cmd>：只放行静态可审查的只读调用 */
function isReadonlyNpx(args: readonly string[]): boolean {
  const flags = new Set(['--no-install', '--no', '--yes', '-y']);
  const meaningful = args.filter((a) => !flags.has(a));
  return isReadonlyForwardedTool(meaningful);
}

function isReadonlyGit(
  words: ReadonlyArray<{ kind: string; value: string }>,
  flags: readonly CommandRiskFlag[],
): boolean {
  const args = words.filter((w) => w.kind === 'word').map((w) => w.value);
  const sub = args[1] ?? '';
  if (flags.some((f) => CRITICAL_RISK.has(f))) return false;
  if (['status', 'diff', 'log', 'show', 'blame', 'ls-files', 'rev-parse'].includes(sub))
    return true;
  if (sub === 'branch') return args.includes('--list') || args.length === 2;
  if (sub === 'stash') return (args[2] ?? '') === 'list';
  return false;
}

function leadingArgv(words: ReadonlyArray<{ kind: string; value: string }>): string[] {
  const out: string[] = [];
  let seenExecutable = false;
  for (const w of words) {
    if (w.kind !== 'word') continue;
    if (!seenExecutable && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w.value)) continue;
    out.push(w.value);
    if (!seenExecutable) seenExecutable = true;
  }
  return out;
}

function cdTargetOf(words: ReadonlyArray<{ kind: string; value: string }>): string | null {
  const args = words.filter((w) => w.kind === 'word').map((w) => w.value);
  if (args[0] !== 'cd') return null;
  return args[1] ?? homedir();
}

function nextRedirectTarget(
  words: ReadonlyArray<{ kind: string; value: string }>,
  index: number,
): string | null {
  for (let i = index + 1; i < words.length; i += 1) {
    const w = words[i];
    if (!w) return null;
    if (w.kind === 'redirect') continue;
    if (w.kind !== 'word') return null;
    const value = w.value;
    if (value.startsWith('&') || /^\d+$/.test(value)) return null;
    const lower = value.toLowerCase();
    if (lower === '/dev/null' || lower === 'nul' || lower === 'nul:') return null;
    return value;
  }
  return null;
}

function isFdNumber(
  value: string,
  words: ReadonlyArray<{ kind: string; value: string }>,
  index: number,
): boolean {
  if (!/^\d+$/.test(value)) return false;
  return words[index + 1]?.kind === 'redirect';
}

function isPathWord(word: string, fileCommand: boolean, executable: string | null): boolean {
  if (word === '' || word.startsWith('-') || word.startsWith('+')) return false;
  if (/^\d+$/.test(word)) return false;
  if (/^s([/|#]).*\1/.test(word)) return false;
  if (word.includes('://') || /[*?]/.test(word)) return false;
  // Windows 命令开关（dir /s /b、findstr /C:"x"、cmd /v:on）不是路径；
  //   过去 /b 会被解析成 D:\b，导致「工作区内只读命令」被判越界弹窗。
  if (isCommandSwitch(word, executable)) return false;
  // 盘符路径优先：允许 "C:\Program Files (x86)\..." 这类含括号的真实路径
  if (/^[A-Za-z]:[\\/]/.test(word)) return true;
  // 正则 / 内联代码片段（\.ts$、$_、name=value、\\target\\）不是路径
  if (isCodeFragment(word)) return false;
  if (word.startsWith('/') || word.startsWith('\\')) return true;
  if (/^\.{1,2}[\\/]/.test(word) || word === '.' || word === '..' || word.startsWith('~')) {
    return true;
  }
  if (word.includes('/') || word.includes('\\')) return true;
  return fileCommand;
}

/** 引号里的正则 / 代码片段：这类词不能当路径，否则会把模式串判成越界路径 */
function isCodeFragment(word: string): boolean {
  if (/[=${}^|(){}]/.test(word)) return true;
  if (/^\\\./.test(word)) return true;
  // UNC（\\server\share）仍是路径；其余 \\ 开头视为正则转义
  if (word.startsWith('\\\\')) return !/^\\\\[^\\/]+\\[^\\/]+/.test(word);
  return false;
}

/** 斜杠开头的 Windows 开关：只在对应可执行体下生效，避免误伤 POSIX 的 /home 这类真实路径 */
// 长度上限 3：/c /b /ad /v:on 是开关；/home /tmp /etc 这类目录仍是路径
const WINDOWS_SWITCH = /^\/[A-Za-z][\w-]{0,2}(?::.*)?$/;

const WINDOWS_SWITCH_TOOLS = new Set([
  'dir',
  'findstr',
  'find',
  'cmd',
  'powershell',
  'pwsh',
  'robocopy',
  'xcopy',
  'del',
  'erase',
  'copy',
  'where',
  'tree',
  'attrib',
  'icacls',
  'reg',
  'sc',
]);

function isCommandSwitch(word: string, executable: string | null): boolean {
  if (executable === null) return false;
  const name = stripWindowsExeSuffix(executable).toLowerCase();
  if (!WINDOWS_SWITCH_TOOLS.has(name)) return false;
  if (!WINDOWS_SWITCH.test(word)) return false;
  // 形如 /c:/path 的不当开关处理
  return !/^\/[A-Za-z]:[\\/]/.test(word);
}

function plannedPath(
  raw: string,
  base: string,
  intent: PlannedIntent,
  source: string,
  _binder: WorkspaceBinder,
): PlannedPath {
  const expanded = expandHome(raw);
  const absolute = isAbsolute(expanded) ? resolvePath(expanded) : resolvePath(base, expanded);
  return { raw, absolute, intent, source };
}

function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return resolvePath(homedir(), p.slice(2));
  return p;
}

function stripQuotes(s: string): string {
  const first = s[0];
  if ((first === '"' || first === "'") && s.endsWith(first)) return s.slice(1, -1);
  return s;
}

function asPathValues(v: unknown): string[] {
  if (typeof v === 'string' && v.trim() !== '') return [v];
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string' && x !== '');
  return [];
}

function finishPlan(input: {
  toolName: string;
  tier: PermissionTier;
  paths: PlannedPath[];
  commands: PlannedCommand[];
  unknownSemantics: boolean;
}): ExecutionPlan {
  const paths = dedupePaths([...input.paths, ...input.commands.flatMap((c) => c.paths)]);
  const effectiveTier = computeEffectiveTier({ ...input, paths });
  const writes = paths.filter((p) => p.intent !== 'read').length;
  const reads = paths.length - writes;
  const readonlyCommands = input.commands.filter((c) => c.readonly).length;
  const summary =
    input.commands.length > 0
      ? `执行 ${input.commands.length} 条命令（${readonlyCommands} 只读）；读 ${reads} 路径 / 写 ${writes} 路径`
      : `读 ${reads} 路径 / 写 ${writes} 路径`;
  return { ...input, paths, effectiveTier, summary };
}

function dedupePaths(paths: readonly PlannedPath[]): PlannedPath[] {
  const seen = new Set<string>();
  const out: PlannedPath[] = [];
  for (const p of paths) {
    const key = `${normalizePath(p.absolute)}|${p.intent}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

function computeEffectiveTier(input: {
  tier: PermissionTier;
  paths: PlannedPath[];
  commands: PlannedCommand[];
  unknownSemantics: boolean;
}): PermissionTier {
  if (input.tier === 'destructive') return 'destructive';
  if (input.commands.some((c) => c.riskFlags.some((f) => CRITICAL_RISK.has(f)))) {
    return 'destructive';
  }
  if (input.paths.some((p) => p.intent !== 'read')) return 'write';
  if (input.commands.length > 0) {
    const allReadonly = input.commands.every((c) => c.readonly);
    if (allReadonly && !input.unknownSemantics) return 'read';
    return 'execute';
  }
  // 步骤 2（核心）：语义未知不等于更危险。
  //   过去这里对任何 unknownSemantics 的非 read 工具一律返回 execute，
  //   导致 manifest.permission='write' 却解析不出路径的工具（create_skill /
  //   memory_* / terminal_send）被惩罚性抬到 execute → 每次都弹窗。
  //   现在按 manifest 声明的 tier 原样回落：工具作者声明 write 就是 write，
  //   Guard 不擅自升级；真正危险的判定交给 findings / riskFlags，不靠「看不懂」。
  return input.tier;
}

/** 命令语义是否为只读（供 Guard 的 readonly 快捷路径与 UI 展示复用） */
export function planHasOnlyReadonlyCommands(plan: ExecutionPlan): boolean {
  return plan.commands.length > 0 && plan.commands.every((c) => c.readonly);
}

export function planOutsideWorkspace(plan: ExecutionPlan, binder: WorkspaceBinder): boolean {
  return plan.paths.some((p) => {
    if (p.intent === 'read' && (p.source === 'cwd' || p.source === 'cd')) return false;
    const abs = normalizePath(p.absolute);
    return !binder.contains(abs);
  });
}

export function nearestExistingAncestor(path: string): string | null {
  let current = path;
  for (let i = 0; i < 64; i += 1) {
    if (existsSync(current)) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}
