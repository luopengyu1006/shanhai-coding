/**
 * 附件抽取的文本后处理：实体解码、空白归一化、Markdown 表格转义、
 * 合成目录（让 ArtifactStore 的 section map 对无标题长文也能给出可读章节）。
 */

export function decodeXmlEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function stripControlChars(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 8 || (code >= 14 && code <= 31)) continue;
    out += ch;
  }
  return out;
}

/** 归一化抽取文本：统一换行、去控制符、压缩空白。 */
export function normalizeExtractedText(text: string): string {
  return stripControlChars(text.replace(/\r\n?/g, '\n'))
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Markdown 表格单元格转义：竖线与换行会破坏表结构。 */
export function escapeMarkdownCell(value: string, maxChars = 200): string {
  const flat = value.replace(/\r\n?/g, '\n').replace(/\n+/g, ' ').replace(/\|/g, '\\|').trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars)}…` : flat;
}

/** 用 POSIX 语义解析相对路径（不依赖宿主 OS 的分隔符）。 */
export function resolveZipPath(baseDir: string, target: string): string {
  if (target.startsWith('/')) return target.replace(/^\/+/, '');
  const parts = `${baseDir}/${target}`.split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join('/');
}

export function dirnameOfZipPath(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx >= 0 ? path.slice(0, idx) : '';
}

/**
 * 给无标题的纯文本补合成目录，便于 ArtifactStore 的 section map 生成可读章节。
 * 80 行一个块是经验值：既能按块读，又不会把目录本身撑大。
 */
export function buildAttachmentMarkdown(name: string, text: string): string {
  const title = name.replace(/[#\n\r]/g, ' ').trim() || '附件';
  const lines = text.split('\n');
  const hasHeading = lines.some((l) => /^#{1,6}\s/.test(l));
  if (hasHeading || lines.length <= 400) return `# ${title}\n\n${text}`;
  const chunked: string[] = [];
  for (let i = 0; i < lines.length; i += 80) {
    chunked.push(`## 第 ${Math.floor(i / 80) + 1} 部分`);
    chunked.push(...lines.slice(i, i + 80));
    chunked.push('');
  }
  return `# ${title}\n\n${chunked.join('\n')}`;
}
