/**
 * 无第三方依赖的 ZIP 读取（OOXML / EPUB / 普通压缩包共用）：
 *   - 只解析中央目录，支持 store(0) / deflate(8)；
 *   - ZIP64 显式拒绝（文档不会这么大，拒绝比静默读错安全）；
 *   - 单条解压结果有上限，防 zip bomb。
 */

import { inflateRawSync } from 'node:zlib';
import { AttachmentExtractError } from './attachment-error.ts';

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

const MAX_ZIP_ENTRIES = 20_000;
export const MAX_ENTRY_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;

export interface ZipEntryMeta {
  name: string;
  /** 通用位标记：bit0 = 加密 */
  flags: number;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function findEocd(buf: Buffer): number {
  const min = Math.max(0, buf.length - 66_000);
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i;
  }
  return -1;
}

export function looksLikeZip(buf: Buffer): boolean {
  return buf.length >= 4 && buf.readUInt32LE(0) === LOCAL_SIG;
}

export function listZipEntries(buf: Buffer): ZipEntryMeta[] {
  const eocd = findEocd(buf);
  if (eocd < 0) throw new AttachmentExtractError('not_zip', '不是有效的 ZIP/OOXML 容器');
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const out: ZipEntryMeta[] = [];
  for (let i = 0; i < Math.min(count, MAX_ZIP_ENTRIES); i += 1) {
    if (offset + 46 > buf.length) break;
    if (buf.readUInt32LE(offset) !== CENTRAL_SIG) break;
    const flags = buf.readUInt16LE(offset + 8);
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      throw new AttachmentExtractError('zip64_unsupported', '暂不支持 ZIP64 文档');
    }
    const nameStart = offset + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > buf.length) break;
    out.push({
      name: buf.toString('utf8', nameStart, nameEnd),
      flags,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    offset = nameEnd + extraLen + commentLen;
  }
  return out;
}

export function readZipEntry(buf: Buffer, entry: ZipEntryMeta): Buffer {
  const off = entry.localHeaderOffset;
  if (off + 30 > buf.length || buf.readUInt32LE(off) !== LOCAL_SIG) {
    throw new AttachmentExtractError('zip_corrupt', `ZIP 条目头损坏：${entry.name}`);
  }
  const nameLen = buf.readUInt16LE(off + 26);
  const extraLen = buf.readUInt16LE(off + 28);
  const start = off + 30 + nameLen + extraLen;
  const end = start + entry.compressedSize;
  if (end > buf.length) {
    throw new AttachmentExtractError('zip_corrupt', `ZIP 条目越界：${entry.name}`);
  }
  const raw = buf.subarray(start, end);
  if (entry.method === 0) return Buffer.from(raw);
  if (entry.method === 8) {
    try {
      return inflateRawSync(raw, { maxOutputLength: MAX_ENTRY_UNCOMPRESSED_BYTES });
    } catch (e) {
      throw new AttachmentExtractError(
        'zip_inflate_failed',
        `ZIP 解压失败：${entry.name}（${(e as Error).message}）`,
      );
    }
  }
  throw new AttachmentExtractError(
    'zip_method_unsupported',
    `不支持的 ZIP 压缩方式：${entry.method}`,
  );
}

/** 在条目列表里按名称取条目（大小写不敏感，兼容部分工具写出的容器）。 */
export function findZipEntry(
  entries: readonly ZipEntryMeta[],
  name: string,
): ZipEntryMeta | undefined {
  const target = name.replace(/^\/+/, '').toLowerCase();
  return entries.find((e) => e.name.replace(/^\/+/, '').toLowerCase() === target);
}

/** 读取文本条目；不存在时返回 undefined。 */
export function readZipText(
  buf: Buffer,
  entries: readonly ZipEntryMeta[],
  name: string,
): string | undefined {
  const entry = findZipEntry(entries, name);
  return entry ? readZipEntry(buf, entry).toString('utf8') : undefined;
}
