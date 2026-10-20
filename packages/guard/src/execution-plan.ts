import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve as resolvePath } from 'node:path';
import type { CommandRiskFlag, PermissionTier } from '@shanhai/contracts';
import { analyzeCommand, tokenize } from './command-analyzer.ts';
import { normalizePath } from './paths.ts';
import type { WorkspaceBinder } from './workspace.ts';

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
  'node',
  'python',
  'python3',
  'py',
]);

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

  if (toolName === 'apply_patch') return planApplyPatch(toolName, tier, args, binder, base);
  if (toolName.startsWith('git_')) return planGit(toolName, tier, args, binder, base);
  if (toolName === 'project_verify') return planProjectVerify(toolName, tier, args, binder, base);
  if (toolName === 'run_command' || toolName === 'terminal_exec') {
    return planShell(toolName, tier, args, binder, base);
  }
  // 未知工具但携带 shell 命令（MCP 包装 / 兼容层）：按命令语义解析，而不是直接放行
  if ((tier === 'execute' || tier === 'destructive') && typeof args?.['command'] === 'string') {
    return planShell(toolName, tier, args, binder, base);
  }
  return planGeneric(toolName, tier, args, binder, base);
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
  const fileCommand = FILE_COMMANDS.has(executable ?? '') || opts.fileCommand;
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
    if (!isPathWord(word.value, fileCommand)) continue;
    paths.push(plannedPath(word.value, cwd, 'read', source, binder));
  }

  if (executable !== null && WRITE_COMMANDS.has(executable)) {
    markWritePaths(paths, executable);
  }
  const argvWords = words.filter((w) => w.kind === 'word').map((w) => w.value);
  if (executable === 'sed' && argvWords.some((a) => a === '-i' || a.startsWith('--in-place'))) {
    markWritePaths(paths, executable);
  }
  if (executable === 'find' && argvWords.includes('-delete')) {
    markWritePaths(paths, executable);
  }
  if (executable === 'git' && !isReadonlyGit(words, analysis.riskFactors)) {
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
  if (paths.some((p) => p.intent !== 'read')) return false;
  if (flags.some((f) => CRITICAL_RISK.has(f))) return false;
  if (!STRICT_READONLY.has(executable)) return false;

  const args = words.filter((w) => w.kind === 'word').map((w) => w.value);
  if (
    executable === 'find' &&
    args.some((a) => ['-delete', '-exec', '-execdir', '-ok'].includes(a))
  ) {
    return false;
  }
  if (executable === 'sed' && args.some((a) => a === '-i' || a.startsWith('-i'))) return false;
  if (
    executable === 'node' ||
    executable === 'python' ||
    executable === 'python3' ||
    executable === 'py'
  ) {
    if (args.length === 1) return true;
    return args.some((a) => a === '--version' || a === '-v' || a === '-V');
  }
  if (executable === 'tsc') {
    return args.includes('--noEmit') || args.includes('-v') || args.includes('--version');
  }
  if (executable === 'npm' || executable === 'pnpm') {
    const sub = args[1] ?? '';
    if (['list', 'ls', 'why', '--version', '-v'].includes(sub)) return true;
    if (sub === 'test') return true;
    if (sub === 'run') {
      return ['test', 'lint', 'typecheck', 'build'].includes(args[2] ?? '');
    }
    return false;
  }
  if (executable === 'npx') {
    return args[1] === 'tsc' && args.includes('--noEmit');
  }
  if (executable === 'git') return isReadonlyGit(words, flags);
  return true;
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
    if (value === '/dev/null' || value === 'NUL') return null;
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

function isPathWord(word: string, fileCommand: boolean): boolean {
  if (word === '' || word.startsWith('-') || word.startsWith('+')) return false;
  if (/^\d+$/.test(word)) return false;
  if (/^s([/|#]).*\1/.test(word)) return false;
  if (word.includes('://') || /[*?]/.test(word)) return false;
  if (/^[A-Za-z]:[\\/]/.test(word)) return true;
  if (word.startsWith('/') || word.startsWith('\\')) return true;
  if (/^\.{1,2}[\\/]/.test(word) || word === '.' || word === '..' || word.startsWith('~')) {
    return true;
  }
  if (word.includes('/') || word.includes('\\')) return true;
  return fileCommand;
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
  if (input.unknownSemantics) return input.tier === 'network' ? 'network' : 'execute';
  return input.tier;
}

/** 命令语义是否为只读（供 Guard 的 readonly 快捷路径与 UI 展示复用） */
export function planHasOnlyReadonlyCommands(plan: ExecutionPlan): boolean {
  return plan.commands.length > 0 && plan.commands.every((c) => c.readonly);
}

export function planOutsideWorkspace(plan: ExecutionPlan, binder: WorkspaceBinder): boolean {
  return plan.paths.some((p) => {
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
