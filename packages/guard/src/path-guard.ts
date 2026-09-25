import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import type { PathOperation, PathVerdict } from '@shanhai/contracts';
import { PathOutOfWorkspaceError, PathSymlinkEscapeError } from '@shanhai/contracts';
import { normalizePath } from './guard.ts';

export interface PathGuardOptions {
  workspaceRoot: string;
  additionalRoots?: string[];
  allowReadOutsideWorkspace?: boolean;
}

const SYSTEM_PROTECTED_PATTERNS = [
  /(?:^|\/)\.ssh(?:\/|$)/,
  /(?:^|\/)\.aws(?:\/|$)/,
  /(?:^|\/)\.gnupg(?:\/|$)/,
  /(?:^|\/)\.config(?:\/|$)/,
  /(?:^|\/)\.kube(?:\/|$)/,
  /^\/etc(?:\/|$)/,
  /^\/usr(?:\/|$)/,
  /^\/bin(?:\/|$)/,
  /^\/sbin(?:\/|$)/,
  /^\/System(?:\/|$)/,
  /^[A-Za-z]:\\Windows(?:\/|$)/i,
  /^[A-Za-z]:\\Program Files/i,
];

const WINDOWS_RESERVED_NAMES = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;

const INVALID_NAME_CHARS = '<>:"|?*';

function hasInvalidNameChar(base: string): boolean {
  for (let i = 0; i < base.length; i += 1) {
    if (base.charCodeAt(i) <= 0x1f || INVALID_NAME_CHARS.includes(base[i] ?? '')) return true;
  }
  return false;
}

export class PathGuard {
  private readonly workspaceRoot: string;
  private readonly additionalRoots: string[];
  private readonly allowReadOutsideWorkspace: boolean;

  constructor(opts: PathGuardOptions) {
    this.workspaceRoot = resolve(opts.workspaceRoot);
    this.additionalRoots = (opts.additionalRoots ?? []).map((r) => resolve(r));
    this.allowReadOutsideWorkspace = opts.allowReadOutsideWorkspace ?? false;
  }

  checkPath(op: PathOperation): PathVerdict {
    const abs = isAbsolute(op.path) ? resolve(op.path) : resolve(this.workspaceRoot, op.path);

    const absOutside = this.outsideVerdict(op, abs);
    if (absOutside) return absOutside;

    if (!existsSync(abs)) {
      return { ok: false, code: 'nonexistent' };
    }

    let resolved: string;
    try {
      resolved = realpathSync(abs);
    } catch {
      resolved = abs;
    }

    if (this.isSymlink(abs) && !this.isInsideAllowedRoots(resolved)) {
      return { ok: false, code: 'symlink_escape' };
    }

    const resolvedOutside = this.outsideVerdict(op, resolved);
    if (resolvedOutside) return resolvedOutside;

    if (op.kind === 'write' || op.kind === 'delete') {
      if (this.isSystemProtected(resolved)) {
        return { ok: false, code: 'system_protected' };
      }
    }

    if (this.isInvalidName(abs)) {
      return { ok: false, code: 'outside_workspace' };
    }

    return { ok: true, resolved };
  }

  private outsideVerdict(op: PathOperation, path: string): PathVerdict | null {
    if (this.isInsideAllowedRoots(path)) return null;
    if (op.kind === 'read' && this.allowReadOutsideWorkspace) {
      return { ok: true, resolved: path };
    }
    return { ok: false, code: 'outside_workspace' };
  }

  enforce(op: PathOperation): PathVerdict {
    const v = this.checkPath(op);
    if (!v.ok) {
      if (v.code === 'outside_workspace')
        throw new PathOutOfWorkspaceError({
          message: `path ${op.path} is outside workspace`,
          userMessage: '路径在工作区外',
          details: { path: op.path },
        });
      if (v.code === 'symlink_escape')
        throw new PathSymlinkEscapeError({
          message: `symlink escape: ${op.path}`,
          userMessage: '符号链接逃逸',
          details: { path: op.path },
        });
    }
    return v;
  }

  private isInsideAllowedRoots(p: string): boolean {
    const np = normalizePath(p);
    for (const r of [this.workspaceRoot, ...this.additionalRoots]) {
      const nr = normalizePath(r);
      if (np === nr) return true;
      if (np.startsWith(`${nr}/`)) return true;
    }
    return false;
  }

  private isSystemProtected(p: string): boolean {
    const np = normalizePath(p);
    return SYSTEM_PROTECTED_PATTERNS.some((re) => re.test(np));
  }

  private isInvalidName(p: string): boolean {
    const base = p.split(sep).pop() ?? '';
    return WINDOWS_RESERVED_NAMES.test(base) || hasInvalidNameChar(base);
  }

  private isSymlink(p: string): boolean {
    try {
      return lstatSync(p).isSymbolicLink();
    } catch {
      return false;
    }
  }
}
