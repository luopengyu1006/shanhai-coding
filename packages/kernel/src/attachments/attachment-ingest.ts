/**
 * 附件 ingest：把用户输入的文件从「消息正文」里剥离出来。
 *
 *   renderer 只传元数据 / 路径 / 小文本
 *     → main 计算 sha256、原件落盘、按类型抽取
 *     → 正文写入 ArtifactStore（section map 可分段读）
 *     → 消息里只保留 AttachmentSummary + attachment_ref
 *
 * 约束：
 *   - 正文永远不进 user 消息文本；小文本按预算内联，大文本只给清单；
 *   - unsupported / failed 是一等结果，由上层显式提示并触发 ask_user；
 *   - 原始字节保留，便于换 extractor 版本后重抽。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import {
  type ArtifactId,
  type AttachmentStatus,
  type AttachmentSummary,
  asRunId,
  type Bytes,
  newToolCallId,
  type TokenCount,
} from '@shanhai/contracts';
import type { ArtifactStore } from '@shanhai/storage';
import { AttachmentExtractError } from './attachment-error.ts';
import { extractWordDoc } from './doc-extract.ts';
import { extractDocx, extractDocxMedia } from './docx-extract.ts';
import { extractEpub } from './epub-extract.ts';
import { extractHtmlDocument } from './html-text.ts';
import { buildAttachmentMarkdown } from './text-utils.ts';
import { extractXlsx } from './xlsx-extract.ts';
import { extractZipArchive } from './zip-archive.ts';
import {
  findZipEntry,
  listZipEntries,
  looksLikeZip,
  readZipText,
  type ZipEntryMeta,
} from './zip-reader.ts';

export const MAX_ATTACHMENTS_PER_MESSAGE = 8;
export const MAX_ATTACHMENT_BYTES = 200 * 1024 * 1024;
export const MAX_TEXT_ATTACHMENT_CHARS = 8 * 1024 * 1024;
export const MAX_INLINE_TOKENS_PER_ATTACHMENT = 4_000;
export const MAX_INLINE_TOKENS_TOTAL = 8_000;
// 2026-11-18：外部化附件不再内联任何正文（含「开头+结尾」节选）。
//   节选的假设是「头尾能覆盖答案」，但 190KB 表单一类的文件内容集中在中段，
//   首轮贴 21k 字符既看不到目标段，又多花约 6k tokens；模型仍要 artifact_read。
//   改为只给可执行元数据（id/别名/大小/tokens/章节数/读法），正文一律按需读取。
export const NEED_DECISION_TOKENS = 60_000;
export const NEED_DECISION_MEDIA = 20;
export const NEED_DECISION_TABLES = 50;
export const MAX_MANIFEST_SECTION_NAMES = 8;

const TEXT_EXT_RE =
  /\.(txt|md|markdown|mdx|json|jsonl|ndjson|yaml|yml|toml|csv|tsv|log|xml|html?|css|scss|less|js|jsx|mjs|cjs|ts|tsx|py|java|kt|go|rs|c|cc|cpp|h|hpp|sh|bash|zsh|ps1|rb|php|sql|ini|cfg|conf|properties|gradle|dockerfile|gitignore|env)$/i;
const TEXT_MIME_RE = /^(text\/|application\/(json|xml|x-yaml|x-ndjson|sql)|message\/)/i;

export interface AttachmentSource {
  name?: string;
  mimeType?: string;
  bytes?: number;
  /** 文本正文（renderer 已读取的小文本） */
  text?: string;
  /** 本地绝对路径（main 直接读盘） */
  path?: string;
  /** base64 兜底（无 path 时的小文件） */
  data?: string;
}

export interface IngestContext {
  sessionId: string;
  dataDir: string;
  artifacts: ArtifactStore;
}

export interface IngestedAttachment {
  summary: AttachmentSummary;
  /** 抽取后的 markdown 正文，仅本次请求内存使用，不持久化 */
  markdown?: string;
}

interface Extracted {
  markdown: string;
  kind: 'text' | 'document';
  mimeType: string;
  tables: number;
  media: Array<{ name: string; bytes: number }>;
  warnings: string[];
  paragraphs?: number;
}

function sanitizeName(name: string, fallback: string): string {
  const base = basename(name)
    .replace(/[^\w.\-()\u4e00-\u9fa5 ]+/g, '_')
    .trim();
  return (base || fallback).slice(0, 160);
}

function isTextLike(name: string, mimeType: string): boolean {
  return TEXT_EXT_RE.test(name) || TEXT_MIME_RE.test(mimeType);
}

function looksBinary(text: string): boolean {
  if (text.includes('\u0000')) return true;
  const sample = text.slice(0, 20_000);
  if (sample.length === 0) return false;
  let replacements = 0;
  for (const ch of sample) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0xfffd || (code < 0x09 && code !== 0) || (code > 0x0d && code < 0x20))
      replacements += 1;
  }
  return replacements / sample.length > 0.02;
}

function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

function resolveBytes(source: AttachmentSource): { raw: Buffer; name: string; mimeType: string } {
  const name = sanitizeName(
    source.name ?? (source.path ? basename(source.path) : ''),
    'attachment',
  );
  const mimeType = source.mimeType?.trim() || 'application/octet-stream';
  if (source.path) {
    if (!existsSync(source.path)) {
      throw new AttachmentExtractError('source_missing', `附件路径不存在：${source.path}`);
    }
    const size = statSync(source.path).size;
    if (size > MAX_ATTACHMENT_BYTES) {
      throw new AttachmentExtractError(
        'too_large',
        `附件 ${name} 为 ${Math.round(size / 1024 / 1024)}MB，超过 ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB 上限`,
      );
    }
    return { raw: readFileSync(source.path), name, mimeType };
  }
  if (typeof source.text === 'string') {
    if (source.text.length > MAX_TEXT_ATTACHMENT_CHARS) {
      throw new AttachmentExtractError(
        'too_large',
        `文本附件 ${name} 超过 ${MAX_TEXT_ATTACHMENT_CHARS} 字符上限`,
      );
    }
    return { raw: Buffer.from(source.text, 'utf8'), name, mimeType };
  }
  if (typeof source.data === 'string') {
    const raw = Buffer.from(source.data, 'base64');
    if (raw.length > MAX_ATTACHMENT_BYTES) {
      throw new AttachmentExtractError('too_large', `附件 ${name} 超过大小上限`);
    }
    return { raw, name, mimeType };
  }
  throw new AttachmentExtractError('source_empty', `附件 ${name} 没有可读取的内容`);
}

const HTML_EXT_RE = /\.(html?|xhtml|mhtml?)$/i;
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|tiff?)$/i;

function isHtmlLike(name: string, mimeType: string): boolean {
  return HTML_EXT_RE.test(name) || /^(text\/html|application\/xhtml\+xml)$/i.test(mimeType);
}

function extractPlainText(name: string, body: string): Extracted {
  if (looksBinary(body)) {
    throw new AttachmentExtractError(
      'binary_text',
      `${name} 看起来是二进制文件，但不是可识别的文档格式`,
    );
  }
  return {
    markdown: buildAttachmentMarkdown(name, body),
    kind: 'text',
    mimeType: 'text/plain',
    tables: 0,
    media: [],
    warnings: [],
  };
}

function extractDocxAttachment(
  raw: Buffer,
  name: string,
  dir: string,
  entries: readonly ZipEntryMeta[],
): Extracted {
  const docx = extractDocx(raw, entries);
  const mediaDir = join(dir, 'media');
  const warnings: string[] = [];
  if (docx.media.length > 0) {
    warnings.push(`文档内含 ${docx.media.length} 张图片，当前仅登记未转文字`);
    try {
      const extracted = extractDocxMedia(raw);
      ensureDir(mediaDir);
      for (const item of extracted.media) {
        writeFileSync(join(mediaDir, sanitizeName(item.name, 'image')), item.data);
      }
      if (extracted.skipped.length > 0) {
        warnings.push(`${extracted.skipped.length} 张图片超过抽取上限，未落盘`);
      }
    } catch {
      warnings.push('图片落盘失败，仅保留登记信息');
    }
  }
  warnings.push('仅抽取正文与表格；页眉页脚、批注、修订记录可能未包含');
  return {
    markdown: buildAttachmentMarkdown(name, docx.text),
    kind: 'document',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    tables: docx.tables,
    media: docx.media,
    warnings,
    ...(docx.paragraphs !== undefined ? { paragraphs: docx.paragraphs } : {}),
  };
}

function extractZipLike(raw: Buffer, name: string, dir: string): Extracted {
  const entries = listZipEntries(raw);
  const mimetype = readZipText(raw, entries, 'mimetype')?.trim().toLowerCase() ?? '';

  if (findZipEntry(entries, 'word/document.xml')) {
    return extractDocxAttachment(raw, name, dir, entries);
  }
  if (findZipEntry(entries, 'xl/workbook.xml')) {
    const xlsx = extractXlsx(raw, entries);
    return {
      markdown: buildAttachmentMarkdown(name, xlsx.markdown),
      kind: 'document',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      tables: xlsx.tables,
      media: [],
      warnings: xlsx.warnings,
    };
  }
  if (findZipEntry(entries, 'ppt/presentation.xml')) {
    throw new AttachmentExtractError('pptx_unsupported', 'PPT 暂未支持文本抽取，请导出为 PDF/文本');
  }
  if (mimetype.startsWith('application/vnd.oasis.opendocument')) {
    throw new AttachmentExtractError(
      'odf_unsupported',
      'OpenDocument（odt/ods/odp）暂未支持，请另存为 docx/xlsx',
    );
  }
  if (mimetype === 'application/epub+zip' || findZipEntry(entries, 'META-INF/container.xml')) {
    const epub = extractEpub(raw, entries);
    const media = entries
      .filter((e) => IMAGE_EXT_RE.test(e.name))
      .map((e) => ({ name: e.name, bytes: e.uncompressedSize }));
    return {
      markdown: buildAttachmentMarkdown(name, epub.markdown),
      kind: 'document',
      mimeType: 'application/epub+zip',
      tables: epub.tables,
      media,
      warnings: epub.warnings,
    };
  }

  const archive = extractZipArchive(raw, entries, join(dir, 'extracted'));
  const media = entries
    .filter((e) => IMAGE_EXT_RE.test(e.name))
    .map((e) => ({ name: e.name, bytes: e.uncompressedSize }));
  return {
    markdown: buildAttachmentMarkdown(name, archive.markdown),
    kind: 'document',
    mimeType: 'application/zip',
    tables: 0,
    media,
    warnings: archive.warnings,
  };
}

function extract(
  source: AttachmentSource,
  resolved: { raw: Buffer; name: string; mimeType: string },
  dir: string,
): Extracted {
  const { raw, name, mimeType } = resolved;

  if (isHtmlLike(name, mimeType)) {
    const doc = extractHtmlDocument(
      typeof source.text === 'string' ? source.text : raw.toString('utf8'),
    );
    if (!doc.text) {
      throw new AttachmentExtractError('empty_document', `${name} 没有可提取的文字`);
    }
    return {
      markdown: buildAttachmentMarkdown(name, doc.text),
      kind: 'document',
      mimeType: 'text/html',
      tables: 0,
      media: [],
      warnings: ['HTML 已转为纯文本：脚本、样式与交互内容已丢弃'],
    };
  }

  if (typeof source.text === 'string') return extractPlainText(name, source.text);

  if (isTextLike(name, mimeType)) return extractPlainText(name, raw.toString('utf8'));

  if (looksLikeZip(raw)) return extractZipLike(raw, name, dir);

  if (raw.length >= 5 && raw.subarray(0, 5).toString('latin1') === '%PDF-') {
    throw new AttachmentExtractError(
      'pdf_unsupported',
      'PDF 暂未支持文本抽取，请先转换为文本/Markdown 再上传',
    );
  }
  if (raw.length >= 8 && raw.readUInt32BE(0) === 0xd0cf11e0) {
    const doc = extractWordDoc(raw);
    return {
      markdown: buildAttachmentMarkdown(name, doc.text),
      kind: 'document',
      mimeType: 'application/msword',
      tables: doc.tables,
      media: [],
      warnings: doc.warnings,
    };
  }
  throw new AttachmentExtractError(
    'unknown_format',
    `${name} 暂无法识别，可直接把原件交给工作区/skill 处理`,
  );
}

function fileExtension(name: string): string {
  const ext = extname(name).toLowerCase();
  return ext && ext.length <= 12 ? ext : '.bin';
}

function decisionReasons(summary: AttachmentSummary, tables: number): string[] {
  const reasons: string[] = [];
  if (summary.status === 'unsupported' || summary.status === 'failed') {
    reasons.push(summary.error?.message ?? '附件无法解析');
  } else {
    if ((summary.tokens ?? 0) > NEED_DECISION_TOKENS) {
      reasons.push(`正文约 ${summary.tokens} tokens，超过自动内联阈值`);
    }
    if ((summary.media ?? 0) > NEED_DECISION_MEDIA) {
      reasons.push(`含 ${summary.media} 张图片，未做 OCR`);
    }
    if (tables > NEED_DECISION_TABLES) {
      reasons.push(`含 ${tables} 个表格，可能影响提取质量`);
    }
  }
  return reasons;
}

/**
 * ingest 单个附件。失败不抛给上层（除非路径/来源不可读），统一返回 failed/unsupported 摘要。
 */
export async function ingestAttachment(
  source: AttachmentSource,
  ctx: IngestContext,
): Promise<IngestedAttachment> {
  let resolved: { raw: Buffer; name: string; mimeType: string };
  try {
    resolved = resolveBytes(source);
  } catch (e) {
    const err = e as AttachmentExtractError;
    return {
      summary: {
        attachmentId: `invalid:${sanitizeName(source.name ?? '', 'attachment')}`,
        name: sanitizeName(source.name ?? '', 'attachment'),
        kind: 'file',
        mimeType: source.mimeType ?? 'application/octet-stream',
        bytes: (source.bytes ?? 0) as Bytes,
        status: 'failed',
        needsDecision: true,
        error: { code: err.code ?? 'source_unreadable', message: err.message },
      },
    };
  }

  const sha = createHash('sha256').update(resolved.raw).digest('hex');
  const attachmentId = sha.slice(0, 16);
  const dir = join(ctx.dataDir, 'attachments', ctx.sessionId, attachmentId);
  const originalPath = join(dir, `original${fileExtension(resolved.name)}`);
  try {
    ensureDir(dir);
    if (!existsSync(originalPath)) writeFileSync(originalPath, resolved.raw);
  } catch (e) {
    // 原件落盘失败不影响解析，但要在 warning 里可见
    const warning = `原件落盘失败：${(e as Error).message}`;
    const summaryBase = {
      attachmentId,
      name: resolved.name,
      kind: 'file' as const,
      mimeType: resolved.mimeType,
      bytes: resolved.raw.length as Bytes,
      status: 'failed' as AttachmentStatus,
      needsDecision: true,
      originalPath,
      warnings: [warning],
      error: { code: 'store_original_failed', message: warning },
    };
    return { summary: summaryBase };
  }

  let extracted: Extracted;
  try {
    extracted = extract(source, resolved, dir);
  } catch (e) {
    const err = e as AttachmentExtractError;
    const code = err.code ?? 'extract_failed';
    const message = err.message || '附件解析失败';
    return {
      summary: {
        attachmentId,
        name: resolved.name,
        kind: 'file',
        mimeType: resolved.mimeType,
        bytes: resolved.raw.length as Bytes,
        status: 'unsupported',
        needsDecision: true,
        originalPath,
        warnings: [`${message}；原件已保留，可改用工作区/shell/skill 处理`],
        error: { code, message },
      },
    };
  }

  let artifactId: string | undefined;
  let artifactAlias: string | undefined;
  let tokens: number | undefined;
  let sections: number | undefined;
  let sectionNames: string[] | undefined;
  const warnings = [...extracted.warnings];

  try {
    const put = await ctx.artifacts.put(
      {
        sessionId: ctx.sessionId,
        runId: asRunId(`attachment:${attachmentId}`),
        toolCallId: newToolCallId(),
        toolName: 'attachment',
        content: extracted.markdown,
        mimeType: 'text/plain',
      },
      { kind: 'markdown', path: resolved.name, source: 'attachment', state: 'ok' },
    );
    artifactId = put.meta.artifactId;
    artifactAlias = put.meta.alias;
    tokens = put.meta.tokens;
    sections = put.meta.sections.length;
    sectionNames = put.meta.sections.map((s) => s.name).slice(0, MAX_MANIFEST_SECTION_NAMES);
  } catch (e) {
    warnings.push(`正文外置失败：${(e as Error).message}`);
  }

  const summary: AttachmentSummary = {
    attachmentId,
    name: resolved.name,
    kind: extracted.kind,
    mimeType: extracted.mimeType,
    bytes: resolved.raw.length as Bytes,
    status: 'ready',
    ...(artifactId ? { artifactId: artifactId as unknown as ArtifactId } : {}),
    ...(artifactAlias ? { artifactAlias } : {}),
    ...(tokens !== undefined ? { tokens: tokens as TokenCount } : {}),
    ...(sections !== undefined ? { sections } : {}),
    ...(sectionNames ? { sectionNames } : {}),
    media: extracted.media.length,
    tables: extracted.tables,
    originalPath,
    ...(warnings.length > 0 ? { warnings } : {}),
  };

  const reasons = decisionReasons(summary, extracted.tables);
  if (reasons.length > 0) {
    summary.status = 'needs_decision';
    summary.needsDecision = true;
    summary.warnings = [...(summary.warnings ?? []), ...reasons];
  }
  if (!artifactId) {
    summary.status = summary.status === 'ready' ? 'failed' : summary.status;
    summary.needsDecision = true;
    summary.error = { code: 'artifact_unavailable', message: '正文未能外置，模型无法按段读取' };
  }

  return { summary, markdown: extracted.markdown };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

function manifestLine(summary: AttachmentSummary, index: number): string {
  const meta = [
    `${index + 1}. ${summary.name}`,
    summary.kind,
    formatBytes(summary.bytes),
    `状态 ${summary.status}`,
    summary.tokens !== undefined ? `正文 ${summary.tokens} tokens` : '正文未抽取',
    summary.sections !== undefined ? `${summary.sections} 个章节` : undefined,
    summary.tables ? `${summary.tables} 个表格` : undefined,
    summary.media ? `${summary.media} 张图片（已登记）` : undefined,
  ]
    .filter(Boolean)
    .join(' ｜ ');
  const lines = [meta];
  if (summary.artifactAlias || summary.artifactId) {
    const ref = summary.artifactAlias ?? summary.artifactId;
    lines.push(
      // 2026-11-18：正文不再内联到 prompt —— 先 stat 定位章节与行号，再按 section 读；
      //   直接 whole 会按单次 32k 字符上限截断，等于换个方式盲读。
      `   读取：先 artifact_stat {"artifactId":"${ref}"} 看章节与行号，` +
        `再 artifact_read {"artifactId":"${ref}","section":"…"} 只读相关段；` +
        `确实要全文才用 {"artifactId":"${ref}","whole":true}`,
    );
    lines.push(
      `   注意：${ref} 不是文件路径，read_file / grep / glob / run_command 都读不到它；不要用 limit 逐段碎片式读`,
    );
  }
  if (summary.sectionNames && summary.sectionNames.length > 0) {
    lines.push(
      `   目录：${summary.sectionNames.join(' / ')}${summary.sections && summary.sections > summary.sectionNames.length ? ' / …' : ''}`,
    );
  }
  if (summary.warnings && summary.warnings.length > 0) {
    lines.push(`   提示：${summary.warnings.slice(0, 3).join('；')}`);
  }
  return lines.join('\n');
}

export interface AttachmentPromptInput {
  userText: string;
  attachments: IngestedAttachment[];
}

export interface AttachmentPromptResult {
  promptText: string;
  inlineAttachmentIds: string[];
}

/**
 * 组装模型可见的用户消息：用户原文 + 附件清单（小文本按预算内联）。
 * 任何情况下都不会把大正文整段塞进 prompt。
 */
export function buildAttachmentPrompt(input: AttachmentPromptInput): AttachmentPromptResult {
  if (input.attachments.length === 0) {
    return { promptText: input.userText, inlineAttachmentIds: [] };
  }
  const blocks: string[] = [];
  const inlineIds: string[] = [];
  let remainingInline = MAX_INLINE_TOKENS_TOTAL;
  const needsDecision: AttachmentSummary[] = [];

  input.attachments.forEach((item, index) => {
    const s = item.summary;
    if (s.needsDecision) needsDecision.push(s);
    const canInline =
      item.markdown !== undefined &&
      (s.tokens ?? Number.MAX_SAFE_INTEGER) <= MAX_INLINE_TOKENS_PER_ATTACHMENT &&
      (s.tokens ?? Number.MAX_SAFE_INTEGER) <= remainingInline &&
      s.status === 'ready';
    if (canInline && item.markdown !== undefined) {
      remainingInline -= s.tokens ?? 0;
      inlineIds.push(s.attachmentId);
      blocks.push(
        `【附件 ${index + 1}：${s.name}（小文本，已内联 ${s.tokens ?? 0} tokens）】\n<<<\n${item.markdown}\n>>>`,
      );
      return;
    }
    // 外部化附件：只给清单（可执行元数据），正文一律由 artifact_stat / artifact_read 按需读取。
    blocks.push(`【附件清单 ${index + 1}】\n${manifestLine(s, index)}`);
  });

  const head =
    input.userText.trim().length > 0 ? input.userText : '（用户只发送了附件，没有文字说明）';
  const decisionBlock =
    needsDecision.length > 0
      ? [
          '【需要先向用户确认】',
          '以下附件在读取正文前，必须先调用 ask_user 询问处理方式；不要先读正文再问，也不要自行假设用户要全文：',
          needsDecision
            .map(
              (s, i) =>
                `  ${i + 1}. ${s.name}：${(s.warnings ?? [s.error?.message ?? '需要确认']).join('；')}`,
            )
            .join('\n'),
          '可选问题示例：这份附件较大/无法直接解析，希望怎么处理？选项：先给摘要 / 只读指定章节 / 只提取表格 / 把原件转换后再处理 / 取消。',
        ].join('\n')
      : '';

  const rules = [
    '【附件使用规则】',
    '1. 只根据清单和实际读取到的内容作答，不要臆测附件内容。',
    '2. 读附件正文的**唯一**工具是 artifact_read（artifactId 支持短别名 a1/a2）；先 artifact_stat 看章节与行号，再按 section 只读相关段；确实要全文再用 whole 或 offset+limit 分页。一次读取不要超过 20k tokens。',
    '3. 粘贴/上传的附件**只存在于 artifact 存储，不在磁盘上**：清单里的 id 和文件名都不是文件系统路径——不要用 read_file / grep / glob / list_dir / run_command 去读或找附件；也不要去工作区碰巧同名的旧文件——它们与本次附件无关。',
    '4. 图片仅登记、未转文字；需要看图或 OCR 时先问用户。',
    '5. 状态 unsupported/failed 的附件不要用 read_file 直接读（会得到乱码），先 ask_user。',
    '6. 已经内联的小文本可直接使用，不需要再调 artifact_read。',
  ].join('\n');

  const promptText = [
    head,
    '',
    '【附件清单】',
    ...blocks,
    ...(decisionBlock ? ['', decisionBlock] : []),
    '',
    rules,
  ].join('\n');
  return { promptText, inlineAttachmentIds: inlineIds };
}
