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
      projectKey: ws,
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
      projectKey: ws,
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
