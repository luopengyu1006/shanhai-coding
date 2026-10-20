import { existsSync, realpathSync, statSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import type { WorkspaceBinding, WorkspaceBindingSource } from '@shanhai/contracts';
import { isPathInside, normalizePath, relativeToRoot } from './paths.ts';

export type WorkspaceBindingErrorCode =
  | 'empty_root'
  | 'not_found'
  | 'not_a_directory'
  | 'filesystem_root'
  | 'symlink_loop';

/** 目录绑定失败。上层（CLI / desktop）据此提示用户重新选择目录，而不是静默降级到 cwd。 */
export class WorkspaceBindingError extends Error {
  constructor(
    readonly code: WorkspaceBindingErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'WorkspaceBindingError';
  }
}

export interface WorkspaceBinderOptions {
  root: string;
  additionalRoots?: string[];
  /**
   * 默认 false：纯词法绑定，不触碰文件系统（Guard 在测试里会传不存在的假路径）。
   * 用户从 UI 选目录时应传 true，把「选错文件 / 选了磁盘根」挡在入口。
   */
  requireExisting?: boolean;
  source?: WorkspaceBindingSource;
  /** realpath 结果缓存上限（realpath 是 syscall，重复路径命中缓存可显著降延迟） */
  realpathCacheSize?: number;
  now?: () => number;
}

const DEFAULT_REALPATH_CACHE_SIZE = 512;

/**
 * 工作区绑定器：把「用户选择的目录」固化成唯一的路径判定基准。
 *
 * 与 PathGuard 的分工：
 *   - PathGuard 负责单次操作的安全校验（symlink / 保留名 / 系统目录）
 *   - WorkspaceBinder 负责「根目录是什么、相对路径落在哪、是否越界」，
 *     并提供 realpath 缓存供 PathGuard / Guard / 缓存键复用
 */
export class WorkspaceBinder {
  readonly root: string;
  readonly additionalRoots: string[];
  readonly binding: WorkspaceBinding;

  private readonly requireExisting: boolean;
  private readonly realpathCacheSize: number;
  private readonly now: () => number;
  /** LRU：Map 迭代顺序即插入顺序，命中时 delete+set 提升到队尾 */
  private readonly realpathCache = new Map<string, string>();
  private realpathHits = 0;
  private realpathMisses = 0;

  constructor(opts: WorkspaceBinderOptions) {
    this.requireExisting = opts.requireExisting ?? false;
    this.realpathCacheSize = Math.max(1, opts.realpathCacheSize ?? DEFAULT_REALPATH_CACHE_SIZE);
    this.now = opts.now ?? Date.now;

    const rawRoot = opts.root?.trim();
    if (!rawRoot) {
      throw new WorkspaceBindingError('empty_root', 'workspace root must be a non-empty path');
    }
    const absolute = resolvePath(rawRoot);
    assertUsableRoot(absolute, this.requireExisting);
    this.root = canonicalize(absolute, this.requireExisting);

    this.additionalRoots = (opts.additionalRoots ?? []).map((r) =>
      canonicalize(resolvePath(r), false),
    );
    this.binding = {
      root: this.root,
      additionalRoots: [...this.additionalRoots],
      source: opts.source ?? 'user_selected',
      boundAt: new Date(this.now()).toISOString(),
    };
  }

  /** 用户显式选择目录时的入口：要求目录真实存在且不是磁盘根 */
  static bind(opts: WorkspaceBinderOptions & { requireExisting?: boolean }): WorkspaceBinder {
    return new WorkspaceBinder({ ...opts, requireExisting: opts.requireExisting ?? true });
  }

  /**
   * 把任意输入解析成绝对路径。相对路径一律相对 base（默认工作区根）解析，
   * 从而让 `cwd: 'src'` 与 `cwd: '<root>/src'` 指向同一位置 —— 这是工具能
   * 「稳定在所选项目下」运行的前提。
   */
  resolve(p?: string, base?: string): string {
    return resolvePath(base ?? this.root, p ?? '.');
  }

  /** 归一化后的绝对路径（用于比较 / 缓存键，不落盘） */
  normalize(p?: string, base?: string): string {
    return normalizePath(this.resolve(p, base));
  }

  /** 是否位于工作区（或额外根）之内 */
  contains(p: string, base?: string): boolean {
    const abs = this.resolve(p, base);
    return [this.root, ...this.additionalRoots].some((r) => isPathInside(r, abs));
  }

  /** 相对工作区根的路径；越界返回 null */
  relative(p: string, base?: string): string | null {
    return relativeToRoot(this.root, this.resolve(p, base));
  }

  /**
   * realpath 带 LRU 缓存。文件不存在 / 无权限时回退到词法绝对路径，
   * 保证 `cwd` 之类「尚未创建的目标路径」也能得到稳定键。
   */
  realpath(p: string, base?: string): string {
    const abs = this.resolve(p, base);
    const key = normalizePath(abs);
    const cached = this.realpathCache.get(key);
    if (cached !== undefined) {
      this.realpathHits += 1;
      this.realpathCache.delete(key);
      this.realpathCache.set(key, cached);
      return cached;
    }
    this.realpathMisses += 1;
    let real = abs;
    try {
      real = realpathSync(abs);
    } catch {
      real = abs;
    }
    this.realpathCache.set(key, real);
    if (this.realpathCache.size > this.realpathCacheSize) {
      const oldest = this.realpathCache.keys().next();
      if (!oldest.done) this.realpathCache.delete(oldest.value);
    }
    return real;
  }

  stats(): { realpathHits: number; realpathMisses: number; realpathCacheSize: number } {
    return {
      realpathHits: this.realpathHits,
      realpathMisses: this.realpathMisses,
      realpathCacheSize: this.realpathCache.size,
    };
  }

  clearCache(): void {
    this.realpathCache.clear();
  }
}

function assertUsableRoot(absolute: string, requireExisting: boolean): void {
  if (isFilesystemRoot(absolute)) {
    throw new WorkspaceBindingError(
      'filesystem_root',
      `refusing to bind filesystem root ${absolute}; choose a project directory instead`,
    );
  }
  if (!requireExisting) return;
  if (!existsSync(absolute)) {
    throw new WorkspaceBindingError('not_found', `workspace root does not exist: ${absolute}`);
  }
  if (!statSync(absolute).isDirectory()) {
    throw new WorkspaceBindingError(
      'not_a_directory',
      `workspace root is not a directory: ${absolute}`,
    );
  }
}

function isFilesystemRoot(absolute: string): boolean {
  const norm = normalizePath(absolute);
  return norm === '/' || /^[a-z]:$/.test(norm);
}

function canonicalize(absolute: string, requireExisting: boolean): string {
  let real = absolute;
  if (requireExisting) {
    try {
      real = realpathSync(absolute);
    } catch {
      real = absolute;
    }
  }
  return normalizePath(real);
}

/**
 * 词法级 root 规范化（不访问文件系统）。
 *   与 WorkspaceBinder 在 requireExisting=false 时产出的 root 完全一致，
 *   供「还没绑定 / 只拿到字符串」的场景做等值比较（YOLO 归属、Map key）。
 */
export function canonicalizeWorkspaceRoot(p: string): string {
  return canonicalize(resolvePath(p), false);
}
