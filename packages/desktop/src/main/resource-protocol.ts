// ============================================================================
// 资源协议（ADR-0088 · ResourceRef）
//
//   shanhai-resource://file?path=<absolute-or-relative>
//
//   只服务「用户可见的本地文件预览」：
//     * 路径必须落在已登记工作区根目录内（realpath 后判定，防 symlink 逃逸）
//     * 支持 Range（<video> 拖动进度条必需）
//     * HTML 响应附带 sandbox CSP，避免预览页拿到宿主权限
//
//   渲染进程永远拿不到 fs 能力：它只能构造这个 scheme 的 URL。
// ============================================================================

import { createReadStream, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import { Readable } from 'node:stream';
import type { ResourceStatReason, ResourceStatResult } from '@shanhai/contracts';
import { inferResourceKind, mimeFromPath } from '@shanhai/contracts';

export const RESOURCE_SCHEME = 'shanhai-resource';

/** Electron `protocol.handle` 的最小结构面（避免在纯函数模块里引 electron 类型）。 */
export interface ProtocolLike {
  handle(
    scheme: string,
    handler: (request: {
      url: string;
      method: string;
      headers: { get(name: string): string | null };
    }) => Promise<Response>,
  ): void;
}

export type ResourceRootsProvider = () => readonly string[];

/** Node 环境没有 DOM 的 BodyInit 全局名，用构造函数参数推导。 */
type ResponseBody = ConstructorParameters<typeof Response>[0];

export type ResolvedResource =
  | { ok: true; file: string; root: string; bytes: number; mtimeMs: number }
  | { ok: false; reason: ResourceStatReason; candidate: string };

function toPosix(path: string): string {
  return path.replace(/\\/g, '/');
}

function normalizeForCompare(path: string): string {
  const posix = toPosix(path).replace(/\/+$/, '');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

function isInside(root: string, target: string): boolean {
  const r = normalizeForCompare(root);
  const t = normalizeForCompare(target);
  return t === r || t.startsWith(`${r}/`);
}

/** 找相对路径的解析基准：优先用调用方给的 workspaceRoot，其次第一个已登记根。 */
export function pickBaseRoot(
  requested: string | undefined,
  roots: readonly string[],
): string | undefined {
  if (requested !== undefined && requested.length > 0) {
    const hit = roots.find((r) => normalizeForCompare(r) === normalizeForCompare(requested));
    if (hit !== undefined) return hit;
  }
  return roots[0];
}

/**
 * 把 ResourceRef.path 解析成可服务的真实文件。
 *   - 绝对路径：直接校验；
 *   - 相对路径：先按 baseRoot 解析；
 *   - 统一 realpath + 根目录包含判定（symlink escape 在这一步被挡住）。
 */
export function resolveResourcePath(
  rawPath: string,
  roots: readonly string[],
  baseRoot?: string,
): ResolvedResource {
  const cleaned = rawPath.trim().replace(/\0/g, '');
  if (cleaned.length === 0 || roots.length === 0) {
    return { ok: false, reason: 'nonexistent', candidate: rawPath };
  }
  const base = baseRoot !== undefined && baseRoot.length > 0 ? baseRoot : roots[0];
  if (base === undefined) return { ok: false, reason: 'nonexistent', candidate: rawPath };
  const candidate = isAbsolute(cleaned) ? resolve(cleaned) : resolve(base, cleaned);

  let real: string;
  try {
    real = realpathSync(candidate);
  } catch {
    return { ok: false, reason: 'nonexistent', candidate };
  }
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(real);
  } catch {
    return { ok: false, reason: 'nonexistent', candidate };
  }
  if (!stats.isFile()) return { ok: false, reason: 'not_file', candidate: real };

  for (const root of roots) {
    let realRoot: string;
    try {
      realRoot = realpathSync(root);
    } catch {
      realRoot = root;
    }
    if (isInside(realRoot, real)) {
      return { ok: true, file: real, root: realRoot, bytes: stats.size, mtimeMs: stats.mtimeMs };
    }
  }
  return { ok: false, reason: 'outside_workspace', candidate: real };
}

export function statResource(
  rawPath: string,
  roots: readonly string[],
  baseRoot?: string,
): ResourceStatResult {
  const resolved = resolveResourcePath(rawPath, roots, baseRoot);
  if (!resolved.ok) {
    return {
      exists: false,
      path: resolved.candidate,
      name: basename(resolved.candidate),
      bytes: 0,
      mime: '',
      kind: inferResourceKind(resolved.candidate),
      mtimeMs: 0,
      reason: resolved.reason,
    };
  }
  const mime = mimeFromPath(resolved.file) ?? 'application/octet-stream';
  return {
    exists: true,
    path: resolved.file,
    name: basename(resolved.file),
    bytes: resolved.bytes,
    mime,
    kind: inferResourceKind(resolved.file),
    mtimeMs: resolved.mtimeMs,
  };
}

// ─── 响应构造 ────────────────────────────────────────────────────────────────

function contentHeaders(mime: string, bytes: number): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': mime,
    'content-length': String(bytes),
    'accept-ranges': 'bytes',
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
  };
  if (mime.startsWith('text/html') || mime.startsWith('image/svg+xml')) {
    // 预览页只允许自包含资源：内联脚本/样式可用，网络与宿主 IPC 一律不可用。
    headers['content-security-policy'] =
      "sandbox allow-scripts; default-src 'none'; img-src data: blob: shanhai-resource:; " +
      "media-src data: blob: shanhai-resource:; style-src 'unsafe-inline'; " +
      "script-src 'unsafe-inline'; font-src data:";
  }
  return headers;
}

function parseRange(
  header: string | null,
  size: number,
): { start: number; end: number } | 'invalid' | null {
  if (header === null) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return 'invalid';
  const startRaw = match[1] ?? '';
  const endRaw = match[2] ?? '';
  let start: number;
  let end: number;
  if (startRaw === '' && endRaw !== '') {
    const suffix = Number(endRaw);
    if (!Number.isFinite(suffix) || suffix <= 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else if (startRaw !== '') {
    start = Number(startRaw);
    end = endRaw !== '' ? Number(endRaw) : size - 1;
  } else {
    return 'invalid';
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 'invalid';
  if (start < 0 || start >= size || end < start) return 'invalid';
  return { start, end: Math.min(end, size - 1) };
}

function fileResponse(
  file: string,
  bytes: number,
  mime: string,
  rangeHeader: string | null,
): Response {
  const range = parseRange(rangeHeader, bytes);
  if (range === 'invalid') {
    return new Response('range not satisfiable', {
      status: 416,
      headers: { 'content-range': `bytes */${bytes}` },
    });
  }
  if (range !== null) {
    const length = range.end - range.start + 1;
    const stream = Readable.toWeb(createReadStream(file, { start: range.start, end: range.end }));
    return new Response(stream as unknown as ResponseBody, {
      status: 206,
      headers: {
        ...contentHeaders(mime, length),
        'content-range': `bytes ${range.start}-${range.end}/${bytes}`,
      },
    });
  }
  const stream = Readable.toWeb(createReadStream(file));
  return new Response(stream as unknown as ResponseBody, {
    status: 200,
    headers: contentHeaders(mime, bytes),
  });
}

/** 在 app ready 之后调用（Electron 33 的 protocol.handle）。 */
export function registerResourceProtocol(
  protocol: ProtocolLike,
  rootsProvider: ResourceRootsProvider,
): void {
  protocol.handle(RESOURCE_SCHEME, async (request) => {
    try {
      const url = new URL(request.url);
      if (url.host !== 'file') {
        return new Response('bad resource host', { status: 400 });
      }
      const raw = url.searchParams.get('path');
      if (raw === null || raw.length === 0) {
        return new Response('missing path', { status: 400 });
      }
      const resolved = resolveResourcePath(raw, rootsProvider());
      if (!resolved.ok) {
        return new Response(resolved.reason, { status: 404 });
      }
      const mime = mimeFromPath(resolved.file) ?? 'application/octet-stream';
      if (request.method === 'HEAD') {
        return new Response(null, { status: 200, headers: contentHeaders(mime, resolved.bytes) });
      }
      return fileResponse(resolved.file, resolved.bytes, mime, request.headers.get('range'));
    } catch (e) {
      return new Response(e instanceof Error ? e.message : 'resource error', { status: 500 });
    }
  });
}
