import { createHash } from 'node:crypto';

export function sha256(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export function shortHash(input: string, length = 12): string {
  return sha256(input).slice(0, Math.max(4, length));
}

/** 稳定的 JSON 序列化（对象 key 排序），用于指纹与缓存键。 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${parts.join(',')}}`;
}

export function normalizeWhitespace(input: string): string {
  return input.replace(/\s+/gu, ' ').trim();
}

export function truncate(input: string, maxLength: number): string {
  if (input.length <= maxLength) return input;
  return `${input.slice(0, Math.max(0, maxLength - 1))}…`;
}

export function slugify(input: string, maxLength = 48): string {
  const base = normalizeWhitespace(input)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  const value = base.length > 0 ? base : 'unnamed';
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

/** 数字/uuid/长 hash 段归一化为路径参数占位符，供状态识别使用。 */
export function urlPatternOf(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  const segments = parsed.pathname.split('/').map((segment) => {
    if (segment.length === 0) return segment;
    if (/^\d+$/u.test(segment)) return ':id';
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(segment)) {
      return ':uuid';
    }
    if (/^[0-9a-f]{16,}$/iu.test(segment)) return ':hash';
    return segment;
  });
  const path = segments.join('/');
  // hash 路由（#/settings）在 SPA 中是语义状态的一部分，保留并做同样归一化。
  const hash = parsed.hash.replace(/^#/u, '');
  const normalizedHash = hash
    .split('/')
    .map((segment) => (/^\d+$/u.test(segment) ? ':id' : segment))
    .join('/');
  return normalizedHash.length > 0 ? `${path}#${normalizedHash}` : path;
}
