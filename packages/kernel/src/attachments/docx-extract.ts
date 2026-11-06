/**
 * 无第三方依赖的 OOXML（docx）文本提取：
 *   - 从 word/document.xml 抽取正文 / 表格（制表符分隔）/ 段落
 *   - 登记 word/media/* 图片元数据（不做 OCR）
 *
 * 解析失败一律抛 AttachmentExtractError，调用方据此把附件标记为 unsupported，
 * 而不是静默丢弃。
 */

import { AttachmentExtractError } from './attachment-error.ts';
import { decodeXmlEntities } from './text-utils.ts';
import { listZipEntries, readZipEntry, type ZipEntryMeta } from './zip-reader.ts';

export interface DocxExtraction {
  text: string;
  paragraphs: number;
  tables: number;
  media: Array<{ name: string; bytes: number }>;
}

function xmlToPlainText(xml: string): string {
  const marked = xml
    .replace(/<w:instrText[^>]*>[\s\S]*?<\/w:instrText>/g, '')
    .replace(/<w:delText[^>]*>[\s\S]*?<\/w:delText>/g, '')
    .replace(/<w:tab\s*\/>/g, '\t')
    .replace(/<w:br[^>]*\/>/g, '\n')
    .replace(/<w:cr[^>]*\/>/g, '\n')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<\/w:p>/g, '\n\n')
    .replace(/<\/w:tbl>/g, '\n\n')
    .replace(/<[^>]+>/g, '');
  return decodeXmlEntities(marked)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \u00a0]+/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractDocx(buf: Buffer, entries?: readonly ZipEntryMeta[]): DocxExtraction {
  const all = entries ?? listZipEntries(buf);
  const documentEntry = all.find((e) => e.name === 'word/document.xml');
  if (!documentEntry) {
    if (all.some((e) => e.name === 'xl/workbook.xml')) {
      throw new AttachmentExtractError(
        'xlsx_unsupported',
        'Excel 表格暂未支持文本抽取，请转为 CSV/Markdown',
      );
    }
    if (all.some((e) => e.name === 'ppt/presentation.xml')) {
      throw new AttachmentExtractError(
        'pptx_unsupported',
        'PPT 暂未支持文本抽取，请导出为 PDF/文本',
      );
    }
    throw new AttachmentExtractError('docx_structure_missing', 'ZIP 容器中缺少 word/document.xml');
  }
  const xml = readZipEntry(buf, documentEntry).toString('utf8');
  const text = xmlToPlainText(xml);
  if (!text) {
    throw new AttachmentExtractError(
      'empty_document',
      '文档没有可提取的文字（可能是扫描件/纯图片）',
    );
  }
  const tables = (xml.match(/<w:tbl[\s>]/g) ?? []).length;
  const paragraphs = text.split('\n\n').filter((p) => p.trim().length > 0).length;
  const media = all
    .filter((e) => e.name.startsWith('word/media/'))
    .map((e) => ({ name: e.name.slice('word/media/'.length), bytes: e.uncompressedSize }));
  return { text, paragraphs, tables, media };
}

export interface MediaExtraction {
  name: string;
  bytes: number;
  data: Buffer;
}

/** 读取 docx 内嵌图片（单张 + 总量均有上限，失败时只跳过不回滚正文）。 */
export function extractDocxMedia(
  buf: Buffer,
  maxTotalBytes = 50 * 1024 * 1024,
): { media: MediaExtraction[]; skipped: string[] } {
  const entries = listZipEntries(buf);
  const out: MediaExtraction[] = [];
  const skipped: string[] = [];
  let total = 0;
  for (const entry of entries) {
    if (!entry.name.startsWith('word/media/')) continue;
    if (total + entry.uncompressedSize > maxTotalBytes) {
      skipped.push(entry.name);
      continue;
    }
    try {
      const data = readZipEntry(buf, entry);
      out.push({ name: entry.name.slice('word/media/'.length), bytes: data.length, data });
      total += data.length;
    } catch {
      skipped.push(entry.name);
    }
  }
  return { media: out, skipped };
}
