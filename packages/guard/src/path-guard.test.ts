import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PathGuard } from './path-guard.ts';

describe('PathGuard', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-path-'));
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'a.ts'), 'x');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('allows reads inside workspace', () => {
    const g = new PathGuard({ workspaceRoot: dir });
    const v = g.checkPath({ kind: 'read', path: join(dir, 'src', 'a.ts'), toolName: 'read_file' });
    expect(v.ok).toBe(true);
  });

  it('rejects reads outside workspace', () => {
    const g = new PathGuard({ workspaceRoot: dir });
    const v = g.checkPath({ kind: 'read', path: '/etc/passwd', toolName: 'read_file' });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.code).toBe('outside_workspace');
  });

  it('respects allowReadOutsideWorkspace for read operations', () => {
    const g = new PathGuard({ workspaceRoot: dir, allowReadOutsideWorkspace: true });
    const v = g.checkPath({ kind: 'read', path: '/etc/hostname', toolName: 'read_file' });
    expect(v.ok).toBe(true);
  });

  it('rejects symlink escape', () => {
    const target = '/etc/passwd';
    const linkPath = join(dir, 'escape');
    try {
      symlinkSync(target, linkPath);
    } catch {
      // Some Windows + permissions may reject; skip
      return;
    }
    const g = new PathGuard({ workspaceRoot: dir });
    const v = g.checkPath({ kind: 'read', path: linkPath, toolName: 'read_file' });
    expect(v.ok).toBe(false);
  });

  it('rejects nonexistent path', () => {
    const g = new PathGuard({ workspaceRoot: dir });
    const v = g.checkPath({ kind: 'read', path: join(dir, 'no-such'), toolName: 'read_file' });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.code).toBe('nonexistent');
  });

  it('throws PathOutOfWorkspaceError from enforce', () => {
    const g = new PathGuard({ workspaceRoot: dir });
    expect(() =>
      g.enforce({ kind: 'write', path: '/etc/passwd', toolName: 'write_file' }),
    ).toThrow();
  });

  it('Windows reserved name is invalid (synthetic check on basename)', () => {
    const g = new PathGuard({ workspaceRoot: dir });
    const v = g.checkPath({
      kind: 'read',
      path: join(dir, 'src', 'CON.ts'),
      toolName: 'read_file',
    });
    if (process.platform === 'win32') {
      expect(v.ok).toBe(false);
    } else {
      expect(v.ok).toBe(true);
    }
  });
});
