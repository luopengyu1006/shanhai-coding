import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuthorizeRequest, PermissionTier } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PermissionClassifier } from './classifier.ts';
import { deriveRuleMatch, Guard } from './guard.ts';

describe('Guard 审批模式 / 可回滚降级 / 类别授权', () => {
  let root: string;
  let outside: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'shanhai-mode-'));
    mkdirSync(join(root, 'src'));
    outside = mkdtempSync(join(tmpdir(), 'shanhai-outside-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  function req(tool: string, tier: PermissionTier, args: unknown): AuthorizeRequest {
    return { detail: { tool, toolName: tool, tier, args: args as Record<string, unknown> } };
  }

  it('越界只读 → notice（不打断），strict 模式升级回 modal', async () => {
    const related = await new Guard({ workspaceRoot: root, mode: 'balanced' }).authorize(
      req('read_file', 'read', { path: join(outside, 'a.txt') }),
    );
    expect(related.allowed).toBe('ask');
    if (related.allowed === 'ask') expect(related.promptLevel).toBe('notice');

    const strict = await new Guard({ workspaceRoot: root, mode: 'strict' }).authorize(
      req('read_file', 'read', { path: join(outside, 'a.txt') }),
    );
    expect(strict.allowed).toBe('ask');
    if (strict.allowed === 'ask') expect(strict.promptLevel).toBe('modal');
  });

  it('工作区内删除：有写前快照 → notice；无快照 → critical 人工审核', async () => {
    mkdirSync(join(root, 'build'));
    const withSnapshot = await new Guard({
      workspaceRoot: root,
      reversibleDeletes: true,
    }).authorize(req('run_command', 'execute', { command: 'rm -rf build' }));
    expect(withSnapshot.allowed).toBe('ask');
    if (withSnapshot.allowed === 'ask') {
      expect(withSnapshot.promptLevel).toBe('notice');
      expect(withSnapshot.requiresReview).not.toBe(true);
    }

    const noSnapshot = await new Guard({
      workspaceRoot: root,
      reversibleDeletes: false,
    }).authorize(req('run_command', 'execute', { command: 'rm -rf build' }));
    expect(noSnapshot.allowed).toBe('ask');
    if (noSnapshot.allowed === 'ask') {
      expect(noSnapshot.requiresReview).toBe(true);
      expect(noSnapshot.promptLevel).toBe('modal');
    }
  });

  it('磁盘级破坏即使有快照也不降级', async () => {
    const out = await new Guard({ workspaceRoot: root, reversibleDeletes: true }).authorize(
      req('run_command', 'execute', { command: 'format C:' }),
    );
    if (out.allowed === 'ask') expect(out.requiresReview).toBe(true);
    else expect(out.allowed).toBe('ask');
  });

  it('open 模式：灰色区自动放行，但边界越界仍人工（可记住）', async () => {
    const g = new Guard({ workspaceRoot: root, mode: 'open' });
    const network = await g.authorize(
      req('http_request', 'network', { url: 'https://example.com' }),
    );
    expect(network.allowed).toBe(true);
    if (network.allowed === true) expect(network.via).toBe('mode_open');

    const boundary = await g.authorize(
      req('write_file', 'write', { path: join(outside, 'x.txt'), content: 'x' }),
    );
    expect(boundary.allowed).toBe('ask');
    if (boundary.allowed === 'ask') {
      expect(boundary.requiresReview).not.toBe(true);
      expect(boundary.promptLevel).toBe('modal');
    }
  });

  it('balanced 分类器：low+可回滚自动放行；无法表态则人工', async () => {
    const low: PermissionClassifier = {
      async classify() {
        return { risk: 'low', reversible: true, reasonCode: 'test_low' };
      },
    };
    const allowed = await new Guard({
      workspaceRoot: root,
      mode: 'balanced',
      classifier: low,
    }).authorize(req('http_request', 'network', { url: 'https://example.com' }));
    expect(allowed.allowed).toBe(true);
    if (allowed.allowed === true) expect(allowed.via).toBe('classifier');

    const unsure: PermissionClassifier = {
      async classify() {
        return null;
      },
    };
    const ask = await new Guard({
      workspaceRoot: root,
      mode: 'balanced',
      classifier: unsure,
    }).authorize(req('http_request', 'network', { url: 'https://example.com' }));
    expect(ask.allowed).toBe('ask');
  });

  it('分类器结果按类别缓存（同类操作不重复调用）', async () => {
    const classify = vi.fn(async () => ({
      risk: 'medium' as const,
      reversible: false,
      reasonCode: 'test_medium',
    }));
    const g = new Guard({
      workspaceRoot: root,
      mode: 'balanced',
      classifier: { classify },
    });
    await g.authorize(req('http_request', 'network', { url: 'https://a.example.com' }));
    await g.authorize(req('http_request', 'network', { url: 'https://b.example.com' }));
    expect(classify).toHaveBeenCalledTimes(1);
  });

  it('「本次任务允许」按 classKey 命中，换 runId 不再命中', async () => {
    const g = new Guard({ workspaceRoot: root });
    const first = await g.authorize({
      ...req('http_request', 'network', { url: 'https://example.com' }),
      runId: 'run-1' as never,
    });
    expect(first.allowed).toBe('ask');
    if (first.allowed !== 'ask') return;
    const classKey = first.request.classKey;
    expect(classKey).toBeTruthy();
    g.addRunAllowance(first.request, 'run-1');

    const second = await g.authorize({
      ...req('http_request', 'network', { url: 'https://other.example.com' }),
      runId: 'run-1' as never,
    });
    expect(second.allowed).toBe(true);
    if (second.allowed === true) expect(second.via).toBe('run_allowance');

    const otherRun = await g.authorize({
      ...req('http_request', 'network', { url: 'https://other.example.com' }),
      runId: 'run-2' as never,
    });
    expect(otherRun.allowed).toBe('ask');
  });

  it('类别规则：同 classKey 的不同参数命中同一条 allow 规则', async () => {
    const g = new Guard({ workspaceRoot: root });
    const sessionId = 'sess-rule-class' as never;
    const first = await g.authorize({
      ...req('http_request', 'network', { url: 'https://a.example.com' }),
      sessionId,
    });
    if (first.allowed !== 'ask') throw new Error('expected ask');
    await g.addRule({
      scope: 'session',
      projectKey: null,
      sessionId,
      match: deriveRuleMatch(first.request),
      effect: 'allow',
      fingerprint: '',
    });
    const second = await g.authorize({
      ...req('http_request', 'network', { url: 'https://b.example.com' }),
      sessionId,
    });
    expect(second.allowed).toBe(true);
    if (second.allowed === true) expect(second.via).toBe('rule');
  });

  it('破坏性命令落规则时只精确匹配该命令（不能用「会话允许」放大到所有 rm）', async () => {
    mkdirSync(join(root, 'build'));
    const g = new Guard({ workspaceRoot: root, reversibleDeletes: true });
    const first = await g.authorize(req('run_command', 'execute', { command: 'rm -rf build' }));
    if (first.allowed !== 'ask') throw new Error('expected ask');
    const match = deriveRuleMatch(first.request);
    expect(match.commandPattern).toBeDefined();
    expect(match.classKey).toBeUndefined();
  });
});
