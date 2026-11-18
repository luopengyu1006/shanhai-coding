// ============================================================================
// lib/attachments.ts — 输入框附件（图片 / 文本）工具
//
//   设计目标（对应 SPEC §14.3 / PLAN M4-18-a）：
//     - 粘贴 / 拖拽 / 选择文件 → 统一成 InputAttachment；
//     - 图片超过 2MB 自动压缩（长边 ≤ 1568，JPEG 质量 0.85），避免 IPC / 上下文爆炸；
//     - 粘贴的纯文本超过 PASTE_TEXT_ATTACH_THRESHOLD 字 → 转成文本附件（不再塞进
//       textarea），正文由主进程 ingest 后外置，消息里只保留附件胶囊 + 清单；
//     - 图片 / 文本 / 其它文件统一走 `SessionSendParams.attachments`，不再把正文
//       拼进 user 文本（否则历史回放会把附件内容当成用户输入）。
//
//   本文件保持纯函数 + 极少 DOM 依赖（toDataURL / canvas 只在压缩分支使用），
//   便于在 node 环境下做单测。
// ============================================================================

/** 粘贴纯文本超过该长度 → 自动按附件处理（不再写入 textarea）。 */
export const PASTE_TEXT_ATTACH_THRESHOLD = 2000;

/** 单张图片压缩阈值：超过则走 canvas 缩放 + 重新编码。 */
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

/** 压缩后的长边上限（主流 vision 模型推荐 ≤ 1568）。 */
export const MAX_IMAGE_EDGE = 1568;

/** 单条消息最多附件数（防止误粘贴一整个目录）。 */
export const MAX_ATTACHMENTS = 8;

export interface ImageAttachment {
  id: string;
  kind: 'image';
  name: string;
  mimeType: string;
  /** 原始字节数（压缩前） */
  size: number;
  /** data:image/png;base64,... —— 直接给 <img src> 预览 */
  dataUrl: string;
  /** 图片来源（2026-11-17「让 Agent 看这一屏」）；缺省按用户上传处理 */
  source?: 'user_upload' | 'clipboard' | 'screenshot' | 'browser_preview';
}

export interface TextAttachment {
  id: string;
  kind: 'text';
  name: string;
  mimeType: string;
  size: number;
  text: string;
}

/**
 * 非文本文件（docx / pdf / 压缩包 / 超大文本等）。
 *   - path：Electron 下由 preload 取到的本地绝对路径，主进程直接读盘；
 *   - dataBase64：无本地路径时的兜底（仅小文件）；
 *   - status：unsupported 表示当前环境无法获取内容，但附件仍会显示，不再静默消失。
 */
export interface FileAttachment {
  id: string;
  kind: 'file';
  name: string;
  mimeType: string;
  size: number;
  path?: string;
  dataBase64?: string;
  status: 'ready' | 'unsupported' | 'failed';
  reason?: string;
}

export type InputAttachment = ImageAttachment | TextAttachment | FileAttachment;

/** 发送给主进程的图片载荷（data 为纯 base64，不含 `data:` 前缀）。 */
export interface SendImageAttachment {
  kind: 'image';
  name: string;
  mimeType: string;
  data: string;
  /** 图片来源：browser_preview（让 Agent 看这一屏）落库时区分标注 */
  source?: 'user_upload' | 'clipboard' | 'screenshot' | 'browser_preview';
}

export type SendDocumentAttachment =
  | { kind: 'text'; name: string; mimeType: string; text: string; bytes: number }
  | { kind: 'file'; name: string; mimeType: string; bytes: number; path?: string; data?: string };

/** 文本附件读取上限：超过后不再在 renderer 里读全文，交给主进程按路径解析。 */
export const MAX_TEXT_READ_BYTES = 4 * 1024 * 1024;

/** 无路径时的 base64 兜底上限（再大就不适合走 IPC）。 */
export const MAX_INLINE_FILE_BYTES = 16 * 1024 * 1024;

export interface FileToAttachmentOptions {
  /** Electron preload 暴露的 webUtils.getPathForFile */
  getFilePath?: (file: File) => string;
}

let attachmentSeq = 0;

function nextAttachmentId(prefix: string): string {
  attachmentSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${attachmentSeq}`;
}

export function isImageAttachment(a: InputAttachment): a is ImageAttachment {
  return a.kind === 'image';
}

export function isTextAttachment(a: InputAttachment): a is TextAttachment {
  return a.kind === 'text';
}

export function isFileAttachment(a: InputAttachment): a is FileAttachment {
  return a.kind === 'file';
}

export function formatAttachmentBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 把一段粘贴文本包成文本附件（名称带序号，方便多段粘贴时区分）。 */
export function makePastedTextAttachment(text: string, index: number): TextAttachment {
  const n = index > 0 ? ` ${index}` : '';
  return {
    id: nextAttachmentId('paste'),
    kind: 'text',
    name: `粘贴文本${n}.txt`,
    mimeType: 'text/plain',
    size: text.length,
    text,
  };
}

const TEXT_EXT_RE =
  /\.(txt|md|markdown|json|jsonc|ya?ml|toml|csv|tsv|log|ini|conf|env|ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|c|cc|cpp|h|hpp|cs|rb|php|swift|css|scss|less|html|htm|xml|svg|sh|ps1|sql|diff|patch)$/i;

export function isTextLikeFile(file: { type?: string; name?: string }): boolean {
  const mime = file.type ?? '';
  if (mime.startsWith('image/')) return false;
  if (mime.startsWith('text/')) return true;
  if (mime === 'application/json' || mime === 'application/xml') return true;
  return typeof file.name === 'string' && TEXT_EXT_RE.test(file.name);
}

/** 从剪贴板事件里取出所有文件（图片 / 文本文件都能拿到）。 */
export function filesFromClipboardData(data: DataTransfer | null): File[] {
  if (!data) return [];
  const out: File[] = [];
  if (data.items && data.items.length > 0) {
    for (const item of Array.from(data.items)) {
      if (item.kind !== 'file') continue;
      const f = item.getAsFile();
      if (f) out.push(f);
    }
    return out;
  }
  if (data.files) out.push(...Array.from(data.files));
  return out;
}

function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'));
    reader.readAsDataURL(file);
  });
}

function loadImageElement(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('image decode failed'));
    img.src = dataUrl;
  });
}

/**
 * 压缩 dataURL 图片：长边超过 MAX_IMAGE_EDGE 或字节超过阈值时缩放并转 JPEG。
 *   - 非浏览器环境（单测 / node）直接返回原值；
 *   - 缩放 / 编码失败时返回原值（fail-open，不阻断用户发送）。
 */
export async function compressImageDataUrl(
  dataUrl: string,
  mimeType: string,
  originalBytes: number,
): Promise<{ dataUrl: string; mimeType: string; bytes: number }> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return { dataUrl, mimeType, bytes: originalBytes };
  }
  try {
    const img = await loadImageElement(dataUrl);
    const longEdge = Math.max(img.naturalWidth, img.naturalHeight);
    const needResize = longEdge > MAX_IMAGE_EDGE;
    const needReencode = originalBytes > MAX_IMAGE_BYTES;
    if (!needResize && !needReencode) {
      return { dataUrl, mimeType, bytes: originalBytes };
    }
    const scale = needResize ? MAX_IMAGE_EDGE / longEdge : 1;
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return { dataUrl, mimeType, bytes: originalBytes };
    // JPEG 无透明通道：先铺白底，避免 PNG 透明区域变黑。
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    const out = canvas.toDataURL('image/jpeg', 0.85);
    return { dataUrl: out, mimeType: 'image/jpeg', bytes: estimateDataUrlBytes(out) };
  } catch {
    return { dataUrl, mimeType, bytes: originalBytes };
  }
}

/** base64 dataURL 的近似字节数（含 padding，误差 < 2 字节）。 */
export function estimateDataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return 0;
  const b64 = dataUrl.slice(comma + 1);
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

/**
 * Electron 33 起 `File.path` 已移除，必须走 preload 暴露的 webUtils.getPathForFile。
 * 浏览器 / dev 环境没有该 API 时返回空串，由小文件 base64 兜底。
 */
export function getLocalFilePath(file: File): string {
  try {
    const api = (globalThis as { shanhai?: { getFilePath?: (f: File) => string } }).shanhai;
    return api?.getFilePath?.(file) ?? '';
  } catch {
    return '';
  }
}

function stripDataUrlPrefix(dataUrl: string): string {
  const comma = dataUrl.indexOf(',');
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
}

/** 二进制文件 → FileAttachment：优先路径；无路径时小文件走 base64 兜底。 */
async function makeFileAttachment(
  file: File,
  opts?: FileToAttachmentOptions,
): Promise<FileAttachment> {
  const name = file.name || '附件';
  const mimeType = file.type || 'application/octet-stream';
  const size = file.size;
  const path = (opts?.getFilePath?.(file) ?? getLocalFilePath(file)).trim();
  if (path.length > 0) {
    return {
      id: nextAttachmentId('file'),
      kind: 'file',
      name,
      mimeType,
      size,
      path,
      status: 'ready',
    };
  }
  if (size > MAX_INLINE_FILE_BYTES) {
    return {
      id: nextAttachmentId('file'),
      kind: 'file',
      name,
      mimeType,
      size,
      status: 'unsupported',
      reason: `文件 ${formatAttachmentBytes(size)}，当前环境无法获取本地路径，改用“复制到工作区”让 agent 用 shell/skill 处理`,
    };
  }
  try {
    const dataUrl = await readFileAsDataUrl(file);
    return {
      id: nextAttachmentId('file'),
      kind: 'file',
      name,
      mimeType,
      size,
      dataBase64: stripDataUrlPrefix(dataUrl),
      status: 'ready',
    };
  } catch (e) {
    return {
      id: nextAttachmentId('file'),
      kind: 'file',
      name,
      mimeType,
      size,
      status: 'failed',
      reason: `读取失败：${(e as Error).message}`,
    };
  }
}

/**
 * File → InputAttachment。任何文件都会产出一个可见附件：
 *   图片：读 dataURL，必要时压缩；
 *   文本类文件（≤4MB）：读全文；更大时走文件通道，由主进程解析；
 *   其它类型：走文件通道（docx/pdf 等由主进程 ingest）。
 */
export async function fileToAttachment(
  file: File,
  opts?: FileToAttachmentOptions,
): Promise<InputAttachment> {
  const mime = file.type || '';
  if (mime.startsWith('image/')) {
    const raw = await readFileAsDataUrl(file);
    const compressed = await compressImageDataUrl(raw, mime, file.size);
    return {
      id: nextAttachmentId('img'),
      kind: 'image',
      name: file.name || '粘贴的图片',
      mimeType: compressed.mimeType,
      size: compressed.bytes,
      dataUrl: compressed.dataUrl,
    };
  }
  if (isTextLikeFile(file) && file.size <= MAX_TEXT_READ_BYTES) {
    const text = await file.text();
    return {
      id: nextAttachmentId('text'),
      kind: 'text',
      name: file.name || '文本附件.txt',
      mimeType: mime || 'text/plain',
      size: text.length,
      text,
    };
  }
  return makeFileAttachment(file, opts);
}

/** 批量转换：单个失败返回带 failed 状态的附件，绝不静默丢弃。 */
export async function filesToAttachments(
  files: readonly File[],
  opts?: FileToAttachmentOptions,
): Promise<InputAttachment[]> {
  const out: InputAttachment[] = [];
  for (const f of files) {
    try {
      out.push(await fileToAttachment(f, opts));
    } catch (e) {
      out.push({
        id: nextAttachmentId('file'),
        kind: 'file',
        name: f.name || '附件',
        mimeType: f.type || 'application/octet-stream',
        size: f.size,
        status: 'failed',
        reason: `读取失败：${(e as Error).message}`,
      });
    }
  }
  return out;
}

/** 文本 / 文件附件 → IPC 载荷。unsupported/failed 的条目不会发送（由 UI 提示用户）。 */
export function toSendDocumentPayload(
  attachments: readonly InputAttachment[],
): SendDocumentAttachment[] {
  const out: SendDocumentAttachment[] = [];
  for (const a of attachments) {
    if (isTextAttachment(a)) {
      out.push({
        kind: 'text',
        name: a.name,
        mimeType: a.mimeType,
        text: a.text,
        bytes: a.size,
      });
      continue;
    }
    if (!isFileAttachment(a) || a.status !== 'ready') continue;
    out.push({
      kind: 'file',
      name: a.name,
      mimeType: a.mimeType,
      bytes: a.size,
      ...(a.path ? { path: a.path } : {}),
      ...(a.dataBase64 ? { data: a.dataBase64 } : {}),
    });
  }
  return out;
}

/**
 * 把文本附件内联进将发送给模型的文本。
 *   格式：
 *     【附件 1：notes.md】
 *     <<<
 *     ...全文...
 *     >>>
 *   图片不内联（走 attachments 的 image part）。
 */
export function composeTextWithAttachments(
  text: string,
  attachments: readonly InputAttachment[],
): string {
  const texts = attachments.filter(isTextAttachment);
  const body = text.trim();
  if (texts.length === 0) return body;
  const blocks = texts.map((a, i) => `【附件 ${i + 1}：${a.name}】\n<<<\n${a.text}\n>>>`);
  return [body, ...blocks].filter((s) => s.length > 0).join('\n\n');
}

/** 图片附件 → IPC 载荷（去掉 dataURL 前缀）。 */
export function toSendImagePayload(attachments: readonly InputAttachment[]): SendImageAttachment[] {
  const out: SendImageAttachment[] = [];
  for (const a of attachments) {
    if (!isImageAttachment(a)) continue;
    const comma = a.dataUrl.indexOf(',');
    const data = comma >= 0 ? a.dataUrl.slice(comma + 1) : a.dataUrl;
    if (data.length === 0) continue;
    out.push({
      kind: 'image',
      name: a.name,
      mimeType: a.mimeType,
      data,
      ...(a.source !== undefined ? { source: a.source } : {}),
    });
  }
  return out;
}

/**
 * 浏览器预览帧 → 图片附件（ADR-0092「让 Agent 看这一屏」）。
 *   frame.src 已是 data:image/jpeg;base64,... 直接复用；size 按 base64 长度估算。
 */
export function makeBrowserPreviewFrameAttachment(
  frame: { src: string; width: number; height: number },
  index = 0,
): ImageAttachment {
  const comma = frame.src.indexOf(',');
  const base64 = comma >= 0 ? frame.src.slice(comma + 1) : frame.src;
  return {
    id: nextAttachmentId('preview'),
    kind: 'image',
    name: index > 0 ? `浏览器画面 ${index + 1}.jpeg` : '浏览器画面.jpeg',
    mimeType: 'image/jpeg',
    // base64 字符数 × 0.75 ≈ 原始字节（估算，仅显示用）
    size: Math.round(base64.length * 0.75),
    dataUrl: frame.src,
    source: 'browser_preview',
  };
}
