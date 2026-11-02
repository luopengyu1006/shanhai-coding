// W3 mission 层：门禁 IO（快照 + git diff 收集）
//   与 kernel/guard.ts 的纯判定分工：这里只负责读盘与执行 git，不做规则解释。

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { locateGit } from '@shanhai/guard';
import type { AddedLine, GuardConfig, GuardSnapshot, GuardViolation } from '@shanhai/kernel';

const execFileP = promisify(execFile);

const IGNORED_DIRS = new Set([
  '.git',
  '.shanhai',
  'node_modules',
  'dist',
  'build',
  '.venv',
  '__pycache__',
]);

const MAX_FILES = 5000;
const MAX_UNTRACKED_BYTES = 256 * 1024;

export interface SnapshotOptions {
  workspace: string;
  config: GuardConfig;
  /** 规格/裁决等外部文档的绝对路径 */
  docs: readonly string[];
  /** 完成台账（CHANGELOG）的绝对路径 */
  ledger?: readonly string[];
}

/** 默认保护的构建/依赖清单：无人工批准不得改动（避免改依赖或测试入口来绕过验收） */
export const DEFAULT_MANIFEST_PATHS: readonly string[] = [
  'pyproject.toml',
  'uv.lock',
  'setup.py',
  'setup.cfg',
  'tox.ini',
  'pytest.ini',
  'requirements.txt',
  'package.json',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'Makefile',
  'tsconfig.json',
  'tsconfig.base.json',
  'biome.json',
  'biome.jsonc',
];

/**
 * 从验收命令里提取「仓库内真实存在的文件/目录」作为验收资产。
 * 这些路径由命令本身引用（如 `node check.js`、`pytest tests/`），改它们等于改验收执行体。
 */
export async function discoverAcceptancePaths(
  workspace: string,
  commands: readonly string[],
): Promise<string[]> {
  const found = new Set<string>();
  for (const command of commands) {
    for (const token of tokenizeCommand(command)) {
      const candidate = normalizeToken(token);
      if (candidate === null) continue;
      const abs = resolve(workspace, candidate);
      if (!isInside(workspace, abs)) continue;
      if (!existsSync(abs)) continue;
      found.add(toRel(workspace, abs));
    }
  }
  return [...found].sort();
}

/** 仓库里实际存在的构建/依赖清单 */
export function existingManifestPaths(
  workspace: string,
  manifests: readonly string[] = DEFAULT_MANIFEST_PATHS,
): string[] {
  return manifests.filter((manifest) => existsSync(join(workspace, manifest)));
}

export async function snapshotProtected(opts: SnapshotOptions): Promise<GuardSnapshot> {
  const files: Record<string, string> = {};
  const seen = new Set<string>();

  const visit = async (absPath: string): Promise<void> => {
    if (Object.keys(files).length >= MAX_FILES) return;
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(absPath);
    } catch {
      return;
    }
    if (info.isDirectory()) {
      const entries = await readdir(absPath, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
        await visit(join(absPath, entry.name));
      }
      return;
    }
    if (!info.isFile()) return;
    const rel = toRel(opts.workspace, absPath);
    if (seen.has(rel)) return;
    seen.add(rel);
    files[rel] = await hashFile(absPath);
  };

  for (const dir of opts.config.testDirs) {
    await visit(join(opts.workspace, dir));
  }
  for (const acceptance of opts.config.acceptancePaths) {
    await visit(join(opts.workspace, acceptance));
  }
  for (const frozen of opts.config.frozenPaths) {
    await visit(join(opts.workspace, frozen));
  }

  const docs: Record<string, string> = {};
  for (const doc of opts.docs) {
    if (existsSync(doc)) docs[doc] = await hashFile(doc);
  }
  const ledger: Record<string, string> = {};
  for (const item of opts.ledger ?? []) {
    if (existsSync(item)) ledger[item] = await hashFile(item);
  }
  return { files, docs, ledger };
}

/** 收集「被新增的行」：已跟踪文件的未暂存 diff + 未跟踪文本文件全文 */
export async function collectAddedLines(workspace: string): Promise<AddedLine[]> {
  if (!existsSync(join(workspace, '.git'))) return [];
  const out: AddedLine[] = [];

  const diff = await git(workspace, ['diff', '--no-color', '-U0']);
  out.push(...parseUnifiedDiff(diff));

  const status = await git(workspace, ['status', '--porcelain']);
  for (const raw of status.split('\n')) {
    if (!raw.startsWith('?? ')) continue;
    const rel = unquote(raw.slice(3).trim());
    const abs = join(workspace, rel);
    const lines = await readUntrackedLines(abs, workspace);
    out.push(...lines);
  }
  return out;
}

/** 当前新增行 - 基线新增行（避免把用户跑 mission 前就有的未提交改动算作违规） */
export function diffAddedLines(
  current: readonly AddedLine[],
  baseline: readonly AddedLine[],
): AddedLine[] {
  const base = new Set(baseline.map((l) => `${l.path}\u0000${l.line}`));
  return current.filter((l) => !base.has(`${l.path}\u0000${l.line}`));
}

export function mergeViolations(
  ...groups: ReadonlyArray<readonly GuardViolation[]>
): GuardViolation[] {
  const seen = new Set<string>();
  const out: GuardViolation[] = [];
  for (const group of groups) {
    for (const v of group) {
      const key = `${v.code}|${v.path}|${v.detail}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(v);
    }
  }
  return out;
}

function parseUnifiedDiff(diff: string): AddedLine[] {
  const out: AddedLine[] = [];
  let currentPath = '';
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(raw);
      currentPath = unquote((m?.[2] ?? '').trim());
      continue;
    }
    if (raw.startsWith('+++') || raw.startsWith('---')) continue;
    if (!raw.startsWith('+')) continue;
    out.push({ path: currentPath, line: raw.slice(1) });
  }
  return out;
}

async function readUntrackedLines(absPath: string, workspace: string): Promise<AddedLine[]> {
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(absPath);
  } catch {
    return [];
  }
  if (info.isDirectory()) {
    const entries = await readdir(absPath, { withFileTypes: true });
    const nested: AddedLine[] = [];
    for (const entry of entries) {
      if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
      nested.push(...(await readUntrackedLines(join(absPath, entry.name), workspace)));
    }
    return nested;
  }
  if (!info.isFile() || info.size > MAX_UNTRACKED_BYTES) return [];
  const rel = toRel(workspace, absPath);
  try {
    const text = await readFile(absPath, 'utf8');
    if (text.includes('\u0000')) return [];
    return text
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => ({ path: rel, line }));
  } catch {
    return [];
  }
}

let warnedMissingGit = false;

async function git(cwd: string, args: readonly string[]): Promise<string> {
  try {
    const located = locateGit();
    if (!located.ok) {
      // 不能静默：无 git 时 diff 恒为空，越界/作弊检测会形同虚设，
      //   必须让用户在 stderr 看到「守护已降级」。
      if (!warnedMissingGit) {
        warnedMissingGit = true;
        process.stderr.write(
          '[mission-guard] 未找到 git：无法采集 diff，越界/作弊检测已降级（结果不可信）\n',
        );
      }
      return '';
    }
    const { stdout } = await execFileP(located.value.binaryPath, [...args], {
      cwd,
      maxBuffer: 50 * 1024 * 1024,
      windowsHide: true,
    });
    return String(stdout);
  } catch {
    return '';
  }
}

async function hashFile(absPath: string): Promise<string> {
  const bytes = await readFile(absPath);
  return createHash('sha256').update(bytes).digest('hex');
}

function toRel(workspace: string, absPath: string): string {
  return relative(workspace, absPath).replace(/\\/g, '/');
}

function unquote(value: string): string {
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    return value.slice(1, -1);
  }
  return value;
}

function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const match of command.matchAll(pattern)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? '';
    if (raw.length > 0) tokens.push(raw);
  }
  return tokens;
}

/** 过滤掉标志、环境变量、URL、命令词；返回可能的工作区相对路径 */
function normalizeToken(token: string): string | null {
  const value = token.trim().replace(/[;,]+$/, '');
  if (value.length === 0) return null;
  if (value.startsWith('-')) return null;
  if (value.startsWith('$')) return null;
  if (value.includes('://')) return null;
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) return null;
  if (value.includes('=')) return null;
  return value;
}

function isInside(root: string, abs: string): boolean {
  const rel = relative(root, abs);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}
