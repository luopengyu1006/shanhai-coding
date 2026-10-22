// ============================================================================
// lib/attachments.ts — 输入框附件（图片 / 文本）工具
//
//   设计目标（对应 SPEC §14.3 / PLAN M4-18-a）：
//     - 粘贴 / 拖拽 / 选择文件 → 统一成 InputAttachment；
//     - 图片超过 2MB 自动压缩（长边 ≤ 1568，JPEG 质量 0.85），避免 IPC / 上下文爆炸；
//     - 粘贴的纯文本超过 PASTE_TEXT_ATTACH_THRESHOLD 字 → 转成文本附件（不再塞进
//       textarea），发送时以带标题的分隔块拼进 user 文本，保证模型仍然读到全文；
//     - 发送时图片走 `SessionSendParams.attachments`（base64），文本附件已内联进 text。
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
}

export interface TextAttachment {
  id: string;
  kind: 'text';
  name: string;
  mimeType: string;
  size: number;
  text: string;
}

export type InputAttachment = ImageAttachment | TextAttachment;

/** 发送给主进程的图片载荷（data 为纯 base64，不含 `data:` 前缀）。 */
export interface SendImageAttachment {
  kind: 'image';
  name: string;
  mimeType: string;
  data: string;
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
 * File → InputAttachment。
 *   图片：读 dataURL，必要时压缩；
 *   文本类文件：读全文（保留原文件名）；
 *   其它类型：返回 null（调用方提示不支持）。
 */
export async function fileToAttachment(file: File): Promise<InputAttachment | null> {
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
  if (isTextLikeFile(file)) {
    const text = await file.text();
    return {
      id: nextAttachmentId('file'),
      kind: 'text',
      name: file.name || '文本附件.txt',
      mimeType: mime || 'text/plain',
      size: text.length,
      text,
    };
  }
  return null;
}

/** 批量转换：失败 / 不支持的条目静默跳过（返回成功项）。 */
export async function filesToAttachments(files: readonly File[]): Promise<InputAttachment[]> {
  const out: InputAttachment[] = [];
  for (const f of files) {
    try {
      const a = await fileToAttachment(f);
      if (a) out.push(a);
    } catch {
      // 单个文件读失败不影响其它附件
    }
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
    out.push({ kind: 'image', name: a.name, mimeType: a.mimeType, data });
  }
  return out;
}
