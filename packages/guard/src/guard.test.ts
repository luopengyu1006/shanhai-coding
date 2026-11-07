import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AuthorizeRequest, PermissionDetail, PermissionTier } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { Guard, makeFingerprint, normalizePath } from './guard.ts';

function detail(tool: string, tier: PermissionTier, args: unknown): PermissionDetail {
  return {
    tool,
    toolName: tool,
    tier,
    args: args as Record<string, unknown>,
    argsDigest: '',
    riskFactors: [],
    explanation: '',
  };
}

function req(tool: string, tier: PermissionTier, args: unknown): AuthorizeRequest {
  return { detail: detail(tool, tier, args) };
}

describe('Guard.authorize decision table', () => {
  const ws = '/home/u/workspace';
  it.each<[string, PermissionTier, unknown, 'allow' | 'ask' | 'deny', boolean]>([
    ['read_file', 'read', { path: `${ws}/src/index.ts` }, 'allow', false],
    ['read_file', 'read', { path: '/etc/passwd' }, 'ask', true],
    ['write_file', 'write', { path: `${ws}/src/x.ts` }, 'ask', false],
    ['write_file', 'write', { path: '/etc/passwd' }, 'ask', true],
    ['run_command', 'execute', { command: 'ls' }, 'allow', false],
    ['http_request', 'network', { url: 'https://example.com' }, 'ask', false],
    ['checkpoint_restore', 'destructive', { path: `${ws}/src/x.ts` }, 'ask', false],
  ])('tier=%s path inside/outside → outcome', async (_label, tier, args, expected, _outside) => {
    const g = new Guard({ workspaceRoot: ws });
    const out = await g.authorize(req('tool', tier, args));
    if (expected === 'allow') {
      expect(out.allowed).toBe(true);
    } else if (expected === 'ask') {
      expect(out.allowed).toBe('ask');
    } else {
      expect(out.allowed).toBe(false);
    }
  });

  it('allows safe read-only commands without prompting', async () => {
    const g = new Guard({ workspaceRoot: ws });
    const out = await g.authorize(req('run_command', 'execute', { command: 'grep -rn foo .' }));
    expect(out.allowed).toBe(true);
    if (out.allowed === true) expect(out.via).toBe('readonly_command');
  });

  it('still asks for commands with write redirection', async () => {
    const g = new Guard({ workspaceRoot: ws });
    const out = await g.authorize(req('run_command', 'execute', { command: 'echo hi > out.txt' }));
    expect(out.allowed).toBe('ask');
  });

  it('allow rule bypasses decision table', async () => {
    const g = new Guard({ workspaceRoot: ws });
    const rule = await g.addRule({
      scope: 'project',
      projectKey: g.projectKeyFor(),
      sessionId: null,
      match: { toolName: 'write_file', pathGlobs: [`${ws}/src/**`] },
      effect: 'allow',
      fingerprint: 'fp1',
      note: 'project allow',
    });
    const out = await g.authorize(req('write_file', 'write', { path: `${ws}/src/x.ts` }));
    expect(out.allowed).toBe(true);
    if (out.allowed === true) expect(out.via).toBe('rule');
    expect(rule.hitCount).toBe(0);
  });

  it('deny rule wins over default allow', async () => {
    const g = new Guard({ workspaceRoot: ws });
    await g.addRule({
      scope: 'project',
      projectKey: g.projectKeyFor(),
      sessionId: null,
      match: { toolName: 'read_file', pathGlobs: [`${ws}/secrets/**`] },
      effect: 'deny',
      fingerprint: 'fp2',
    });
    const out = await g.authorize(req('read_file', 'read', { path: `${ws}/secrets/x` }));
    expect(out.allowed).toBe(false);
  });

  it('YOLO does not exempt destructive tier', async () => {
    const g = new Guard({ workspaceRoot: ws });
    await g.setYolo(true, {
      understoodRisks: ['data_loss'],
      workspaceRoot: ws,
    });
    const out = await g.authorize(
      req('checkpoint_restore', 'destructive', { path: `${ws}/src/x.ts` }),
    );
    expect(out.allowed).toBe('ask');
  });

  it('YOLO within workspace allows write but still asks outside workspace', async () => {
    const g = new Guard({ workspaceRoot: ws });
    await g.setYolo(true, {
      understoodRisks: ['data_loss'],
      workspaceRoot: ws,
    });
    const inside = await g.authorize(req('write_file', 'write', { path: `${ws}/src/x.ts` }));
    expect(inside.allowed).toBe(true);
    const outside = await g.authorize(req('write_file', 'write', { path: '/etc/passwd' }));
    expect(outside.allowed).toBe('ask');
  });

  it('isYoloEnabled returns false after expiry', async () => {
    const g = new Guard({ workspaceRoot: ws });
    await g.setYolo(true, {
      understoodRisks: [],
      workspaceRoot: ws,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    expect(g.isYoloEnabled()).toBe(false);
  });

  it('fingerprint is stable for same args', () => {
    const a = makeFingerprint({
      detail: detail('write_file', 'write', { path: '/home/u/workspace/src/x.ts' }),
    });
    const b = makeFingerprint({
      detail: detail('write_file', 'write', { path: '/home/u/workspace/src/x.ts' }),
    });
    expect(a).toBe(b);
  });

  it('fingerprint removes username from path', () => {
    const a = makeFingerprint({
      detail: detail('write_file', 'write', { path: '/home/alice/workspace/src/x.ts' }),
    });
    const b = makeFingerprint({
      detail: detail('write_file', 'write', { path: '/home/bob/workspace/src/x.ts' }),
    });
    expect(a).toBe(b);
  });
});

describe('步骤 1/2：effects 声明与语义回落消除误报', () => {
  const ws = '/home/u/workspace';

  function withEffects(
    tool: string,
    tier: PermissionTier,
    args: unknown,
    effects: NonNullable<PermissionDetail['effects']>,
  ) {
    return { detail: { ...detail(tool, tier, args), effects } };
  }

  it('声明 effects 且副作用在工作区内 → 直接放行（declared_effects_safe）', async () => {
    const g = new Guard({ workspaceRoot: ws });
    const out = await g.authorize(
      withEffects('create_skill', 'write', { name: 'a' }, [
        { kind: 'write', scope: 'workspace', path: '$workspace/.dsh/skills' },
      ]),
    );
    expect(out.allowed).toBe(true);
    if (out.allowed === true) expect(out.via).toBe('declared_effects_safe');
  });

  it('声明 effects 但写到 $home → 越界打断（可记住，仍 modal）', async () => {
    const g = new Guard({ workspaceRoot: ws });
    const out = await g.authorize(
      withEffects('create_skill', 'write', { scope: 'user' }, [
        {
          kind: 'write',
          scope: 'home',
          path: '$home/.dsh/skills',
          when: [{ key: 'scope', equals: 'user' }],
        },
      ]),
    );
    expect(out.allowed).toBe('ask');
    if (out.allowed === 'ask') {
      expect(out.requiresReview).not.toBe(true);
      expect(out.promptLevel).toBe('modal');
    }
  });

  it('in_process 工具（memory_write）不再因解析不出路径而弹窗', async () => {
    const g = new Guard({ workspaceRoot: ws });
    const out = await g.authorize(
      withEffects('memory_write', 'write', { text: 'x' }, [
        { kind: 'in_process', scope: 'workspace' },
      ]),
    );
    expect(out.allowed).toBe(true);
  });

  it('带 shell 命令的工具不吃 declared_effects_safe（run_command 仍走弱提醒）', async () => {
    const g = new Guard({ workspaceRoot: ws });
    const out = await g.authorize(
      withEffects('run_command', 'execute', { command: 'pnpm add left-pad' }, [
        { kind: 'read', scope: 'workspace', path: '$workspace' },
      ]),
    );
    expect(out.allowed).toBe('ask');
    if (out.allowed === 'ask') expect(out.promptLevel).toBe('notice');
  });
});

describe('trustedWriteRoots：声明式写入豁免', () => {
  const ws = '/home/u/workspace';
  const homeSkillRoot = join(homedir(), '.dsh', 'skills');
  const userSkillEffect = {
    kind: 'write' as const,
    scope: 'home' as const,
    path: '$home/.dsh/skills',
    when: [{ key: 'scope', equals: 'user' }],
  };

  function userSkillDetail(scope = 'user'): PermissionDetail {
    return {
      ...detail('create_skill', 'write', { scope }),
      effects: [userSkillEffect],
    };
  }

  it('声明式写入落在受信任根 → 直接放行（declared_effects_safe）', async () => {
    const g = new Guard({ workspaceRoot: ws, trustedWriteRoots: [homeSkillRoot] });
    const out = await g.authorize({ detail: userSkillDetail() });
    expect(out.allowed).toBe(true);
    if (out.allowed === true) expect(out.via).toBe('declared_effects_safe');
  });

  it('未配置受信任根 → 仍按越界打断（可记住）', async () => {
    const g = new Guard({ workspaceRoot: ws });
    const out = await g.authorize({ detail: userSkillDetail() });
    expect(out.allowed).toBe('ask');
    if (out.allowed === 'ask') expect(out.requiresReview).not.toBe(true);
  });

  it('受信任根不放开未声明 effects 的工具（write_file 仍打断）', async () => {
    const g = new Guard({ workspaceRoot: ws, trustedWriteRoots: [homeSkillRoot] });
    const out = await g.authorize(
      req('write_file', 'write', { path: join(homeSkillRoot, 'evil.md') }),
    );
    expect(out.allowed).toBe('ask');
    if (out.allowed === 'ask') {
      expect(out.requiresReview).not.toBe(true);
      expect(out.promptLevel).toBe('modal');
    }
  });

  it('受信任根不放开删除意图', async () => {
    const g = new Guard({ workspaceRoot: ws, trustedWriteRoots: [homeSkillRoot] });
    const out = await g.authorize({
      detail: {
        ...detail('create_skill', 'write', { scope: 'user' }),
        effects: [{ ...userSkillEffect, kind: 'delete' as const }],
      },
    });
    expect(out.allowed).toBe('ask');
    if (out.allowed === 'ask') expect(out.requiresReview).toBe(true);
  });

  it('声明路径不在受信任根内 → 仍越界打断', async () => {
    const g = new Guard({
      workspaceRoot: ws,
      trustedWriteRoots: [join(homedir(), '.other', 'skills')],
    });
    const out = await g.authorize({ detail: userSkillDetail() });
    expect(out.allowed).toBe('ask');
    if (out.allowed === 'ask') expect(out.requiresReview).not.toBe(true);
  });

  it('YOLO 开启时声明式写入仍直接放行（不回退成弹窗）', async () => {
    const g = new Guard({ workspaceRoot: ws, trustedWriteRoots: [homeSkillRoot] });
    await g.setYolo(true, { understoodRisks: ['data_loss'], workspaceRoot: ws });
    const out = await g.authorize({ detail: userSkillDetail() });
    expect(out.allowed).toBe(true);
  });
});

describe('步骤 4：提醒分级', () => {
  const ws = '/home/u/workspace';

  it('工作区内常规 execute → 弱提醒 notice', async () => {
    const g = new Guard({ workspaceRoot: ws });
    const out = await g.authorize(req('run_command', 'execute', { command: 'pnpm add left-pad' }));
    expect(out.allowed).toBe('ask');
    if (out.allowed === 'ask') expect(out.promptLevel).toBe('notice');
  });

  it('工作区内删除 → 强提醒 modal（不可逆）', async () => {
    const g = new Guard({ workspaceRoot: ws });
    const out = await g.authorize(
      req('run_command', 'execute', { command: 'Remove-Item out.txt' }),
    );
    expect(out.allowed).toBe('ask');
    if (out.allowed === 'ask') expect(out.promptLevel).toBe('modal');
  });

  it('越界写入 → 强提醒 modal', async () => {
    const g = new Guard({ workspaceRoot: ws });
    const out = await g.authorize(req('write_file', 'write', { path: '/etc/passwd' }));
    expect(out.allowed).toBe('ask');
    if (out.allowed === 'ask') expect(out.promptLevel).toBe('modal');
  });

  it('critical 敏感项 → 强提醒 modal 且不可记住', async () => {
    const g = new Guard({ workspaceRoot: ws });
    const out = await g.authorize(req('run_command', 'execute', { command: 'sudo rm -rf /' }));
    expect(out.allowed).toBe('ask');
    if (out.allowed === 'ask') {
      expect(out.promptLevel).toBe('modal');
      expect(out.requiresReview).toBe(true);
    }
  });

  it('Windows 只读检索命令（dir / findstr）→ 直接放行，不弹窗', async () => {
    const g = new Guard({ workspaceRoot: ws });
    const a = await g.authorize(req('run_command', 'execute', { command: 'dir /b' }));
    expect(a.allowed).toBe(true);
    const b = await g.authorize(
      req('run_command', 'execute', { command: 'findstr /S /N /C:"x" src\\*.ts' }),
    );
    expect(b.allowed).toBe(true);
  });

  it('Format-Table 不再被判破坏性 → 工作区内只读放行', async () => {
    const g = new Guard({ workspaceRoot: ws });
    const out = await g.authorize(
      req('run_command', 'execute', {
        command: 'Get-ChildItem -Recurse -File | Select-Object Name | Format-Table -AutoSize',
      }),
    );
    expect(out.allowed).toBe(true);
  });

  it('工作区内只读 PowerShell 内联（elevated）→ notice，不弹 modal', async () => {
    const g = new Guard({ workspaceRoot: ws });
    const out = await g.authorize(
      req('run_command', 'execute', {
        command:
          'powershell -NoProfile -Command "Get-ChildItem -Recurse -Include *.java | Select-String -Pattern x"',
      }),
    );
    expect(out.allowed).toBe('ask');
    if (out.allowed === 'ask') expect(out.promptLevel).toBe('notice');
  });
});

describe('normalizePath', () => {
  it('POSIX: keeps slashes', () => {
    expect(normalizePath('/a/b/c')).toBe('/a/b/c');
  });
  it('removes trailing slash', () => {
    expect(normalizePath('/a/b/')).toBe('/a/b');
  });
  it('collapses duplicate slashes', () => {
    expect(normalizePath('/a//b///c')).toBe('/a/b/c');
  });
});
