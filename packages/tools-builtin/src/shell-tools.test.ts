// §human-input ask_user 修复后单测：
//   1) 拿到 answers → ok({ answers })
//   2) 拿到 timeout 标记 → ok({ answers: {} }) + meta.nextAction 提示收尾
//   3) 拿到 cancelled → ok({ answers: {} }) + meta.nextAction 提示取消
//   4) 旧 allow 兜底（无 answers 字段）→ err（§0.4 fail-loud；不再静默返空）

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { err, ok } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import type { AskUserInput } from './manifest.ts';
import { askUserTool, resolveShell, runCommandTool } from './shell-tools.ts';

function ctxWith(permissionReturn: unknown) {
  return {
    requestPermission: async () => permissionReturn,
  } as unknown as Parameters<typeof askUserTool.execute>[1];
}

function validInput(): AskUserInput {
  return {
    questions: [
      {
        question: 'Which logger?',
        header: 'Logger',
        options: [
          { label: 'pino', description: 'fast' },
          { label: 'winston', description: 'flexible' },
        ],
        multiSelect: false,
      },
    ],
  };
}

describe('askUserTool (post §human-input fix)', () => {
  it('returns ok({ answers }) when bridge returns answers', async () => {
    const r = await askUserTool.execute(validInput(), ctxWith({ answers: { q1: 'pino' } }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.answers).toEqual({ q1: 'pino' });
  });

  it('透传「其他（自行输入）」的 custom 字段', async () => {
    const r = await askUserTool.execute(
      validInput(),
      ctxWith({ answers: { '0': '' }, custom: { '0': '用 winston，但别引入新依赖' } }),
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.custom).toEqual({ '0': '用 winston，但别引入新依赖' });
  });

  it('模型自带的「其他」选项会被过滤（UI 固定追加）', () => {
    const input = {
      ...validInput(),
      questions: [
        {
          question: 'Which logger?',
          header: 'Logger',
          options: [
            { label: 'pino', description: 'fast' },
            { label: '其他', description: 'model-provided' },
          ],
          multiSelect: false,
        },
      ],
    } as AskUserInput;
    const parsed = askUserTool.validate(input as never);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const labels = parsed.value.questions[0]?.options.map((o) => o.label) ?? [];
      expect(labels).toEqual(['pino']);
    }
  });

  it('returns ok({ answers: {} }) + nextAction hint on timeout', async () => {
    const r = await askUserTool.execute(
      validInput(),
      ctxWith({ timeout: true, error: '5min timeout' }),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.answers).toEqual({});
      expect(r.value.meta.nextAction).toContain('ask_user');
    }
  });

  it('returns ok({ answers: {} }) + nextAction hint on cancelled', async () => {
    const r = await askUserTool.execute(validInput(), ctxWith({ cancelled: true }));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.answers).toEqual({});
      expect(r.value.meta.nextAction).toContain('ask_user');
    }
  });

  it('fails loudly when bridge is not injected (no answers / timeout / cancelled fields)', async () => {
    // 模拟 orchestrator 旧 no-op 兜底：返 { effect: 'allow' } 但没 answers 字段
    const r = await askUserTool.execute(
      validInput(),
      ctxWith({ effect: 'allow', scope: 'once', remembered: false }),
    );
    // §0.4 fail-loud：必须 err，让 LLM 看到真实原因而不是「用户答了空」
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.message).toContain('HumanInputBridge');
    }
  });

  // 验证类型导入未误删（避免 ts 优化掉 ok/err）
  it('type imports are referenced', () => {
    expect(typeof ok).toBe('function');
    expect(typeof err).toBe('function');
  });
});

describe('askUserTool validate 归一化', () => {
  const single = validInput().questions[0];

  it('标准数组形态', () => {
    const v = askUserTool.validate(validInput());
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.value.questions).toHaveLength(1);
  });

  it('单问题对象 / 扁平对象 → 单元素数组', () => {
    const wrapped = askUserTool.validate({ questions: single });
    expect(wrapped.ok).toBe(true);
    if (wrapped.ok) expect(wrapped.value.questions).toEqual([single]);

    const flat = askUserTool.validate(single);
    expect(flat.ok).toBe(true);
    if (flat.ok) expect(flat.value.questions).toEqual([single]);
  });

  it('questions 是 JSON 字符串 → 解析成数组', () => {
    const v = askUserTool.validate({ questions: JSON.stringify([single]) });
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.value.questions).toEqual([single]);
  });

  it('无法归一化 → fail-loud（不再只报 questions must be array）', () => {
    const v = askUserTool.validate({ questions: 'not-json' });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.error.message).toContain('questions must be an array');
  });
});

function ctxWithRoot(workspaceRoot: string) {
  return {
    sessionId: 's1',
    runId: 'r1',
    toolCallId: 't1',
    workspaceRoot,
    signal: new AbortController().signal,
    services: {},
    emit: () => {},
    requestPermission: async () => ({ effect: 'allow', scope: 'once', remembered: false }),
    logger: {},
    budget: { remainingTokens: 1000, remainingMs: 1000 },
    startTime: Date.now(),
  } as unknown as Parameters<typeof runCommandTool.execute>[1];
}

describe('resolveShell', () => {
  it('auto keeps cmd syntax on Windows', () => {
    const shell = resolveShell('dir /b /s *.java', 'auto', 'win32');
    expect(shell.kind).toBe('cmd');
    expect(shell.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
  });

  it('auto selects PowerShell for cmdlets', () => {
    const shell = resolveShell('Get-ChildItem -Recurse | Select-Object FullName', 'auto', 'win32');
    expect(shell.kind).toBe('powershell');
    expect(shell.args).toContain('-NoProfile');
  });

  it('honours explicit powershell / bash / sh', () => {
    expect(resolveShell('dir', 'powershell', 'win32').kind).toBe('powershell');
    const bash = resolveShell('ls', 'bash', 'win32', 'C:\\Git\\bin\\bash.exe');
    expect(bash).toMatchObject({
      kind: 'bash',
      file: 'C:\\Git\\bin\\bash.exe',
      args: ['-c', 'ls'],
    });
    expect(resolveShell('ls', 'sh', 'win32')).toMatchObject({ kind: 'sh', file: 'sh.exe' });
  });

  it('auto uses bash for POSIX syntax only when Git Bash is available', () => {
    expect(resolveShell('grep -rn foo .', 'auto', 'win32', null).kind).toBe('cmd');
    const detected = resolveShell('grep -rn foo .', 'auto', 'win32', 'C:\\Git\\bin\\bash.exe');
    expect(detected).toMatchObject({
      kind: 'bash',
      file: 'C:\\Git\\bin\\bash.exe',
      args: ['-c', 'grep -rn foo .'],
    });
  });

  it('defaults to /bin/sh on POSIX', () => {
    const shell = resolveShell('ls -la', 'auto', 'linux');
    expect(shell).toMatchObject({ kind: 'sh', file: '/bin/sh', args: ['-c', 'ls -la'] });
  });
});

describe('runCommandTool validate __raw fallback', () => {
  it('restores command from a __raw envelope', () => {
    const result = runCommandTool.validate({ __raw: JSON.stringify({ command: 'ls -la' }) });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.command).toBe('ls -la');
  });
});

describe('runCommandTool shell selection', () => {
  it.skipIf(process.platform !== 'win32')('runs a cmd command explicitly', async () => {
    const root = mkdtempSync(join(tmpdir(), 'shanhai-shell-'));
    try {
      const r = await runCommandTool.execute(
        { command: 'echo hi', shell: 'cmd' },
        ctxWithRoot(root),
      );
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.value.stdout.trim()).toBe('hi');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'win32')(
    'runs a PowerShell command by auto-detection',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'shanhai-shell-'));
      try {
        const r = await runCommandTool.execute({ command: 'Write-Output ok' }, ctxWithRoot(root));
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.value.stdout.trim()).toBe('ok');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe('runCommandTool cwd 绑定', () => {
  it('resolves a relative cwd against workspaceRoot', async () => {
    const root = mkdtempSync(join(tmpdir(), 'shanhai-cwd-'));
    mkdirSync(join(root, 'sub'));
    try {
      const r = await runCommandTool.execute(
        { command: 'node -p process.cwd()', cwd: 'sub' },
        ctxWithRoot(root),
      );
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.value.stdout.trim().replace(/\\/g, '/').toLowerCase()).toBe(
          join(root, 'sub').replace(/\\/g, '/').toLowerCase(),
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('defaults to workspaceRoot when cwd is omitted', async () => {
    const root = mkdtempSync(join(tmpdir(), 'shanhai-cwd-'));
    try {
      const r = await runCommandTool.execute(
        { command: 'node -p process.cwd()' },
        ctxWithRoot(root),
      );
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.value.stdout.trim().replace(/\\/g, '/').toLowerCase()).toBe(
          root.replace(/\\/g, '/').toLowerCase(),
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
