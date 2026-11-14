// ============================================================================
// ResourceRef —— 用户可见文件 / 媒体的统一标识（纯函数，renderer + kernel 共用）
//
//   两种产生方式：
//     1) 模型在正文里写 resource 围栏块（见 parseResourceBlocks）
//     2) 工具结果携带结构化 view（见 types/view.ts）
//
//   路径不做任何 IO：只做词法归一化。真正的 stat / 越界校验在主进程
//   （packages/desktop/src/main/resource-protocol.ts）。
// ============================================================================

export type ResourceKind = 'image' | 'video' | 'audio' | 'file' | 'html' | 'pdf';

export interface ResourceRef {
  kind: ResourceKind;
  /** 相对工作区根或绝对路径；由主进程做最终校验。 */
  path: string;
  title?: string;
  mime?: string;
}

const EXT_KIND: Readonly<Record<string, ResourceKind>> = {
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  avif: 'image',
  bmp: 'image',
  svg: 'image',
  mp4: 'video',
  webm: 'video',
  mov: 'video',
  m4v: 'video',
  mkv: 'video',
  mp3: 'audio',
  wav: 'audio',
  ogg: 'audio',
  m4a: 'audio',
  flac: 'audio',
  html: 'html',
  htm: 'html',
  pdf: 'pdf',
};

const EXT_MIME: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  flac: 'audio/flac',
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  pdf: 'application/pdf',
  md: 'text/markdown; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  json: 'application/json; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  xml: 'text/xml; charset=utf-8',
  yml: 'text/yaml; charset=utf-8',
  yaml: 'text/yaml; charset=utf-8',
  zip: 'application/zip',
};

export function fileExtension(pathOrName: string): string {
  const clean = pathOrName.split(/[?#]/)[0] ?? '';
  const base = clean.replace(/\\/g, '/').split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

const MIME_PREFIX = /^(image|video|audio|text|application|font|model|multipart)\//;

export function inferResourceKind(pathOrMime: string): ResourceKind {
  const lower = pathOrMime.toLowerCase();
  // 只有「看起来是 MIME 且没有文件扩展名」时才按 MIME 判定；
  // 否则 `out/a.png` 这类路径会因为含 `/` 被误当成 mime。
  if (MIME_PREFIX.test(lower) && fileExtension(lower).length === 0) {
    if (lower.startsWith('image/')) return 'image';
    if (lower.startsWith('video/')) return 'video';
    if (lower.startsWith('audio/')) return 'audio';
    if (lower.startsWith('text/html')) return 'html';
    if (lower.startsWith('application/pdf')) return 'pdf';
    return 'file';
  }
  return EXT_KIND[fileExtension(pathOrMime)] ?? 'file';
}

export function mimeFromPath(pathOrName: string): string | undefined {
  return EXT_MIME[fileExtension(pathOrName)];
}

export function resourceDisplayName(ref: ResourceRef): string {
  if (ref.title !== undefined && ref.title.trim().length > 0) return ref.title;
  const base = ref.path.replace(/\\/g, '/').split('/').pop();
  return base !== undefined && base.length > 0 ? base : ref.path;
}

/** 单行 key: value 解析（resource 块 / 简化 YAML）。 */
function parseKeyValueLines(body: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    let value = line.slice(colon + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key.length > 0 && value.length > 0) out.set(key, value);
  }
  return out;
}

const KIND_ALIASES: Readonly<Record<string, ResourceKind>> = {
  image: 'image',
  picture: 'image',
  photo: 'image',
  video: 'video',
  movie: 'video',
  audio: 'audio',
  sound: 'audio',
  html: 'html',
  webpage: 'html',
  pdf: 'pdf',
  file: 'file',
  document: 'file',
  doc: 'file',
};

/**
 * 解析 resource 围栏块正文（不含 ``` 围栏）。
 *
 *   kind: image
 *   path: out/chart.png
 *   title: 季度趋势
 *
 * 规则：
 *   - path 必填；缺失返回 null（调用方按普通代码块渲染，永不空白）
 *   - kind 缺省时按扩展名推断
 *   - kind 只接受已知枚举，未知值按扩展名推断
 */
export function parseResourceBlock(body: string): ResourceRef | null {
  const kv = parseKeyValueLines(body);
  const path = kv.get('path');
  if (path === undefined || path.length === 0) return null;
  const rawKind = kv.get('kind');
  const kind =
    rawKind !== undefined && KIND_ALIASES[rawKind] !== undefined
      ? (KIND_ALIASES[rawKind] as ResourceKind)
      : rawKind !== undefined && EXT_KIND[rawKind] !== undefined
        ? (EXT_KIND[rawKind] as ResourceKind)
        : inferResourceKind(path);
  const title = kv.get('title');
  const mime = kv.get('mime');
  return {
    kind,
    path,
    ...(title !== undefined ? { title } : {}),
    ...(mime !== undefined ? { mime } : {}),
  };
}

/** 从任意文本中提取所有 resource 围栏块（用于 kernel 落结构化 part）。 */
export function parseResourceBlocks(text: string): ResourceRef[] {
  const out: ResourceRef[] = [];
  if (!text.includes('```resource')) return out;
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length) {
    if (/^```resource\s*$/.test(lines[i] ?? '')) {
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i] ?? '')) {
        body.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) i += 1;
      const ref = parseResourceBlock(body.join('\n'));
      if (ref !== null) out.push(ref);
      continue;
    }
    i += 1;
  }
  return out;
}

/** 词法归一化：统一分隔符、去掉 `./` 前缀；不解析 `..`（交给主进程 realpath 校验）。 */
export function normalizeResourcePath(path: string): string {
  return path.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

export function isAbsoluteResourcePath(path: string): boolean {
  return /^[A-Za-z]:\//.test(path.replace(/\\/g, '/')) || path.startsWith('/');
}
