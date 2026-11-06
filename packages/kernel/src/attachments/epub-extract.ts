/**
 * EPUB 文本抽取（无第三方依赖）：
 *   META-INF/container.xml → OPF → spine 顺序 → 每个 XHTML 章节转纯文本。
 *
 * 图片、CSS、字体不提取；章节数与总字符数有上限。
 */

import { AttachmentExtractError } from './attachment-error.ts';
import { extractHtmlTitle, htmlToText } from './html-text.ts';
import { dirnameOfZipPath, resolveZipPath } from './text-utils.ts';
import {
  findZipEntry,
  listZipEntries,
  readZipEntry,
  readZipText,
  type ZipEntryMeta,
} from './zip-reader.ts';

const MAX_CHAPTERS = 200;
const MAX_TOTAL_CHARS = 2_000_000;
const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|svg|tiff?)$/i;

export interface EpubExtraction {
  markdown: string;
  chapters: number;
  tables: number;
  media: number;
  truncated: boolean;
  warnings: string[];
}

interface OpfRef {
  id: string;
  href: string;
}

function readAttr(tag: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}="([^"]*)"`, 'i');
  return re.exec(tag)?.[1];
}

function collectText(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)));
}

function decodeAttr(value: string): string {
  return collectText(value)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseSpine(opfXml: string, opfPath: string): string[] {
  const manifest = new Map<string, OpfRef>();
  const itemRe = /<item\b[^>]*>/g;
  for (const m of opfXml.matchAll(itemRe)) {
    const tag = m[0];
    const id = readAttr(tag, 'id');
    const href = readAttr(tag, 'href');
    if (id && href) manifest.set(id, { id, href: decodeAttr(href) });
  }
  const baseDir = dirnameOfZipPath(opfPath);
  const out: string[] = [];
  const refRe = /<itemref\b[^>]*>/g;
  for (const m of opfXml.matchAll(refRe)) {
    const idref = readAttr(m[0], 'idref');
    if (!idref) continue;
    const item = manifest.get(idref);
    if (item) out.push(resolveZipPath(baseDir, item.href));
  }
  return out;
}

export function extractEpub(buf: Buffer, entries?: readonly ZipEntryMeta[]): EpubExtraction {
  const all = entries ?? listZipEntries(buf);
  const containerXml = readZipText(buf, all, 'META-INF/container.xml');
  let opfPath = '';
  if (containerXml) {
    const rootfile = /<rootfile\b[^>]*>/i.exec(containerXml)?.[0];
    const fullPath = rootfile ? readAttr(rootfile, 'full-path') : undefined;
    if (fullPath) opfPath = decodeAttr(fullPath).replace(/^\/+/, '');
  }
  if (!opfPath) {
    const fallback = all.find((e) => /\.opf$/i.test(e.name));
    if (fallback) opfPath = fallback.name;
  }

  let chapterPaths: string[] = [];
  if (opfPath) {
    const opfXml = readZipText(buf, all, opfPath);
    if (opfXml) chapterPaths = parseSpine(opfXml, opfPath);
  }
  if (chapterPaths.length === 0) {
    chapterPaths = all
      .filter((e) => /\.(xhtml|html|htm)$/i.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))
      .map((e) => e.name);
  }
  if (chapterPaths.length === 0) {
    throw new AttachmentExtractError('epub_structure_missing', 'EPUB 中找不到可读的章节文件');
  }

  const blocks: string[] = [];
  const warnings: string[] = [];
  let totalChars = 0;
  let truncated = false;

  for (const path of chapterPaths) {
    if (blocks.length >= MAX_CHAPTERS || totalChars >= MAX_TOTAL_CHARS) {
      truncated = true;
      break;
    }
    const entry = findZipEntry(all, path);
    if (!entry) continue;
    const html = readZipEntry(buf, entry).toString('utf8');
    const text = htmlToText(html);
    if (!text) continue;
    const title = extractHtmlTitle(html);
    totalChars += text.length;
    const heading = `## 第 ${blocks.length + 1} 章${title ? `：${title}` : ''}`;
    blocks.push(`${heading}\n\n${text}`);
  }

  if (blocks.length === 0) {
    throw new AttachmentExtractError('empty_document', 'EPUB 没有可提取的文字（可能是纯图片漫画）');
  }
  if (truncated) {
    warnings.push(
      `章节或总字数超过上限（${MAX_CHAPTERS} 章 / ${MAX_TOTAL_CHARS} 字），其余内容未包含`,
    );
  }
  const media = all.filter((e) => IMAGE_RE.test(e.name)).length;
  if (media > 0) warnings.push(`EPUB 内含 ${media} 张图片，未做 OCR/描述`);

  return {
    markdown: blocks.join('\n\n'),
    chapters: blocks.length,
    tables: 0,
    media,
    truncated,
    warnings,
  };
}
