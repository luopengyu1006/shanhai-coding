import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuthorizeRequest, PermissionTier } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Guard } from './guard.ts';

describe('Guard 工作区绑定 + 敏感操作审核', () => {
  let root: string;
  let outsideScript: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'shanhai-guard-'));
    mkdirSync(join(root, 'src'));
    outsideScript = join(tmpdir(), 'shanhai-external', 'build.js');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function req(tool: string, tier: PermissionTier, args: unknown): AuthorizeRequest {
    return { detail: { tool: tool, toolName: tool, tier, args: args as Record<string, unknown> } };
  }

  it('allows relative reads that resolve inside the bound root', async () => {
    const g = new Guard({ workspaceRoot: root });
    const out = await g.authorize(req('read_file', 'read', { path: 'src/a.ts' }));
    expect(out.allowed).toBe(true);
    if (out.allowed === true) expect(out.via).toBe('tier_readonly');
  });

  it('still asks for reads that escape the root', async () => {
    const g = new Guard({ workspaceRoot: root });
    const out = await g.authorize(req('read_file', 'read', { path: '../secret.txt' }));
    expect(out.allowed).toBe('ask');
  });

  it('requires review for executing a script outside the root, even with an allow rule', async () => {
    const g = new Guard({ workspaceRoot: root });
    await g.addRule({
      scope: 'project',
      projectKey: null,
      sessionId: null,
      match: { toolName: 'run_command' },
      effect: 'allow',
      fingerprint: '',
    });
    const out = await g.authorize(
      req('run_command', 'execute', { command: `node ${outsideScript}` }),
    );
    expect(out.allowed).toBe('ask');
    if (out.allowed === 'ask') {
      expect(out.requiresReview).toBe(true);
      expect(out.request.requiresReview).toBe(true);
      expect(out.findings?.some((f) => f.kind === 'external_script')).toBe(true);
    }
  });

  it('cannot be bypassed by YOLO for critical findings', async () => {
    const g = new Guard({ workspaceRoot: root });
    await g.setYolo(true, { workspaceRoot: root, understoodRisks: ['data_loss'] });
    const out = await g.authorize(
      req('run_command', 'execute', { command: `bash ${outsideScript}` }),
    );
    expect(out.allowed).toBe('ask');
    if (out.allowed === 'ask') expect(out.requiresReview).toBe(true);
  });

  it('lets YOLO through for elevated findings inside the root', async () => {
    const g = new Guard({ workspaceRoot: root });
    await g.setYolo(true, { workspaceRoot: root, understoodRisks: ['data_loss'] });
    const out = await g.authorize(
      req('run_command', 'execute', { command: 'python -c "print(1)"' }),
    );
    expect(out.allowed).toBe(true);
  });

  it('YOLO 不再放行 git_branch delete（manifest=write，但命令语义是 destructive）', async () => {
    const g = new Guard({ workspaceRoot: root });
    await g.setYolo(true, { workspaceRoot: root, understoodRisks: ['data_loss'] });
    const out = await g.authorize(
      req('git_branch', 'write', { workspaceRoot: root, action: 'delete', name: 'main' }),
    );
    expect(out.allowed).toBe('ask');
    if (out.allowed === 'ask') expect(out.requiresReview).toBe(true);
  });

  it('写入工作区内 .ssh → 凭据目录，必须人工审核', async () => {
    const g = new Guard({ workspaceRoot: root });
    const out = await g.authorize(
      req('write_file', 'write', { path: join(root, '.ssh', 'config'), content: 'x' }),
    );
    expect(out.allowed).toBe('ask');
    if (out.allowed === 'ask') {
      expect(out.requiresReview).toBe(true);
      expect(out.findings?.some((f) => f.kind === 'secret_access')).toBe(true);
    }
  });

  it('run_command cwd 越界 → ask（cwd 也属于执行计划）', async () => {
    const g = new Guard({ workspaceRoot: root });
    const out = await g.authorize(req('run_command', 'execute', { command: 'ls', cwd: '..' }));
    expect(out.allowed).toBe('ask');
  });

  it('cat ~/.ssh/id_rsa 不再被当作工作区内相对路径', async () => {
    const g = new Guard({ workspaceRoot: root });
    const out = await g.authorize(req('run_command', 'execute', { command: 'cat ~/.ssh/id_rsa' }));
    expect(out.allowed).toBe('ask');
    if (out.allowed === 'ask') {
      expect(out.findings?.some((f) => f.kind === 'secret_access')).toBe(true);
    }
  });

  it('caches identical decisions and folds path spellings', async () => {
    const g = new Guard({ workspaceRoot: root });
    await g.authorize(req('read_file', 'read', { path: join(root, 'src', 'a.ts') }));
    const second = await g.authorize(req('read_file', 'read', { path: './src/a.ts' }));
    expect(second.allowed).toBe(true);
    const stats = g.cacheStats();
    expect(stats?.hits).toBe(1);
    expect(stats?.misses).toBe(1);
  });

  it('never caches ask decisions', async () => {
    const g = new Guard({ workspaceRoot: root });
    await g.authorize(req('run_command', 'execute', { command: 'node build.js' }));
    const out = await g.authorize(req('run_command', 'execute', { command: 'node build.js' }));
    expect(out.allowed).toBe('ask');
    expect(g.cacheStats()?.size).toBe(0);
  });

  it('invalidates cached decisions when a rule is removed', async () => {
    const g = new Guard({ workspaceRoot: root });
    const rule = await g.addRule({
      scope: 'project',
      projectKey: g.projectKeyFor(),
      sessionId: null,
      match: { toolName: 'write_file' },
      effect: 'allow',
      fingerprint: '',
    });
    const allowed = await g.authorize(req('write_file', 'write', { path: 'src/a.ts' }));
    expect(allowed.allowed).toBe(true);

    await g.removeRule(rule.id);
    const after = await g.authorize(req('write_file', 'write', { path: 'src/a.ts' }));
    expect(after.allowed).toBe('ask');
  });
});

describe('Guard 会话级工作区根（per-request workspaceRoot）', () => {
  let rootA: string;
  let rootB: string;
  beforeEach(() => {
    rootA = mkdtempSync(join(tmpdir(), 'shanhai-ws-a-'));
    rootB = mkdtempSync(join(tmpdir(), 'shanhai-ws-b-'));
  });
  afterEach(() => {
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
  });

  function req(tool: string, tier: PermissionTier, args: unknown, workspaceRoot?: string) {
    return {
      detail: { tool, toolName: tool, tier, args: args as Record<string, unknown> },
      ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
    };
  }

  it('同一绝对路径：在 B 会话内是只读允许，在 A 会话内要确认', async () => {
    const g = new Guard({ workspaceRoot: rootA });
    const absB = join(rootB, 'x.ts');
    const asB = await g.authorize(req('read_file', 'read', { path: absB }, rootB));
    expect(asB.allowed).toBe(true);
    const asA = await g.authorize(req('read_file', 'read', { path: absB }));
    expect(asA.allowed).toBe('ask');
  });

  it('YOLO 只作用于开启时所在的项目', async () => {
    const g = new Guard({ workspaceRoot: rootA });
    await g.setYolo(true, { workspaceRoot: rootA, understoodRisks: ['data_loss'] });
    const insideA = await g.authorize(req('write_file', 'write', { path: 'a.ts' }, rootA));
    expect(insideA.allowed).toBe(true);
    // 切到 B 会话：YOLO 不跨项目生效
    const insideB = await g.authorize(req('write_file', 'write', { path: 'b.ts' }, rootB));
    expect(insideB.allowed).toBe('ask');
  });

  it('缓存按工作区分区，不会跨项目命中', async () => {
    const g = new Guard({ workspaceRoot: rootA });
    await g.authorize(req('read_file', 'read', { path: 'same.ts' }, rootA));
    const inB = await g.authorize(req('read_file', 'read', { path: 'same.ts' }, rootB));
    // 两次都是 read 允许，但键不同 —— 第一次必然 miss（misses>=2）
    expect(inB.allowed).toBe(true);
    expect(g.cacheStats()?.misses).toBeGreaterThanOrEqual(2);
  });
});
