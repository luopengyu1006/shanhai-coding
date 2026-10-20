import type { PermissionDetail } from '@shanhai/contracts';
import { canonicalStringify } from '@shanhai/contracts';
import { normalizePath } from './paths.ts';
import type { WorkspaceBinder } from './workspace.ts';

export interface CacheStats {
  hits: number;
  misses: number;
  evictions: number;
  expirations: number;
  size: number;
  hitRate: number;
}

export interface DecisionCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
}

const DEFAULT_MAX_ENTRIES = 1024;
/**
 * 默认 TTL 很短：缓存只用于吸收「同一轮里重复的相同调用」，
 * 不能替代规则失效（规则/YOLO 变更会主动 clear）。
 */
const DEFAULT_TTL_MS = 60_000;

interface Entry<T> {
  value: T;
  expiresAt: number;
}

/**
 * 有界 LRU + TTL 缓存。
 *
 * 命中率要点：
 *   1) 键必须与「绝对/相对写法」无关 —— 见 makeDecisionKey 的路径归一化
 *   2) 只缓存终态决策（allow / deny），ask 永不缓存，避免吞掉人工审核
 *   3) 规则或 YOLO 变化时整体 clear，保证权限语义正确优先于命中率
 */
export class DecisionCache<T> {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly map = new Map<string, Entry<T>>();
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private expirations = 0;

  constructor(opts: DecisionCacheOptions = {}) {
    this.maxEntries = Math.max(1, opts.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.ttlMs = Math.max(1, opts.ttlMs ?? DEFAULT_TTL_MS);
    this.now = opts.now ?? Date.now;
  }

  get(key: string): T | undefined {
    const entry = this.map.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    if (entry.expiresAt <= this.now()) {
      this.map.delete(key);
      this.expirations += 1;
      this.misses += 1;
      return undefined;
    }
    // LRU：命中后移到队尾
    this.map.delete(key);
    this.map.set(key, entry);
    this.hits += 1;
    return entry.value;
  }

  set(key: string, value: T): void {
    this.map.delete(key);
    this.map.set(key, { value, expiresAt: this.now() + this.ttlMs });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
      this.evictions += 1;
    }
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }

  stats(): CacheStats {
    const total = this.hits + this.misses;
    return {
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      expirations: this.expirations,
      size: this.map.size,
      hitRate: total === 0 ? 0 : this.hits / total,
    };
  }
}

/**
 * 生成权限决策缓存键。
 *
 * 同一操作可能以四种写法出现：
 *   `src/index.ts` / `.\src\index.ts` / `<root>/src/index.ts` / `<Root>\src\index.ts`
 * 四者必须命中同一个键，否则缓存命中率会被「模型这次写绝对路径、下次写相对路径」打穿。
 * 因此所有路径型字符串统一折叠成工作区相对形式，命令里的根目录前缀折叠成 `<ws>`。
 */
export function makeDecisionKey(detail: PermissionDetail, binder: WorkspaceBinder): string {
  return canonicalStringify({
    tool: detail.toolName,
    tier: detail.tier,
    args: normalizeArgsForCache(detail.args, binder),
  });
}

function normalizeArgsForCache(
  args: Record<string, unknown> | undefined,
  binder: WorkspaceBinder,
): Record<string, unknown> {
  if (!args) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    out[key] = normalizeValue(key, value, binder);
  }
  return out;
}

function normalizeValue(key: string, value: unknown, binder: WorkspaceBinder): unknown {
  if (typeof value === 'string') {
    return key === 'command' ? normalizeCommand(value, binder) : normalizeMaybePath(value, binder);
  }
  if (Array.isArray(value)) return value.map((v) => normalizeValue(key, v, binder));
  return value;
}

/** 非命令字符串：只有看起来像路径的才折叠，避免改写普通文本影响语义 */
function normalizeMaybePath(value: string, binder: WorkspaceBinder): string {
  if (!looksLikePath(value)) return normalizeText(value);
  const rel = binder.relative(value);
  if (rel !== null) return `<ws>/${rel}`;
  return `<abs>${normalizePath(binder.resolve(value))}`;
}

function normalizeCommand(command: string, binder: WorkspaceBinder): string {
  let s = command.trim().replace(/\s+/g, ' ');
  const rootVariants = new Set([
    binder.root,
    binder.root.replace(/\//g, '\\'),
    binder.root.replace(/\\/g, '/'),
  ]);
  for (const variant of rootVariants) {
    if (variant === '' || variant === '/') continue;
    s = s.replace(new RegExp(escapeRegExp(variant), 'gi'), '<ws>');
  }
  for (const root of binder.additionalRoots) {
    s = s.replace(new RegExp(escapeRegExp(root), 'gi'), '<ws-ext>');
  }
  return normalizeText(s);
}

function normalizeText(s: string): string {
  return s
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, '<ts>')
    .replace(/users[/\\][^/\\\s]+/gi, 'users/<user>')
    .replace(/home[/\\][^/\\\s]+/gi, 'home/<user>');
}

function looksLikePath(s: string): boolean {
  if (s === '' || s.includes('://')) return false;
  if (/^[A-Za-z]:[\\/]/.test(s)) return true;
  if (s.startsWith('/') || s.startsWith('\\') || s.startsWith('~')) return true;
  if (/^\.{1,2}[\\/]/.test(s)) return true;
  return s.includes('/') || s.includes('\\');
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
