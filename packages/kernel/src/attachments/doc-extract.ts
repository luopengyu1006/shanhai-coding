/**
 * 旧版 Word（.doc，Word 97-2003 二进制）文本抽取，无第三方依赖：
 *   1) 解析 OLE/CFB 复合文档（FAT / 目录 / mini stream）
 *   2) 从 WordDocument 的 FIB 找到 CLX（piece table）
 *   3) 按 piece 拼接正文（compressed=cp1252 / uncompressed=UTF-16LE）
 *   4) 去掉域代码（0x13…0x15），把段落标记/单元格标记还原成换行/制表符
 *
 * 限制：只提取正文文字；图片、页眉页脚、批注、修订记录、复杂表格结构不保留。
 * Word 6/95 等更老的 nFib 走 fcMin/fcMac 兜底，可能夹杂少量控制符。
 */

import { AttachmentExtractError } from './attachment-error.ts';
import { normalizeExtractedText } from './text-utils.ts';

const CFB_SIGNATURE = 0xd0cf11e0;
const END_OF_CHAIN = 0xfffffffe;
const FREE_SECTOR = 0xffffffff;
const MAX_DIR_ENTRIES = 4096;

export interface DocExtraction {
  text: string;
  tables: number;
  warnings: string[];
}

interface CfbEntry {
  name: string;
  type: number;
  start: number;
  size: number;
}

interface CfbView {
  streams: Map<string, Buffer>;
  warnings: string[];
}

function readCfb(buf: Buffer): CfbView {
  if (buf.length < 512 || buf.readUInt32BE(0) !== CFB_SIGNATURE) {
    throw new AttachmentExtractError('not_cfb', '不是有效的 OLE/CFB 复合文档');
  }
  const sectorShift = buf.readUInt16LE(0x1e);
  const miniSectorShift = buf.readUInt16LE(0x20);
  if (sectorShift < 9 || sectorShift > 12 || miniSectorShift < 4 || miniSectorShift > 8) {
    throw new AttachmentExtractError('cfb_corrupt', 'CFB 头部扇区参数异常');
  }
  const sectorSize = 1 << sectorShift;
  const miniSectorSize = 1 << miniSectorShift;
  const numFatSectors = buf.readUInt32LE(0x2c);
  const firstDirSector = buf.readUInt32LE(0x30);
  const miniStreamCutoff = buf.readUInt32LE(0x38);
  const firstMiniFat = buf.readUInt32LE(0x3c);
  const numMiniFat = buf.readUInt32LE(0x40);
  const firstDifat = buf.readUInt32LE(0x44);
  const numDifat = buf.readUInt32LE(0x48);
  const maxSectors = Math.ceil(buf.length / sectorSize);

  const sectorOffset = (sid: number): number => (sid + 1) * sectorSize;
  const readSector = (sid: number): Buffer => {
    const off = sectorOffset(sid);
    if (sid < 0 || off >= buf.length) {
      throw new AttachmentExtractError('cfb_corrupt', `CFB 扇区越界：${sid}`);
    }
    return buf.subarray(off, Math.min(off + sectorSize, buf.length));
  };

  const fatSectorIds: number[] = [];
  for (let i = 0; i < 109; i += 1) {
    const sid = buf.readUInt32LE(0x4c + i * 4);
    if (sid === FREE_SECTOR || sid === END_OF_CHAIN) break;
    fatSectorIds.push(sid);
  }
  let difatSid = firstDifat;
  for (let i = 0; i < numDifat && difatSid !== END_OF_CHAIN && difatSid !== FREE_SECTOR; i += 1) {
    const sector = readSector(difatSid);
    const perSector = sectorSize / 4 - 1;
    for (let j = 0; j < perSector; j += 1) {
      const sid = sector.readUInt32LE(j * 4);
      if (sid === FREE_SECTOR || sid === END_OF_CHAIN) continue;
      fatSectorIds.push(sid);
    }
    difatSid = sector.readUInt32LE(sectorSize - 4);
  }
  if (fatSectorIds.length === 0 || fatSectorIds.length > numFatSectors + 1) {
    throw new AttachmentExtractError('cfb_corrupt', 'CFB FAT 扇区列表异常');
  }

  const fat: number[] = [];
  for (const sid of fatSectorIds) {
    const sector = readSector(sid);
    for (let off = 0; off + 4 <= sector.length; off += 4) fat.push(sector.readUInt32LE(off));
  }

  const readChain = (start: number, limitBytes: number): Buffer => {
    const chunks: Buffer[] = [];
    let sid = start;
    let guard = 0;
    let total = 0;
    while (
      sid !== END_OF_CHAIN &&
      sid !== FREE_SECTOR &&
      sid < maxSectors &&
      guard < maxSectors &&
      total < limitBytes
    ) {
      const chunk = readSector(sid);
      chunks.push(chunk);
      total += chunk.length;
      guard += 1;
      const next = fat[sid];
      if (next === undefined) break;
      sid = next;
    }
    return Buffer.concat(chunks).subarray(0, limitBytes);
  };

  const dirBuffer = readChain(firstDirSector, buf.length);
  const entries: CfbEntry[] = [];
  const count = Math.min(Math.floor(dirBuffer.length / 128), MAX_DIR_ENTRIES);
  for (let i = 0; i < count; i += 1) {
    const off = i * 128;
    const nameLen = dirBuffer.readUInt16LE(off + 0x40);
    const type = dirBuffer.readUInt8(off + 0x42);
    if (type === 0) continue;
    const safeLen = Math.max(0, Math.min(64, nameLen - 2));
    const name = dirBuffer.toString('utf16le', off, off + safeLen);
    const start = dirBuffer.readUInt32LE(off + 0x74);
    const sizeRaw = dirBuffer.readBigUInt64LE(off + 0x78);
    const size = sizeRaw > BigInt(buf.length) ? buf.length : Number(sizeRaw);
    entries.push({ name, type, start, size });
  }

  const root = entries.find((e) => e.type === 5);
  const miniStream =
    root && root.size > 0 && root.start !== END_OF_CHAIN
      ? readChain(root.start, root.size)
      : Buffer.alloc(0);

  const miniFat: number[] = [];
  if (numMiniFat > 0 && firstMiniFat !== END_OF_CHAIN) {
    const miniFatBuf = readChain(firstMiniFat, numMiniFat * sectorSize);
    for (let off = 0; off + 4 <= miniFatBuf.length; off += 4) {
      miniFat.push(miniFatBuf.readUInt32LE(off));
    }
  }

  const readMiniChain = (start: number, size: number): Buffer => {
    const chunks: Buffer[] = [];
    let sid = start;
    let guard = 0;
    let total = 0;
    while (sid !== END_OF_CHAIN && sid !== FREE_SECTOR && guard < miniFat.length + 1) {
      const off = sid * miniSectorSize;
      if (off + miniSectorSize > miniStream.length) break;
      const chunk = miniStream.subarray(off, off + miniSectorSize);
      chunks.push(chunk);
      total += chunk.length;
      if (total >= size) break;
      guard += 1;
      const next = miniFat[sid];
      if (next === undefined) break;
      sid = next;
    }
    return Buffer.concat(chunks).subarray(0, size);
  };

  const streams = new Map<string, Buffer>();
  const warnings: string[] = [];
  for (const entry of entries) {
    if (entry.type !== 2 || entry.size <= 0) continue;
    try {
      const data =
        entry.size < miniStreamCutoff
          ? readMiniChain(entry.start, entry.size)
          : readChain(entry.start, entry.size);
      streams.set(entry.name, data);
    } catch (e) {
      warnings.push(`读取 ${entry.name} 失败：${(e as Error).message}`);
    }
  }
  return { streams, warnings };
}

/** 去掉域代码：0x13 开始指令、0x14 分隔、0x15 结束；保留域结果。 */
function stripWordControlChars(text: string): string {
  let out = '';
  let fieldState = 0;
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code === 0x13) {
      fieldState = 1;
      continue;
    }
    if (code === 0x14) {
      fieldState = 2;
      continue;
    }
    if (code === 0x15) {
      fieldState = 0;
      continue;
    }
    if (fieldState === 1) continue;
    if (code === 0x0d) {
      out += '\n';
      continue;
    }
    if (code === 0x07) {
      out += '\t';
      continue;
    }
    if (code === 0x0b || code === 0x0c) {
      out += '\n';
      continue;
    }
    if (code === 0x1e) {
      out += '-';
      continue;
    }
    if (code === 0x1f) continue;
    if (code < 0x20 && code !== 0x09 && code !== 0x0a) continue;
    out += ch;
  }
  return out;
}

interface WordPiece {
  cpStart: number;
  cpEnd: number;
  fc: number;
  compressed: boolean;
}

function parseClx(textStream: Buffer, fcClx: number, lcbClx: number): WordPiece[] {
  if (lcbClx <= 0 || fcClx + lcbClx > textStream.length) {
    throw new AttachmentExtractError('doc_clx_invalid', 'Word 文档的分片表越界');
  }
  let pos = fcClx;
  const end = fcClx + lcbClx;
  while (pos < end) {
    const kind = textStream[pos];
    if (kind === 1) {
      if (pos + 3 > end) break;
      const cb = textStream.readUInt16LE(pos + 1);
      pos += 3 + cb;
      continue;
    }
    if (kind !== 2) break;
    if (pos + 5 > end) break;
    const lcb = textStream.readUInt32LE(pos + 1);
    const plcStart = pos + 5;
    if (plcStart + lcb > end || lcb < 4) break;
    const pieces = (lcb - 4) / 12;
    if (!Number.isInteger(pieces) || pieces <= 0 || pieces > 100_000) {
      throw new AttachmentExtractError('doc_clx_invalid', 'Word 文档的分片表长度异常');
    }
    const out: WordPiece[] = [];
    const cpBase = plcStart;
    const pcdBase = plcStart + 4 * (pieces + 1);
    for (let i = 0; i < pieces; i += 1) {
      const cpStart = textStream.readUInt32LE(cpBase + i * 4);
      const cpEnd = textStream.readUInt32LE(cpBase + (i + 1) * 4);
      const fcRaw = textStream.readUInt32LE(pcdBase + i * 8 + 2);
      const compressed = (fcRaw & 0x40000000) !== 0;
      const fc = (fcRaw & 0x3fffffff) >>> (compressed ? 1 : 0);
      out.push({ cpStart, cpEnd, fc, compressed });
    }
    return out;
  }
  throw new AttachmentExtractError('doc_clx_invalid', '在 Word 文档中找不到有效的分片表');
}

/** 从 WordDocument / 0Table 流提取正文（导出便于单测直接构造 FIB 校验）。 */
export function extractWordText(
  word: Buffer,
  tableStream: Buffer | undefined,
): { text: string; warnings: string[] } {
  if (word.length < 0x200 || word.readUInt16LE(0) !== 0xa5ec) {
    throw new AttachmentExtractError('doc_fib_invalid', 'Word 文档头（FIB）无效');
  }
  const nFib = word.readUInt16LE(2);
  const warnings: string[] = [];
  if (nFib >= 0x00c1 && tableStream) {
    const fcClx = word.readUInt32LE(0x01a2);
    const lcbClx = word.readUInt32LE(0x01a6);
    try {
      const pieces = parseClx(tableStream, fcClx, lcbClx);
      let raw = '';
      for (const piece of pieces) {
        if (piece.cpEnd <= piece.cpStart) continue;
        const chars = piece.cpEnd - piece.cpStart;
        if (piece.compressed) {
          const slice = word.subarray(piece.fc, Math.min(piece.fc + chars, word.length));
          raw += slice.toString('latin1');
        } else {
          const endOffset = Math.min(piece.fc + chars * 2, word.length);
          raw += word.toString('utf16le', piece.fc, endOffset);
        }
      }
      const text = normalizeExtractedText(stripWordControlChars(raw));
      if (text) {
        warnings.push('旧版 .doc 仅提取正文文字：表格结构、图片、页眉页脚、批注可能缺失');
        return { text, warnings };
      }
    } catch (e) {
      warnings.push(`分片表解析失败，改用正文区间兜底：${(e as Error).message}`);
    }
  }
  // 兜底：fcMin / fcMac 之间的正文（Word 6/95 或分片表损坏时）
  const fcMin = word.readUInt32LE(0x18);
  const fcMac = word.readUInt32LE(0x1c);
  if (fcMac > fcMin && fcMac <= word.length) {
    const text = normalizeExtractedText(
      stripWordControlChars(word.toString('utf16le', fcMin, fcMac)),
    );
    if (text) {
      warnings.push('旧版 .doc 使用兜底方式提取，格式与顺序可能不完整');
      return { text, warnings };
    }
  }
  throw new AttachmentExtractError(
    'empty_document',
    'Word 文档没有可提取的文字（可能是扫描件或纯图片）',
  );
}

export function extractWordDoc(buf: Buffer): DocExtraction {
  const { streams, warnings } = readCfb(buf);
  const word = streams.get('WordDocument');
  if (!word) {
    throw new AttachmentExtractError(
      'legacy_office_unsupported',
      '这是旧版 Office（OLE）文件，但不是 Word 文档；.xls 暂不支持，请另存为 .xlsx',
    );
  }
  const flags = word.readUInt16LE(0x0a);
  const preferredTable = (flags & 0x0200) !== 0 ? '1Table' : '0Table';
  const tableStream =
    streams.get(preferredTable) ?? streams.get(preferredTable === '0Table' ? '1Table' : '0Table');
  const extracted = extractWordText(word, tableStream);
  return {
    text: extracted.text,
    tables: 0,
    warnings: [...warnings, ...extracted.warnings],
  };
}
