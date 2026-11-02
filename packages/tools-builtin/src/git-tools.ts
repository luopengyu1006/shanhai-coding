// SPEC §9.3.4 Git 工具集：status/diff/log/blame/show/commit/branch/stash
//   写操作（commit/branch/stash）标 tier=write 或 destructive，强制前置 snapshot
//   porcelain v2 解析；diff 大文件外部化并给出文件级统计摘要
//   git 命令依赖：环境层负责安装 git（M0 已加入 onlyBuiltDependencies）

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  err,
  ok,
  type Result,
  type Tool,
  ToolExecutionError,
  ToolValidationError,
} from '@shanhai/contracts';
import { buildChildEnv, resolveGitBinary } from '@shanhai/guard';
import { externalizedRef, inlineResult, makeManifest } from './manifest.ts';

const execFileP = promisify(execFile);

export interface GitStatusInput {
  workspaceRoot: string;
}

export interface GitStatusOutput {
  branch: string;
  staged: Array<{ path: string; status: string }>;
  unstaged: Array<{ path: string; status: string }>;
  untracked: string[];
}

export interface GitDiffInput {
  workspaceRoot: string;
  staged?: boolean;
  path?: string;
  ref?: string;
  maxBytes?: number;
}

export interface GitDiffOutput {
  files: Array<{ path: string; additions: number; deletions: number; changeType: string }>;
  unifiedDiff: string;
  truncated: boolean;
}

export interface GitLogInput {
  workspaceRoot: string;
  n?: number;
  path?: string;
  author?: string;
}

export interface GitLogEntry {
  sha: string;
  author: string;
  date: string;
  subject: string;
}

export interface GitLogOutput {
  entries: GitLogEntry[];
}

export interface GitBlameInput {
  workspaceRoot: string;
  path: string;
}

export interface GitBlameLine {
  sha: string;
  author: string;
  date: string;
  content: string;
}

export interface GitBlameOutput {
  lines: GitBlameLine[];
}

export interface GitShowInput {
  workspaceRoot: string;
  ref: string;
}

export interface GitShowOutput {
  content: string;
  metadata: Record<string, string>;
}

export interface GitCommitInput {
  workspaceRoot: string;
  message: string;
  paths?: string[];
}

export interface GitCommitOutput {
  sha: string;
  message: string;
}

export interface GitBranchInput {
  workspaceRoot: string;
  action: 'list' | 'create' | 'switch' | 'delete';
  name?: string;
  startPoint?: string;
}

export interface GitBranchOutput {
  current: string;
  branches: string[];
}

export interface GitStashInput {
  workspaceRoot: string;
  action: 'push' | 'pop' | 'list' | 'drop';
  message?: string;
  stashId?: string;
}

export interface GitStashOutput {
  stashes: Array<{ id: string; message: string }>;
}

async function runGit(
  args: string[],
  cwd: string,
  maxBytes?: number,
): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileP(resolveGitBinary(), args, {
      cwd,
      // git 自身不装载外部代码，走 L0 即可；清洗掉宿主凭据变量，
      //   避免 `git log -p` 的输出意外把 token 带进 trace / prompt。
      env: buildChildEnv().env,
      maxBuffer: maxBytes ?? 4 * 1024 * 1024,
    });
    return { stdout, stderr, code: 0 };
  } catch (e) {
    const err_ = e as { stdout?: string; stderr?: string; code?: number | string };
    // 未安装 git（或不在 PATH / 随包缺失）时 execFile 抛 ENOENT：
    //   转成可执行的中文提示，而不是把 `spawn git ENOENT` 直接丢给模型。
    const missing = err_.code === 'ENOENT' || /ENOENT/.test((e as Error).message ?? '');
    return {
      stdout: err_.stdout ?? '',
      stderr: missing
        ? '未找到 git 可执行文件：请安装 git（https://git-scm.com/downloads），或设置 SHANHAI_GIT_PATH 指向 git'
        : (err_.stderr ?? (e as Error).message),
      code: typeof err_.code === 'number' ? err_.code : 1,
    };
  }
}

export const gitStatusTool: Tool<GitStatusInput, GitStatusOutput> = {
  manifest: makeManifest({
    name: 'git_status',
    title: 'Git Status (porcelain v2)',
    description: '解析 git status --porcelain=v2 输出为结构化分支/暂存/未暂存/未跟踪列表。',
    whenToUse: '改完代码后查看当前仓库状态',
    permission: 'read',
    stages: ['explore', 'verify'],
    tags: ['git'],
    concurrencySafe: true,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['workspaceRoot'],
      properties: { workspaceRoot: { type: 'string' } },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['workspaceRoot'] !== 'string')
      return err(new ToolValidationError({ message: 'workspaceRoot required' }));
    return ok({ workspaceRoot: i['workspaceRoot'] });
  },
  async execute(input): Promise<Result<GitStatusOutput>> {
    const r1 = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], input.workspaceRoot);
    const branch = r1.stdout.trim() || 'HEAD (detached)';
    const r2 = await runGit(
      ['status', '--porcelain=v2', '--branch', '--untracked-files=all'],
      input.workspaceRoot,
    );
    if (r2.code !== 0) return err(new ToolExecutionError({ message: r2.stderr }));
    const { staged, unstaged, untracked } = parsePorcelainV2(r2.stdout);
    return ok({ branch, staged, unstaged, untracked });
  },
};

function parsePorcelainV2(stdout: string): {
  staged: GitStatusOutput['staged'];
  unstaged: GitStatusOutput['unstaged'];
  untracked: string[];
} {
  const staged: GitStatusOutput['staged'] = [];
  const unstaged: GitStatusOutput['unstaged'] = [];
  const untracked: string[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const ln = raw.trimEnd();
    if (!ln) continue;
    if (ln[0] === '?') {
      untracked.push(ln.slice(2));
      continue;
    }
    collectPorcelainChange(ln, staged, unstaged);
  }
  return { staged, unstaged, untracked };
}

// porcelain v2 记录类型：'1' 普通变更 / '2' 重命名或复制 / 'u' 未合并 / '?' 未跟踪 / '!' 被忽略 / '#' 分支头
function collectPorcelainChange(
  ln: string,
  staged: GitStatusOutput['staged'],
  unstaged: GitStatusOutput['unstaged'],
): void {
  const kind = ln[0];
  if (kind !== '1' && kind !== '2' && kind !== 'u') return;
  const f = ln.split(' ');
  const xy = f[1] ?? '..';
  // 1/u: "1 XY sub mH mI mW hH hI path"（path 可含空格 → 取第 9 段起的剩余部分）
  // 2:   "2 XY sub mH mI mW hH hI Xscore path origPath"（path 在第 10 段）
  const path = (kind === '2' ? f[9] : f.slice(8).join(' ')) ?? '';
  if (!path) return;
  const x = xy[0];
  const y = xy[1];
  if (x && x !== '.') staged.push({ path, status: x });
  if (y && y !== '.') unstaged.push({ path, status: y });
}

export const gitDiffTool: Tool<GitDiffInput, GitDiffOutput> = {
  manifest: makeManifest({
    name: 'git_diff',
    title: 'Git Diff',
    description: 'git diff 包装：文件级统计摘要 + unified diff；大输出自动外部化。',
    whenToUse: '查看本次改动',
    permission: 'read',
    stages: ['explore', 'verify', 'review'],
    tags: ['git'],
    concurrencySafe: true,
    externalizesResult: true,
    cost: { tier: 'medium' },
    schema: {
      type: 'object',
      required: ['workspaceRoot'],
      properties: {
        workspaceRoot: { type: 'string' },
        staged: { type: 'boolean' },
        path: { type: 'string' },
        ref: { type: 'string' },
        maxBytes: { type: 'number' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['workspaceRoot'] !== 'string')
      return err(new ToolValidationError({ message: 'workspaceRoot required' }));
    return ok({
      workspaceRoot: i['workspaceRoot'],
      ...(i['staged'] !== undefined ? { staged: i['staged'] as boolean } : {}),
      ...(i['path'] !== undefined ? { path: i['path'] as string } : {}),
      ...(i['ref'] !== undefined ? { ref: i['ref'] as string } : {}),
      ...(i['maxBytes'] !== undefined ? { maxBytes: i['maxBytes'] as number } : {}),
    });
  },
  async execute(input): Promise<Result<GitDiffOutput>> {
    const maxBytes = input.maxBytes ?? 256 * 1024;
    const r = await runGit(buildNumstatArgs(input), input.workspaceRoot, maxBytes);
    if (r.code !== 0) return err(new ToolExecutionError({ message: r.stderr }));
    const files = parseNumstat(r.stdout);
    if (!input.staged && !input.ref) {
      await appendUntrackedFiles(input.workspaceRoot, input.path, files);
    }
    const r2 = await runGit(buildUnifiedDiffArgs(input), input.workspaceRoot, maxBytes);
    const unifiedDiff = r2.stdout;
    const truncated = unifiedDiff.length >= maxBytes - 1;
    void inlineResult;
    return ok({ files, unifiedDiff, truncated });
  },
};

function buildNumstatArgs(input: GitDiffInput): string[] {
  const args = ['diff', '--numstat', '--no-color'];
  if (input.staged) args.push('--cached');
  if (input.ref) args.push(input.ref);
  if (input.path) args.push('--', input.path);
  return args;
}

function buildUnifiedDiffArgs(input: GitDiffInput): string[] {
  return [
    'diff',
    '--no-color',
    ...(input.staged ? ['--cached'] : []),
    ...(input.ref ? [input.ref] : []),
    ...(input.path ? ['--', input.path] : []),
  ];
}

const NUMSTAT_LINE_RE = /^(\d+|-)\s+(\d+|-)\s+(\S+)$/;

function parseNumstat(stdout: string): GitDiffOutput['files'] {
  const files: GitDiffOutput['files'] = [];
  for (const ln of stdout.split('\n')) {
    const m = NUMSTAT_LINE_RE.exec(ln);
    if (!m) continue;
    const additions = m[1] === '-' ? 0 : Number(m[1]);
    const deletions = m[2] === '-' ? 0 : Number(m[2]);
    files.push({
      path: m[3] ?? '',
      additions,
      deletions,
      changeType: additions + deletions === 0 ? 'unchanged' : 'modified',
    });
  }
  return files;
}

// git diff 只比较「工作区 ↔ index ↔ ref」，未跟踪的新文件不会出现在 numstat 里；
// 但对 Agent 而言新建文件同样属于「本次改动」，故在工作区级 diff（未指定 staged/ref）时补入文件级统计。
async function appendUntrackedFiles(
  workspaceRoot: string,
  pathFilter: string | undefined,
  files: GitDiffOutput['files'],
): Promise<void> {
  const args = ['status', '--porcelain=v2', '--untracked-files=all'];
  if (pathFilter) args.push('--', pathFilter);
  const r = await runGit(args, workspaceRoot);
  if (r.code !== 0) return;
  const seen = new Set(files.map((f) => f.path));
  for (const raw of r.stdout.split(/\r?\n/)) {
    const ln = raw.trimEnd();
    if (!ln.startsWith('? ')) continue;
    const p = ln.slice(2);
    if (!p || seen.has(p)) continue;
    seen.add(p);
    files.push({
      path: p,
      additions: countLines(workspaceRoot, p),
      deletions: 0,
      changeType: 'added',
    });
  }
}

function countLines(workspaceRoot: string, relPath: string): number {
  let text: string;
  try {
    text = readFileSync(resolve(workspaceRoot, relPath), 'utf-8');
  } catch {
    return 0;
  }
  if (text === '') return 0;
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

export const gitLogTool: Tool<GitLogInput, GitLogOutput> = {
  manifest: makeManifest({
    name: 'git_log',
    title: 'Git Log',
    description: 'git log 包装：结构化提交列表（SHA / author / date / subject）。',
    whenToUse: '查看提交历史',
    permission: 'read',
    stages: ['explore', 'review'],
    tags: ['git'],
    concurrencySafe: true,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['workspaceRoot'],
      properties: {
        workspaceRoot: { type: 'string' },
        n: { type: 'number' },
        path: { type: 'string' },
        author: { type: 'string' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['workspaceRoot'] !== 'string')
      return err(new ToolValidationError({ message: 'workspaceRoot required' }));
    return ok({
      workspaceRoot: i['workspaceRoot'],
      ...(i['n'] !== undefined ? { n: i['n'] as number } : {}),
      ...(i['path'] !== undefined ? { path: i['path'] as string } : {}),
      ...(i['author'] !== undefined ? { author: i['author'] as string } : {}),
    });
  },
  async execute(input): Promise<Result<GitLogOutput>> {
    const args = [
      'log',
      `--pretty=format:%H%x09%an%x09%ad%x09%s`,
      '--date=iso',
      `-n${input.n ?? 20}`,
    ];
    if (input.author) args.push(`--author=${input.author}`);
    if (input.path) args.push('--', input.path);
    const r = await runGit(args, input.workspaceRoot);
    if (r.code !== 0) return err(new ToolExecutionError({ message: r.stderr }));
    const entries: GitLogEntry[] = [];
    for (const ln of r.stdout.split('\n')) {
      if (!ln) continue;
      const parts = ln.split('\t');
      if (parts.length < 4) continue;
      entries.push({
        sha: parts[0] ?? '',
        author: parts[1] ?? '',
        date: parts[2] ?? '',
        subject: (parts.slice(3).join('\t') ?? '').slice(0, 200),
      });
    }
    return ok({ entries });
  },
};

export const gitBlameTool: Tool<GitBlameInput, GitBlameOutput> = {
  manifest: makeManifest({
    name: 'git_blame',
    title: 'Git Blame',
    description: '行级溯源（SHA / author / date / content）。',
    whenToUse: '追溯某行代码的来源',
    permission: 'read',
    stages: ['explore', 'review'],
    tags: ['git'],
    concurrencySafe: true,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['workspaceRoot', 'path'],
      properties: { workspaceRoot: { type: 'string' }, path: { type: 'string' } },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['workspaceRoot'] !== 'string' || typeof i['path'] !== 'string')
      return err(new ToolValidationError({ message: 'workspaceRoot and path required' }));
    return ok({ workspaceRoot: i['workspaceRoot'], path: i['path'] });
  },
  async execute(input): Promise<Result<GitBlameOutput>> {
    const r = await runGit(['blame', '--line-porcelain', input.path], input.workspaceRoot);
    if (r.code !== 0) return err(new ToolExecutionError({ message: r.stderr }));
    return ok({ lines: parseLinePorcelain(r.stdout) });
  },
};

const BLAME_RECORD_HEAD_RE = /^([0-9a-f]{7,40}) \d+ \d+(?: \d+)?$/;

function parseLinePorcelain(stdout: string): GitBlameLine[] {
  const lines: GitBlameLine[] = [];
  let pending: GitBlameLine | null = null;
  for (const raw of stdout.split(/\r?\n/)) {
    // line-porcelain 每条记录：头部 "<sha> <origLine> <finalLine>[ <numLines>]"，
    // 其后是若干 "key value" 元数据行，最终以 TAB 开头的源码内容行收尾。
    const head = BLAME_RECORD_HEAD_RE.exec(raw);
    if (head) {
      pending = { sha: head[1] ?? '', author: '', date: '', content: '' };
      continue;
    }
    if (raw.startsWith('\t')) {
      if (pending) lines.push({ ...pending, content: raw.slice(1) });
      pending = null;
      continue;
    }
    applyBlameMetadata(raw, pending);
  }
  return lines;
}

function applyBlameMetadata(raw: string, pending: GitBlameLine | null): void {
  if (!pending) return;
  if (raw.startsWith('author ')) pending.author = raw.slice('author '.length);
  else if (raw.startsWith('author-time ')) pending.date = raw.slice('author-time '.length);
}

export const gitShowTool: Tool<GitShowInput, GitShowOutput> = {
  manifest: makeManifest({
    name: 'git_show',
    title: 'Git Show',
    description: '查看指定 ref 处的提交内容（patch + metadata）。',
    whenToUse: '查看单个提交的细节',
    permission: 'read',
    stages: ['explore', 'review'],
    tags: ['git'],
    concurrencySafe: true,
    externalizesResult: true,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['workspaceRoot', 'ref'],
      properties: { workspaceRoot: { type: 'string' }, ref: { type: 'string' } },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['workspaceRoot'] !== 'string' || typeof i['ref'] !== 'string')
      return err(new ToolValidationError({ message: 'workspaceRoot and ref required' }));
    return ok({ workspaceRoot: i['workspaceRoot'], ref: i['ref'] });
  },
  async execute(input): Promise<Result<GitShowOutput>> {
    const r = await runGit(['show', '--no-color', input.ref], input.workspaceRoot);
    if (r.code !== 0) return err(new ToolExecutionError({ message: r.stderr }));
    const [header, ...rest] = r.stdout.split('\n\n');
    return ok({ content: rest.join('\n\n').trim(), metadata: parseShowHeader(header ?? '') });
  },
};

function parseShowHeader(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const ln of header.split('\n')) {
    const idx = ln.indexOf(' ');
    if (idx < 0) continue;
    out[ln.slice(0, idx)] = ln.slice(idx + 1);
  }
  return out;
}

export const gitCommitTool: Tool<GitCommitInput, GitCommitOutput> = {
  manifest: makeManifest({
    name: 'git_commit',
    title: 'Git Commit',
    description: 'git commit -m；写操作，强制前置 snapshot。',
    whenToUse: '显式提交时',
    permission: 'write',
    stages: ['verify', 'cleanup'],
    tags: ['git'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['workspaceRoot', 'message'],
      properties: {
        workspaceRoot: { type: 'string' },
        message: { type: 'string' },
        paths: { type: 'array' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['workspaceRoot'] !== 'string' || typeof i['message'] !== 'string')
      return err(new ToolValidationError({ message: 'workspaceRoot and message required' }));
    return ok({
      workspaceRoot: i['workspaceRoot'],
      message: i['message'],
      ...(i['paths'] !== undefined ? { paths: i['paths'] as string[] } : {}),
    });
  },
  async execute(input): Promise<Result<GitCommitOutput>> {
    if (input.paths && input.paths.length > 0) {
      const a = await runGit(['add', '--', ...input.paths], input.workspaceRoot);
      if (a.code !== 0) return err(new ToolExecutionError({ message: a.stderr }));
    } else {
      const a = await runGit(['add', '-A'], input.workspaceRoot);
      if (a.code !== 0) return err(new ToolExecutionError({ message: a.stderr }));
    }
    const r = await runGit(['commit', '-m', input.message], input.workspaceRoot);
    if (r.code !== 0) return err(new ToolExecutionError({ message: r.stderr }));
    const shaRes = await runGit(['rev-parse', 'HEAD'], input.workspaceRoot);
    return ok({ sha: shaRes.stdout.trim(), message: input.message });
  },
};

export const gitBranchTool: Tool<GitBranchInput, GitBranchOutput> = {
  manifest: makeManifest({
    name: 'git_branch',
    title: 'Git Branch',
    description: '列出 / 创建 / 切换 / 删除分支。',
    whenToUse: '分支管理',
    permission: 'write',
    stages: ['verify', 'cleanup'],
    tags: ['git'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['workspaceRoot', 'action'],
      properties: {
        workspaceRoot: { type: 'string' },
        action: { type: 'string', enum: ['list', 'create', 'switch', 'delete'] },
        name: { type: 'string' },
        startPoint: { type: 'string' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['workspaceRoot'] !== 'string')
      return err(new ToolValidationError({ message: 'workspaceRoot required' }));
    const action = i['action'];
    if (action !== 'list' && action !== 'create' && action !== 'switch' && action !== 'delete')
      return err(new ToolValidationError({ message: 'action must be list/create/switch/delete' }));
    if (
      (action === 'create' || action === 'switch' || action === 'delete') &&
      typeof i['name'] !== 'string'
    )
      return err(new ToolValidationError({ message: 'name required for create/switch/delete' }));
    return ok({
      workspaceRoot: i['workspaceRoot'],
      action,
      ...(i['name'] !== undefined ? { name: i['name'] as string } : {}),
      ...(i['startPoint'] !== undefined ? { startPoint: i['startPoint'] as string } : {}),
    });
  },
  async execute(input): Promise<Result<GitBranchOutput>> {
    const cur = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], input.workspaceRoot);
    const current = cur.stdout.trim() || 'HEAD';
    if (input.action === 'list') {
      const r = await runGit(['branch', '--list', '--no-color'], input.workspaceRoot);
      if (r.code !== 0) return err(new ToolExecutionError({ message: r.stderr }));
      const branches = r.stdout
        .split('\n')
        .map((l) => l.replace(/^\*\s+/, '').trim())
        .filter(Boolean);
      return ok({ current, branches });
    }
    const name = input.name ?? '';
    let args: string[];
    if (input.action === 'create') {
      args = ['branch', name, ...(input.startPoint ? [input.startPoint] : [])];
    } else if (input.action === 'switch') {
      // switch 的目标是「已存在分支」；只有显式给了 startPoint 才 -c 新建并切换，
      // 否则 `git switch -c <已存在分支>` 必然 fatal: a branch named ... already exists
      args = input.startPoint ? ['switch', '-c', name, input.startPoint] : ['switch', name];
    } else {
      args = ['branch', '-D', name];
    }
    const r = await runGit(args, input.workspaceRoot);
    if (r.code !== 0) return err(new ToolExecutionError({ message: r.stderr }));
    const after = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], input.workspaceRoot);
    const afterCur = after.stdout.trim() || (input.name ?? '');
    return ok({ current: afterCur, branches: [afterCur] });
  },
};

export const gitStashTool: Tool<GitStashInput, GitStashOutput> = {
  manifest: makeManifest({
    name: 'git_stash',
    title: 'Git Stash',
    description: 'git stash push/pop/list/drop。',
    whenToUse: '暂存当前未提交改动',
    permission: 'write',
    stages: ['cleanup'],
    tags: ['git'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['workspaceRoot', 'action'],
      properties: {
        workspaceRoot: { type: 'string' },
        action: { type: 'string', enum: ['push', 'pop', 'list', 'drop'] },
        message: { type: 'string' },
        stashId: { type: 'string' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['workspaceRoot'] !== 'string')
      return err(new ToolValidationError({ message: 'workspaceRoot required' }));
    const action = i['action'];
    if (action !== 'push' && action !== 'pop' && action !== 'list' && action !== 'drop')
      return err(new ToolValidationError({ message: 'action must be push/pop/list/drop' }));
    return ok({
      workspaceRoot: i['workspaceRoot'],
      action,
      ...(i['message'] !== undefined ? { message: i['message'] as string } : {}),
      ...(i['stashId'] !== undefined ? { stashId: i['stashId'] as string } : {}),
    });
  },
  async execute(input): Promise<Result<GitStashOutput>> {
    const failure = await runStashAction(input);
    if (failure !== null) return err(new ToolExecutionError({ message: failure }));
    const list = await runGit(['stash', 'list', '--pretty=format:%gd %s'], input.workspaceRoot);
    return ok({ stashes: parseStashList(list.stdout) });
  },
};

// list 无副作用，只返回需要执行的 stash 子命令参数
function buildStashArgs(input: GitStashInput): string[] | null {
  if (input.action === 'push') {
    const args = ['stash', 'push', '-u'];
    if (input.message) args.push('-m', input.message);
    return args;
  }
  if (input.action === 'pop') return withOptionalStashId(['stash', 'pop'], input.stashId);
  if (input.action === 'drop') return withOptionalStashId(['stash', 'drop'], input.stashId);
  return null;
}

function withOptionalStashId(args: string[], stashId: string | undefined): string[] {
  return stashId ? [...args, stashId] : args;
}

// 返回 null 表示成功，否则返回 git 的 stderr
async function runStashAction(input: GitStashInput): Promise<string | null> {
  const args = buildStashArgs(input);
  if (args === null) return null;
  const r = await runGit(args, input.workspaceRoot);
  return r.code === 0 ? null : r.stderr;
}

function parseStashList(stdout: string): GitStashOutput['stashes'] {
  const stashes: GitStashOutput['stashes'] = [];
  for (const ln of stdout.split('\n')) {
    if (!ln) continue;
    const [id, ...rest] = ln.split(' ');
    stashes.push({ id: id ?? '', message: rest.join(' ') });
  }
  return stashes;
}

void externalizedRef;
