/**
 * 普通 ZIP 压缩包：安全解包 + 目录清单。
 *
 *   - 拒绝目录穿越（.. / 绝对路径），文件名按 Windows 非法字符清洗；
 *   - 跳过加密条目；单文件 / 总解压量 / 文件数均有上限；
 *   - 解包到附件目录下 extracted/，清单里给出绝对路径，模型可用 read_file 按需读。
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AttachmentExtractError } from './attachment-error.ts';
import { readZipEntry, type ZipEntryMeta } from './zip-reader.ts';

export const MAX_ARCHIVE_FILES = 500;
export const MAX_ARCHIVE_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_ARCHIVE_TOTAL_BYTES = 200 * 1024 * 1024;

const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|svg|tiff?)$/i;

export interface ZipArchiveExtraction {
  markdown: string;
  files: number;
  media: number;
  skipped: number;
  truncated: boolean;
  warnings: string[];
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** 清洗成可安全落盘的相对路径；含 `..` 或为空时返回 undefined。 */
export function safeArchivePath(name: string): string | undefined {
  const normalized = name.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = normalized.split('/').filter((s) => s.length > 0 && s !== '.');
  if (segments.length === 0 || segments.includes('..')) return undefined;
  const safe = segments.map((seg) => {
    let cleaned = '';
    for (const ch of seg) {
      const code = ch.codePointAt(0) ?? 0;
      cleaned += code < 0x20 || '<>:"|?*'.includes(ch) ? '_' : ch;
    }
    cleaned = cleaned.replace(/[. ]+$/g, '').trim();
    return cleaned.length > 0 ? cleaned : '_';
  });
  return safe.join('/');
}

export function extractZipArchive(
  buf: Buffer,
  entries: readonly ZipEntryMeta[],
  outDir: string,
): ZipArchiveExtraction {
  const files = entries.filter((e) => !e.name.endsWith('/'));
  if (files.length === 0) {
    throw new AttachmentExtractError('empty_archive', '压缩包是空的');
  }

  const warnings: string[] = [];
  const rows: string[] = [];
  const extracted: Array<{ relativePath: string; absolutePath: string; bytes: number }> = [];
  let skipped = 0;
  let truncated = false;
  let totalBytes = 0;

  for (const entry of files) {
    const relativePath = safeArchivePath(entry.name);
    if (!relativePath) {
      skipped += 1;
      rows.push(`| ${entry.name} | ${formatBytes(entry.uncompressedSize)} | 跳过：路径不安全 |`);
      continue;
    }
    if ((entry.flags & 0x1) !== 0) {
      skipped += 1;
      rows.push(`| ${relativePath} | ${formatBytes(entry.uncompressedSize)} | 跳过：已加密 |`);
      continue;
    }
    if (entry.uncompressedSize > MAX_ARCHIVE_FILE_BYTES) {
      skipped += 1;
      rows.push(
        `| ${relativePath} | ${formatBytes(entry.uncompressedSize)} | 跳过：超过单文件上限 ${formatBytes(MAX_ARCHIVE_FILE_BYTES)} |`,
      );
      continue;
    }
    if (
      extracted.length >= MAX_ARCHIVE_FILES ||
      totalBytes + entry.uncompressedSize > MAX_ARCHIVE_TOTAL_BYTES
    ) {
      truncated = true;
      continue;
    }
    try {
      const data = readZipEntry(buf, entry);
      totalBytes += data.length;
      const target = join(outDir, ...relativePath.split('/'));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, data);
      extracted.push({ relativePath, absolutePath: target, bytes: data.length });
      rows.push(`| ${relativePath} | ${formatBytes(data.length)} | 已解压 |`);
    } catch (e) {
      skipped += 1;
      rows.push(
        `| ${relativePath} | ${formatBytes(entry.uncompressedSize)} | 解压失败：${(e as Error).message} |`,
      );
    }
  }

  if (truncated) {
    warnings.push(
      `压缩包文件过多或总体积超过 ${formatBytes(MAX_ARCHIVE_TOTAL_BYTES)}，其余文件未解压`,
    );
  }
  if (skipped > 0) warnings.push(`${skipped} 个文件因加密/超限/路径不安全被跳过`);
  if (extracted.length === 0) {
    throw new AttachmentExtractError('archive_no_readable_entry', '压缩包里没有可解压的文件');
  }

  const lines = [
    `## 压缩包清单（共 ${files.length} 个文件）`,
    '',
    '| 文件 | 大小 | 状态 |',
    '| --- | --- | --- |',
    ...rows,
    '',
    '## 已解压位置',
    outDir,
    '',
    '解压后的文件可直接用 read_file 读取单个文件；不要一次性读取全部文件。',
  ];

  const media = extracted.filter((x) => IMAGE_RE.test(x.relativePath)).length;

  return {
    markdown: lines.join('\n'),
    files: extracted.length,
    media,
    skipped,
    truncated,
    warnings,
  };
}
