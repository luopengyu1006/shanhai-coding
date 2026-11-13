// 越界作用域与脚本固定：边界类授权的作用域计算。
//
//   1) boundaryRootsOf：一次调用涉及的所有越界根目录（不只是第一个）；
//      classKey 收录全部根，避免「授权 A 目录」被 B 目录的调用复用。
//   2) boundaryDigestOf：命令实际执行的脚本 + 所属技能目录树的内容摘要。
//      摘要进入 classKey → 脚本或技能内容被修改后旧授权自然失效。
//      生成物（__pycache__ / *.pyc / 日志 / 依赖目录）不参与摘要，避免每次运行
//      都被误判成「内容已变化」。
import { type Dirent, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { sha256Hex } from '@shanhai/contracts/utils/sha256';
import { tokenize } from './command-analyzer.ts';
import type { ExecutionPlan, PlannedPath } from './execution-plan.ts';
import { normalizePath } from './paths.ts';
import { SCRIPT_EXT } from './sensitive-operation.ts';
import type { WorkspaceBinder } from './workspace.ts';

/** 单个脚本的固定上限：超过则跳过（仍会由路径边界审核兜底） */
const MAX_SCRIPT_BYTES = 2 * 1024 * 1024;
/** 技能目录树摘要的规模上限 */
const MAX_TREE_FILES = 200;
const MAX_TREE_FILE_BYTES = 1024 * 1024;
const MAX_TREE_BYTES = 8 * 1024 * 1024;
const MAX_TREE_DEPTH = 8;
/** 从越界根向上找 SKILL.md 的层数上限 */
const MAX_SKILL_UP = 8;

/** 生成物 / 依赖目录：内容会随运行变化，不能进入摘要 */
const SKIP_DIRS: ReadonlySet<string> = new Set([
  '__pycache__',
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  '.venv',
  'venv',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
  '.cache',
  'tmp',
]);
const SKIP_FILE = /\.(?:pyc|pyo|log|tmp|swp|swo|lock)$|^\.DS_Store$/i;

/**
 * 本次调用涉及的全部越界根目录（已归一化、排序、去重）。
 *   cwd / cd 本身就是目录；其它路径取其所在目录。
 */
export function boundaryRootsOf(plan: ExecutionPlan, binder: WorkspaceBinder): string[] {
  const roots = new Set<string>();
  for (const p of plan.paths) {
    // cwd / cd 只是工作目录，不是一次文件访问：它不构成越界风险，
    //   也不应让 classKey 随「在哪个目录执行」漂移。
    if (isWorkingDirPath(p)) continue;
    if (binder.contains(p.absolute)) continue;
    const abs = normalizePath(p.absolute);
    // cwd / cd / git / workspaceRoot 的路径本身就是目录；
    //   其它路径（文件）取所在目录，避免把「允许这个文件」放大成「允许整个父目录」以外的误差。
    const isDirLike =
      p.source === 'cwd' ||
      p.source === 'cd' ||
      p.source === 'git' ||
      p.source === 'workspaceRoot';
    roots.add(isDirLike ? abs : normalizePath(dirname(abs)));
  }
  // 越界脚本本身必须进入作用域：`python run.py`（cwd 在工作区外）这类
  //   命令行里没有显式绝对路径，只有 cwd 能定位脚本；脚本目录因此仍要
  //   计入 boundary roots，才能让内容摘要（|h:）生效。
  for (const file of scriptFilesOf(plan)) {
    if (!binder.contains(file)) roots.add(normalizePath(dirname(file)));
  }
  return [...roots].sort();
}

/** 本次调用是否执行了脚本文件（决定 classKey 是否带内容摘要） */
export function planExecutesScript(plan: ExecutionPlan): boolean {
  return scriptFilesOf(plan).length > 0;
}

/** 只读的 cwd / cd 路径：表示「在哪里执行」，不是「访问了什么」 */
export function isWorkingDirPath(p: Pick<PlannedPath, 'intent' | 'source'>): boolean {
  return p.intent === 'read' && (p.source === 'cwd' || p.source === 'cd');
}

/**
 * 命令实际执行的脚本 + 所属技能目录树的内容摘要。
 *   脚本不存在 / 超限 / 无权限时不参与摘要；若一个都取不到则返回 null
 *   （此时 classKey 只按目录定界，内容之后出现会让 classKey 变化并重新审核）。
 */
export function boundaryDigestOf(plan: ExecutionPlan, binder: WorkspaceBinder): string | null {
  const lines = new Set<string>();
  for (const file of scriptFilesOf(plan)) {
    const line = fileLine(file);
    if (line !== null) lines.add(`script:${line}`);
  }
  const skillRoots = new Set<string>();
  for (const root of boundaryRootsOf(plan, binder)) {
    const skillRoot = findSkillRoot(root);
    if (skillRoot !== null) skillRoots.add(skillRoot);
  }
  for (const root of [...skillRoots].sort()) {
    for (const line of skillTreeLines(root)) lines.add(`tree:${root}|${line}`);
  }
  return lines.size === 0 ? null : sha256Hex([...lines].sort().join('\n'));
}

/** 从每条命令段里取第一个脚本参数（跳过可执行体与选项） */
function scriptFilesOf(plan: ExecutionPlan): string[] {
  const files = new Set<string>();
  for (const command of plan.commands) {
    const words = tokenize(command.raw).filter((t) => t.kind === 'word');
    for (let i = 1; i < words.length; i += 1) {
      const raw = words[i]?.value;
      if (raw === undefined) continue;
      const word = stripQuotes(raw);
      if (word === '' || word.startsWith('-')) continue;
      if (!SCRIPT_EXT.test(word)) continue;
      const abs = isAbsolute(word) ? resolve(word) : resolve(command.cwd, word);
      files.add(normalizePath(abs));
      break;
    }
  }
  return [...files].sort();
}

function fileLine(file: string): string | null {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > MAX_SCRIPT_BYTES) return null;
    const buf = readFileSync(file);
    return `${file}|${buf.length}|${sha256Hex(buf.toString('utf8'))}`;
  } catch {
    return null;
  }
}

/** 越界根向上找技能目录（含 SKILL.md 的最近一层） */
function findSkillRoot(dir: string): string | null {
  let current = normalizePath(dir);
  for (let i = 0; i <= MAX_SKILL_UP; i += 1) {
    try {
      if (statSync(join(current, 'SKILL.md')).isFile()) return current;
    } catch {
      // 继续向上
    }
    const parent = normalizePath(dirname(current));
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

/** 技能目录树摘要：相对路径 + 大小 + 内容 sha256，排除生成物与依赖目录 */
function skillTreeLines(root: string): string[] {
  const lines: string[] = [];
  const state = { files: 0, bytes: 0 };
  walkTree(root, root, 0, lines, state);
  return lines;
}

function walkTree(
  root: string,
  dir: string,
  depth: number,
  lines: string[],
  state: { files: number; bytes: number },
): void {
  if (depth > MAX_TREE_DEPTH || state.files >= MAX_TREE_FILES || state.bytes >= MAX_TREE_BYTES) {
    return;
  }
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (state.files >= MAX_TREE_FILES || state.bytes >= MAX_TREE_BYTES) return;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name.toLowerCase())) continue;
      walkTree(root, abs, depth + 1, lines, state);
      continue;
    }
    if (!entry.isFile() || SKIP_FILE.test(entry.name)) continue;
    try {
      const stat = statSync(abs);
      if (!stat.isFile() || stat.size > MAX_TREE_FILE_BYTES) continue;
      const buf = readFileSync(abs);
      state.files += 1;
      state.bytes += buf.length;
      const rel = normalizePath(relative(root, abs));
      lines.push(`${rel}|${buf.length}|${sha256Hex(buf.toString('utf8'))}`);
    } catch {
      // 读取失败的文件不参与摘要
    }
  }
}

function stripQuotes(s: string): string {
  const first = s[0];
  if ((first === '"' || first === "'") && s.endsWith(first)) return s.slice(1, -1);
  return s;
}
