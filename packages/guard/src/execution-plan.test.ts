import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildExecutionPlan } from './execution-plan.ts';
import { normalizePath } from './paths.ts';
import { scanExecutionPlan } from './sensitive-operation.ts';
import { WorkspaceBinder } from './workspace.ts';

const root = join(tmpdir(), 'shanhai-plan-root');
const binder = new WorkspaceBinder({ root, requireExisting: false });

function abs(...parts: string[]): string {
  return normalizePath(join(binder.root, ...parts));
}

function plan(
  toolName: string,
  tier: 'read' | 'write' | 'execute' | 'destructive' | 'network',
  args: Record<string, unknown>,
) {
  return buildExecutionPlan({ toolName, tier, args, binder });
}

describe('buildExecutionPlan — 真实读写路径', () => {
  it('read_file 相对路径 → 工作区内读', () => {
    const p = plan('read_file', 'read', { path: 'src/a.ts' });
    expect(p.paths.map((x) => normalizePath(x.absolute))).toContain(abs('src', 'a.ts'));
    expect(p.paths.every((x) => x.intent === 'read')).toBe(true);
    expect(p.effectiveTier).toBe('read');
  });

  it('apply_patch 从补丁正文提取 Add/Update/Delete/Move 目标', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: src/a.ts',
      '*** Move to: src/b.ts',
      '*** Add File: src/c.ts',
      '*** Delete File: src/old.ts',
      '*** End Patch',
    ].join('\n');
    const p = plan('apply_patch', 'write', { patch });
    expect(p.paths).toContainEqual(
      expect.objectContaining({ raw: 'src/a.ts', intent: 'write', source: 'patch' }),
    );
    expect(p.paths).toContainEqual(
      expect.objectContaining({ raw: 'src/b.ts', intent: 'write', source: 'patch:move' }),
    );
    expect(p.paths).toContainEqual(expect.objectContaining({ raw: 'src/c.ts', intent: 'write' }));
    expect(p.paths).toContainEqual(
      expect.objectContaining({ raw: 'src/old.ts', intent: 'delete' }),
    );
    expect(p.effectiveTier).toBe('write');
  });

  it('apply_patch 的 workspaceRoot 参数越界 → 补齐读路径供判定', () => {
    const p = plan('apply_patch', 'write', {
      workspaceRoot: join(tmpdir(), 'outside-project'),
      patch: '*** Begin Patch\n*** Add File: x.ts\n*** End Patch',
    });
    expect(p.paths).toContainEqual(
      expect.objectContaining({ raw: join(tmpdir(), 'outside-project'), source: 'workspaceRoot' }),
    );
  });
});

describe('buildExecutionPlan — 命令语义', () => {
  it('git status 判为只读，run_command 可免确认', () => {
    const p = plan('run_command', 'execute', { command: 'git status' });
    expect(p.commands[0]?.readonly).toBe(true);
    expect(p.effectiveTier).toBe('read');
  });

  it('git branch -D 判为破坏性（不再依赖 manifest 的 write）', () => {
    const p = plan('run_command', 'execute', { command: 'git branch -D main' });
    expect(p.commands[0]?.readonly).toBe(false);
    expect(p.commands[0]?.riskFlags).toContain('destructive_rm');
    expect(p.effectiveTier).toBe('destructive');
  });

  it('git_branch delete 动作 → 合成命令判为破坏性', () => {
    const p = plan('git_branch', 'write', {
      workspaceRoot: root,
      action: 'delete',
      name: 'main',
    });
    expect(p.effectiveTier).toBe('destructive');
  });

  it('git_stash drop 判为破坏性', () => {
    const p = plan('git_stash', 'write', { workspaceRoot: root, action: 'drop' });
    expect(p.effectiveTier).toBe('destructive');
  });

  it('重定向目标是写路径', () => {
    const p = plan('run_command', 'execute', { command: 'echo hi > out.txt' });
    expect(p.paths).toContainEqual(
      expect.objectContaining({ raw: 'out.txt', intent: 'write', source: 'command:redirect' }),
    );
    expect(p.effectiveTier).toBe('write');
  });

  it('cd 改变后续段的路径解析基准', () => {
    const p = plan('run_command', 'execute', { command: 'cd ../other && cat data.txt' });
    const expected = normalizePath(join(binder.root, '../other/data.txt'));
    expect(p.paths.map((x) => normalizePath(x.absolute))).toContain(expected);
  });

  it('~ 展开为 home，不再被当成工作区内相对路径', () => {
    const p = plan('run_command', 'execute', { command: 'cat ~/.ssh/id_rsa' });
    expect(p.paths).toContainEqual(
      expect.objectContaining({ absolute: join(homedir(), '.ssh', 'id_rsa') }),
    );
  });

  it('未知 execute 工具 → unknownSemantics', () => {
    const p = plan('mcp__some_server__do', 'execute', { foo: 'bar' });
    expect(p.unknownSemantics).toBe(true);
    expect(p.effectiveTier).toBe('execute');
  });

  it('project_verify → execute（AGENTS.md 里的命令不可静态审查）', () => {
    const p = plan('project_verify', 'execute', { workspaceRoot: root });
    expect(p.effectiveTier).toBe('execute');
    expect(p.paths.some((x) => x.raw === 'AGENTS.md')).toBe(true);
  });
});

describe('scanExecutionPlan — PathGuard / 命令语义合并', () => {
  it('命令引用工作区外脚本 → external_script critical', () => {
    const outside = join(tmpdir(), 'shanhai-external', 'build.js');
    const p = plan('run_command', 'execute', { command: `node ${outside}` });
    const findings = scanExecutionPlan({ plan: p, binder });
    expect(findings.some((f) => f.kind === 'external_script' && f.severity === 'critical')).toBe(
      true,
    );
  });

  it('~/.ssh 读取 → secret_access，即便路径词法上在 home', () => {
    const p = plan('read_file', 'read', { path: '~/.ssh/id_rsa' });
    const findings = scanExecutionPlan({ plan: p, binder });
    expect(findings.some((f) => f.kind === 'secret_access')).toBe(true);
  });

  it('工作区内 .ssh 写入 → secret_access', () => {
    const p = plan('write_file', 'write', { path: join(root, '.ssh', 'config') });
    const findings = scanExecutionPlan({ plan: p, binder });
    expect(findings.some((f) => f.kind === 'secret_access' && f.severity === 'critical')).toBe(
      true,
    );
  });

  it('cd 到工作区外后再读 → outside_workspace', () => {
    const p = plan('run_command', 'execute', { command: 'cd .. && cat secret.txt' });
    const findings = scanExecutionPlan({ plan: p, binder });
    expect(findings.some((f) => f.kind === 'outside_workspace')).toBe(true);
  });

  it('破坏性命令 → destructive_command critical', () => {
    const p = plan('run_command', 'execute', { command: 'rm -rf build' });
    const findings = scanExecutionPlan({ plan: p, binder });
    expect(
      findings.some((f) => f.kind === 'destructive_command' && f.severity === 'critical'),
    ).toBe(true);
  });
});
