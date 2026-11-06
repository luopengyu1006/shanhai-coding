/**
 * HTML → 纯文本（以及从 HTML 中取标题）。用于 .html/.htm 附件和 EPUB 章节。
 *
 * 不做 DOM 构建，只按块级标签换行 + 去标签 + 解实体；
 * 表格用制表符分隔，脚本/样式/注释全部丢弃。
 */

import { decodeXmlEntities, normalizeExtractedText } from './text-utils.ts';

export interface HtmlExtraction {
  text: string;
  title?: string;
}

export function extractHtmlTitle(html: string): string | undefined {
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  const h1 = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1];
  const raw = title ?? h1;
  if (!raw) return undefined;
  const stripped = decodeXmlEntities(raw.replace(/<[^>]+>/g, '')).trim();
  return stripped.length > 0 ? stripped.slice(0, 200) : undefined;
}

export function htmlToText(html: string): string {
  const body = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, '')
    .replace(/<template\b[\s\S]*?<\/template>/gi, '')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, '')
    .replace(/<head\b[\s\S]*?<\/head>/gi, '');
  const marked = body
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<hr\s*\/?>/gi, '\n\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(
      /<\/(p|div|section|article|header|footer|aside|blockquote|pre|table|ul|ol|dl)>/gi,
      '\n\n',
    )
    .replace(/<\/(h[1-6])>/gi, '\n\n')
    .replace(/<h([1-6])\b[^>]*>/gi, '\n\n')
    .replace(/<\/tr>/gi, '\n')
    .replace(/<\/(td|th)>/gi, '\t')
    .replace(/<[^>]+>/g, '');
  return normalizeExtractedText(decodeXmlEntities(marked));
}

export function extractHtmlDocument(html: string): HtmlExtraction {
  const text = htmlToText(html);
  const title = extractHtmlTitle(html);
  return title ? { text, title } : { text };
}
