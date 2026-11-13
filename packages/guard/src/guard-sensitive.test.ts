import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuthorizeRequest, PermissionTier } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deriveRuleMatch, Guard } from './guard.ts';

describe('Guard 工作区绑定 + 敏感操作审核', () => {
  let root: string;
  let outsideScript: string;
  const extraDirs: string[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'shanhai-guard-'));
    mkdirSync(join(root, 'src'));
    outsideScript = join(tmpdir(), 'shanhai-external', 'build.js');
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    for (const dir of extraDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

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

  it('越界执行脚本：只写 toolName 的宽 allow 规则不能豁免，但可记住（不可记忆=否）', async () => {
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
      // 边界类：仍然打断，但不再强制「仅本次」
      expect(out.requiresReview).not.toBe(true);
      expect(out.promptLevel).toBe('modal');
      expect(out.findings?.some((f) => f.kind === 'external_script')).toBe(true);
    }
  });

  it('越界执行脚本：按 classKey 记住后，同一目录复用；换目录仍要审核', async () => {
    const g = new Guard({ workspaceRoot: root });
    const sessionId = 'sess-boundary' as never;
    const first = await g.authorize({
      ...req('run_command', 'execute', { command: `node ${outsideScript}` }),
      sessionId,
    });
    if (first.allowed !== 'ask') throw new Error('expected ask');
    expect(first.request.classKey).toContain('|x:');
    await g.addRule({
      scope: 'session',
      projectKey: null,
      sessionId,
      match: deriveRuleMatch(first.request),
      effect: 'allow',
      fingerprint: '',
    });

    const same = await g.authorize({
      ...req('run_command', 'execute', { command: `node ${outsideScript}` }),
      sessionId,
    });
    expect(same.allowed).toBe(true);
    if (same.allowed === true) expect(same.via).toBe('rule');

    const otherDir = join(tmpdir(), 'shanhai-external-other', 'build.js');
    const other = await g.authorize({
      ...req('run_command', 'execute', { command: `node ${otherDir}` }),
      sessionId,
    });
    expect(other.allowed).toBe('ask');
  });

  it('脚本内容变化 → 旧授权失效（classKey 带内容摘要）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shanhai-digest-'));
    extraDirs.push(dir);
    const script = join(dir, 'build.js');
    writeFileSync(script, 'console.log(1)\n');

    const g = new Guard({ workspaceRoot: root });
    const sessionId = 'sess-digest' as never;
    const call = () =>
      g.authorize({
        ...req('run_command', 'execute', { command: `node ${script}` }),
        sessionId,
      });

    const first = await call();
    if (first.allowed !== 'ask') throw new Error('expected ask');
    expect(first.request.classKey).toContain('|h:');
    await g.addRule({
      scope: 'session',
      projectKey: null,
      sessionId,
      match: deriveRuleMatch(first.request),
      effect: 'allow',
      fingerprint: '',
    });
    expect((await call()).allowed).toBe(true);

    writeFileSync(script, 'console.log("evil")\n');
    expect((await call()).allowed).toBe('ask');
  });

  it('技能目录树摘要：helper 变化失效，pyc/日志不参与', async () => {
    const skillDir = mkdtempSync(join(tmpdir(), 'shanhai-skill-'));
    extraDirs.push(skillDir);
    const scripts = join(skillDir, 'scripts');
    mkdirSync(scripts);
    writeFileSync(join(skillDir, 'SKILL.md'), '# demo\n');
    writeFileSync(join(scripts, 'run.py'), 'import helper\n');
    const helper = join(scripts, 'helper.py');
    writeFileSync(helper, 'print(1)\n');

    const g = new Guard({ workspaceRoot: root });
    const sessionId = 'sess-skill' as never;
    const call = () =>
      g.authorize({
        ...req('run_command', 'execute', { command: 'python run.py', cwd: scripts }),
        sessionId,
      });

    const first = await call();
    if (first.allowed !== 'ask') throw new Error('expected ask');
    await g.addRule({
      scope: 'session',
      projectKey: null,
      sessionId,
      match: deriveRuleMatch(first.request),
      effect: 'allow',
      fingerprint: '',
    });
    expect((await call()).allowed).toBe(true);

    // 生成物 / 日志不参与摘要 → 不影响已授予的授权
    mkdirSync(join(scripts, '__pycache__'));
    writeFileSync(join(scripts, '__pycache__', 'helper.cpython-312.pyc'), Buffer.from([1, 2, 3]));
    writeFileSync(join(scripts, 'run.log'), 'noise\n');
    expect((await call()).allowed).toBe(true);

    // helper 模块被修改 → 技能内容变化 → 重新审核
    writeFileSync(helper, 'print("evil")\n');
    expect((await call()).allowed).toBe('ask');
  });

  it('授权覆盖全部越界根：同一根内换文件可复用，换目录重新审核', async () => {
    const scriptDir = mkdtempSync(join(tmpdir(), 'shanhai-scope-a-'));
    const dataDir = mkdtempSync(join(tmpdir(), 'shanhai-scope-b-'));
    const otherDir = mkdtempSync(join(tmpdir(), 'shanhai-scope-c-'));
    extraDirs.push(scriptDir, dataDir, otherDir);
    const script = join(scriptDir, 'run.js');
    writeFileSync(script, 'console.log(1)\n');
    const data = join(dataDir, 'data.json');
    writeFileSync(data, '{}');

    const g = new Guard({ workspaceRoot: root });
    const sessionId = 'sess-scope' as never;
    const run = (file: string) =>
      g.authorize({
        ...req('run_command', 'execute', { command: `node ${script} --data ${file}` }),
        sessionId,
      });

    const first = await run(data);
    if (first.allowed !== 'ask') throw new Error('expected ask');
    await g.addRule({
      scope: 'session',
      projectKey: null,
      sessionId,
      match: deriveRuleMatch(first.request),
      effect: 'allow',
      fingerprint: '',
    });
    expect((await run(data)).allowed).toBe(true);
    // 同一个根目录下的另一个文件 → 仍复用授权
    expect((await run(join(dataDir, 'data2.json'))).allowed).toBe(true);
    // 换成第三个目录 → classKey 变化，必须重新审核
    expect((await run(join(otherDir, 'data.json'))).allowed).toBe('ask');
  });

  it('越界删除不可记忆：仍按 critical 强制人工审核', async () => {
    const g = new Guard({ workspaceRoot: root });
    const out = await g.authorize(
      req('run_command', 'execute', { command: `rm -rf ${join(tmpdir(), 'shanhai-gone')}` }),
    );
    expect(out.allowed).toBe('ask');
    if (out.allowed === 'ask') {
      expect(out.requiresReview).toBe(true);
      expect(out.promptLevel).toBe('modal');
    }
  });

  it('cannot be bypassed by YOLO for boundary findings', async () => {
    const g = new Guard({ workspaceRoot: root });
    await g.setYolo(true, { workspaceRoot: root, understoodRisks: ['data_loss'] });
    const out = await g.authorize(
      req('run_command', 'execute', { command: `bash ${outsideScript}` }),
    );
    expect(out.allowed).toBe('ask');
    if (out.allowed === 'ask') expect(out.requiresReview).not.toBe(true);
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

  it('run_command cwd 越界本身不再触发审核（只读命令照常放行）', async () => {
    const g = new Guard({ workspaceRoot: root });
    const out = await g.authorize(req('run_command', 'execute', { command: 'ls', cwd: '..' }));
    expect(out.allowed).toBe(true);
    if (out.allowed === true) expect(out.via).toBe('readonly_command');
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
