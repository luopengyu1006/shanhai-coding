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
import { askUserTool, runCommandTool } from './shell-tools.ts';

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

describe('runCommandTool cwd 绑定', () => {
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
