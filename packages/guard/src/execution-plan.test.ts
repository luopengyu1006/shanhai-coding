import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolEffect } from '@shanhai/contracts';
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

describe('步骤 1：manifest.effects 声明式副作用', () => {
  it('$workspace 前缀按工作区根求值', () => {
    const p = buildExecutionPlan({
      toolName: 'create_skill',
      tier: 'write',
      args: { scope: 'project' },
      binder,
      effects: [{ kind: 'write', scope: 'workspace', path: '$workspace/.dsh/skills' }],
    });
    expect(p.paths).toHaveLength(1);
    expect(normalizePath(p.paths[0]?.absolute ?? '')).toBe(abs('.dsh', 'skills'));
    expect(p.unknownSemantics).toBe(false);
  });

  it('$home 前缀按用户主目录求值，并被判为越界', () => {
    const p = buildExecutionPlan({
      toolName: 'create_skill',
      tier: 'write',
      args: { scope: 'user' },
      binder,
      effects: [{ kind: 'write', scope: 'home', path: '$home/.dsh/skills' }],
    });
    const findings = scanExecutionPlan({ plan: p, binder });
    expect(normalizePath(p.paths[0]?.absolute ?? '')).toBe(
      normalizePath(join(homedir(), '.dsh/skills')),
    );
    expect(findings.some((f) => f.kind === 'outside_workspace')).toBe(true);
  });

  it('effects.when 按 args 条件生效（scope 缺省 vs user）', () => {
    const effects: ToolEffect[] = [
      {
        kind: 'write',
        scope: 'workspace',
        path: '$workspace/.dsh/skills',
        when: [
          { key: 'scope', equals: null },
          { key: 'scope', equals: 'project' },
        ],
      },
      {
        kind: 'write',
        scope: 'home',
        path: '$home/.dsh/skills',
        when: [{ key: 'scope', equals: 'user' }],
      },
    ];

    const dflt = buildExecutionPlan({
      toolName: 'create_skill',
      tier: 'write',
      args: { name: 'a' },
      binder,
      effects,
    });
    expect(normalizePath(dflt.paths[0]?.absolute ?? '')).toBe(abs('.dsh', 'skills'));

    const user = buildExecutionPlan({
      toolName: 'create_skill',
      tier: 'write',
      args: { scope: 'user' },
      binder,
      effects,
    });
    expect(normalizePath(user.paths[0]?.absolute ?? '')).toBe(
      normalizePath(join(homedir(), '.dsh/skills')),
    );
  });

  it('in_process 副作用不产生路径，且语义视为已知', () => {
    const p = buildExecutionPlan({
      toolName: 'memory_write',
      tier: 'write',
      args: { text: 'x' },
      binder,
      effects: [{ kind: 'in_process', scope: 'workspace' }],
    });
    expect(p.paths).toHaveLength(0);
    expect(p.unknownSemantics).toBe(false);
    expect(p.effectiveTier).toBe('write');
  });
});

describe('步骤 2：语义未知不再惩罚性升格', () => {
  it('write 工具解析不出路径 → 保持 write（改前会被抬到 execute）', () => {
    const p = plan('some_unknown_tool', 'write', { foo: 'bar' });
    expect(p.unknownSemantics).toBe(true);
    expect(p.effectiveTier).toBe('write');
  });

  it('execute 工具解析不出路径 → 保持 execute', () => {
    const p = plan('some_unknown_tool', 'execute', { foo: 'bar' });
    expect(p.effectiveTier).toBe('execute');
  });

  it('destructive 工具不受影响', () => {
    expect(plan('checkpoint_restore', 'destructive', {}).effectiveTier).toBe('destructive');
  });
});

describe('步骤 3：只读判定覆盖「可执行名 + 参数形态」', () => {
  const readonly = (command: string) => {
    const p = plan('run_command', 'execute', { command });
    return p.commands.every((c) => c.readonly) && p.effectiveTier === 'read';
  };

  it.each([
    'pnpm test',
    'pnpm lint',
    'pnpm build',
    'pnpm vitest run',
    'pnpm vitest run src/a.test.ts',
    'pnpm --filter @shanhai/guard test',
    'pnpm -F @shanhai/guard run lint',
    'pnpm --filter @shanhai/guard exec vitest run',
    'npm run typecheck',
    'pnpm build && pnpm test',
    'Get-ChildItem .',
    'Select-String -Path a.txt -Pattern x',
    'where.exe node',
    'dir /b',
    'dir /s /b src\\main\\java\\cn\\com\\chinatelecom\\*.java',
    'findstr /S /N /C:"cache" packages\\core\\*.ts',
    'Get-ChildItem -Recurse -File | Select-Object Name,Length | Format-Table -AutoSize',
  ])('%s → 只读放行', (cmd) => {
    expect(readonly(cmd)).toBe(true);
  });

  it.each([
    'pnpm install',
    'pnpm add left-pad',
    'pnpm publish',
    'pnpm exec prettier --write .',
    'sed -i s/a/b/ file.txt',
    'find . -name "*.ts" -delete',
  ])('%s → 不放行', (cmd) => {
    expect(readonly(cmd)).toBe(false);
  });
});

describe('步骤 4：删除意图标记（供提醒分级用）', () => {
  it('Remove-Item 把裸文件名识别为 delete 路径', () => {
    const p = plan('run_command', 'execute', { command: 'Remove-Item a.txt' });
    expect(p.paths.some((x) => x.intent === 'delete')).toBe(true);
  });

  it('Set-Content 标记为 write 而非 delete', () => {
    const p = plan('run_command', 'execute', { command: 'Set-Content -Path a.txt -Value x' });
    expect(p.paths.some((x) => x.intent === 'write')).toBe(true);
    expect(p.paths.some((x) => x.intent === 'delete')).toBe(false);
  });

  it('rm 的路径标记为 delete', () => {
    const p = plan('run_command', 'execute', { command: 'rm out.txt' });
    expect(p.paths.some((x) => x.intent === 'delete')).toBe(true);
  });
});

describe('Windows 命令行：开关 / 重定向 / 正则参数不再误判为路径', () => {
  it('dir /b 的 /b 是开关，不是 D:\\b', () => {
    const p = plan('run_command', 'execute', { command: 'dir /b' });
    expect(p.paths.map((x) => x.raw)).not.toContain('/b');
    expect(scanExecutionPlan({ plan: p, binder })).toHaveLength(0);
  });

  it('findstr /C:"..." 的模式参数不产生越界 finding', () => {
    const p = plan('run_command', 'execute', {
      command: 'findstr /S /N /I /C:"Interceptor" jeecg-boot-base\\*.java',
    });
    expect(scanExecutionPlan({ plan: p, binder })).toHaveLength(0);
  });

  it('2>nul 不产生写路径（大小写不敏感）', () => {
    const p = plan('run_command', 'execute', {
      command: 'dir /s /b SKILL.md 2>nul | more +0',
    });
    expect(p.paths.some((x) => x.raw.toLowerCase() === 'nul')).toBe(false);
  });

  it('以反斜杠开头的正则参数（\\.ts$）不当成路径', () => {
    const p = plan('run_command', 'execute', {
      command: 'node script.cjs . "\\\\.ts$"',
    });
    const findings = scanExecutionPlan({ plan: p, binder });
    expect(findings.every((f) => f.kind !== 'outside_workspace')).toBe(true);
  });
});

describe('terminal_send 命令审查（ADR-0094：data 逐行解析，堵 create 后 send 零审查缺口）', () => {
  it('rm -rf 经 terminal_send 升格 destructive（与 run_command 同规）', () => {
    // 缺口复现：旧实现 terminal_send 无分支 + planShell 只读 args.command →
    //   data 完全不进解析，同一命令在 run_command 是 destructive、在 send 是 execute。
    const p = plan('terminal_send', 'execute', { terminalId: 't_x', data: 'rm -rf build\n' });
    expect(p.commands.length).toBeGreaterThan(0);
    expect(p.commands[0]?.riskFlags).toContain('destructive_rm');
    expect(p.effectiveTier).toBe('destructive');
  });

  it('多行 data 逐行解析（换行符不吞掉后续命令）', () => {
    const p = plan('terminal_send', 'execute', {
      terminalId: 't_x',
      data: 'ls\ngit status\nrm -rf out',
    });
    expect(p.commands.length).toBe(3);
    expect(p.commands[0]?.readonly).toBe(true);
    expect(p.commands[2]?.riskFlags).toContain('destructive_rm');
  });

  it('只读命令不惩罚性升格（ssh 会话内 ls 免确认）', () => {
    const p = plan('terminal_send', 'execute', { terminalId: 't_x', data: 'ls -la\n' });
    expect(p.commands[0]?.readonly).toBe(true);
    expect(p.effectiveTier).toBe('read');
  });

  it('空 data / 非命令回答不产生 unknownSemantics 噪音（REPL 回答行不炸）', () => {
    const empty = plan('terminal_send', 'execute', { terminalId: 't_x', data: '' });
    expect(empty.commands).toHaveLength(0);
    const answer = plan('terminal_send', 'execute', { terminalId: 't_x', data: 'y\n' });
    // 'y' 解析为可执行名未知 → commands 有条目但风险按内容判（不额外惩罚）
    expect(answer.commands.length).toBeLessThanOrEqual(1);
  });

  it('terminal_create 的 command 仍走兜底命令解析（args.command）', () => {
    const p = plan('terminal_create', 'execute', { command: 'ssh user@host' });
    expect(p.commands[0]?.executable).toBe('ssh');
  });
});
