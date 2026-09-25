import { execSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTool } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  gitBlameTool,
  gitBranchTool,
  gitCommitTool,
  gitDiffTool,
  gitLogTool,
  gitShowTool,
  gitStashTool,
  gitStatusTool,
} from './git-tools.ts';

function tryGit(...args: string[]): string {
  try {
    return execSync(`git ${args.map((a) => `"${a.replace(/"/g, '\\"')}"`).join(' ')}`, {
      encoding: 'utf-8',
    });
  } catch (_e) {
    return '';
  }
}

describe('git tools (M2-18)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-git-'));
    tryGit('-C', dir, 'init', '-q');
    tryGit('-C', dir, 'config', 'user.email', 'test@example.com');
    tryGit('-C', dir, 'config', 'user.name', 'test');
    writeFileSync(join(dir, 'a.txt'), 'hello\n');
    tryGit('-C', dir, 'add', 'a.txt');
    tryGit('-C', dir, 'commit', '-q', '-m', 'init');
    writeFileSync(join(dir, 'a.txt'), 'hello\nworld\n');
    writeFileSync(join(dir, 'b.txt'), 'new file\n');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('git_status returns staged/unstaged/untracked', async () => {
    tryGit('-C', dir, 'add', 'b.txt');
    // b.txt 已 git add → porcelain v2 记为 `1 A.`，属 staged；它不可能同时是 untracked。
    // untracked 桶需要一个从未进 index 的文件（porcelain v2 记为 `? <path>`）。
    writeFileSync(join(dir, 'c.txt'), 'untracked\n');
    const r = await runTool(gitStatusTool, { workspaceRoot: dir }, {} as never);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.staged.some((s) => s.path === 'b.txt')).toBe(true);
      expect(r.value.unstaged.some((s) => s.path === 'a.txt')).toBe(true);
      expect(r.value.untracked).toContain('c.txt');
      expect(r.value.untracked).not.toContain('b.txt');
      expect(r.value.branch).toMatch(/.+/);
    }
  });

  it('git_diff returns file-level stats', async () => {
    const r = await runTool(gitDiffTool, { workspaceRoot: dir }, {} as never);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.files.some((f) => f.path === 'a.txt' && f.additions > 0)).toBe(true);
      expect(r.value.files.some((f) => f.path === 'b.txt')).toBe(true);
    }
  });

  it('git_log returns commit history', async () => {
    const r = await runTool(gitLogTool, { workspaceRoot: dir, n: 5 }, {} as never);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.entries.length).toBeGreaterThanOrEqual(1);
      expect(r.value.entries[0]?.subject).toContain('init');
    }
  });

  it('git_branch list returns current branch', async () => {
    const r = await runTool(gitBranchTool, { workspaceRoot: dir, action: 'list' }, {} as never);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.branches.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('git_branch create + switch works', async () => {
    let r = await runTool(
      gitBranchTool,
      { workspaceRoot: dir, action: 'create', name: 'feat-x' },
      {} as never,
    );
    expect(r.ok).toBe(true);
    r = await runTool(
      gitBranchTool,
      { workspaceRoot: dir, action: 'switch', name: 'feat-x' },
      {} as never,
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.current).toBe('feat-x');
  });

  it('git_stash push then list', async () => {
    let r = await runTool(
      gitStashTool,
      { workspaceRoot: dir, action: 'push', message: 'WIP' },
      {} as never,
    );
    expect(r.ok).toBe(true);
    r = await runTool(gitStashTool, { workspaceRoot: dir, action: 'list' }, {} as never);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.stashes.length).toBeGreaterThanOrEqual(1);
  });

  it('git_commit creates a new commit with hash', async () => {
    tryGit('-C', dir, 'add', '-A');
    const r = await runTool(gitCommitTool, { workspaceRoot: dir, message: 'feat' }, {} as never);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.sha.length).toBeGreaterThan(0);
    }
  });

  it('git_blame annotates each line', async () => {
    const r = await runTool(gitBlameTool, { workspaceRoot: dir, path: 'a.txt' }, {} as never);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.lines.length).toBeGreaterThan(0);
    }
  });

  it('git_show returns commit metadata', async () => {
    const r = await runTool(gitShowTool, { workspaceRoot: dir, ref: 'HEAD' }, {} as never);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.metadata['commit']).toBeDefined();
    }
  });

  it('git_status rejects missing workspaceRoot', async () => {
    const r = await runTool(gitStatusTool, {} as never, {} as never);
    expect(r.ok).toBe(false);
  });
});
