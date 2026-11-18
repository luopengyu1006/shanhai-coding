import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ArtifactStore } from '@shanhai/storage';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildAttachmentPrompt,
  ingestAttachment,
  MAX_INLINE_TOKENS_PER_ATTACHMENT,
} from './attachment-ingest.ts';
import { extractDocx } from './docx-extract.ts';
import { buildAttachmentMarkdown } from './text-utils.ts';
import { listZipEntries } from './zip-reader.ts';

/** 最小 ZIP（store 方式）构造器：仅用于测试，不含压缩与 CRC 校验。 */
function buildStoredZip(entries: Array<{ name: string; content: string }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const data = Buffer.from(entry.content, 'utf8');
    const name = Buffer.from(entry.name, 'utf8');
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);
    const localFull = Buffer.concat([local, data]);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);

    locals.push(localFull);
    centrals.push(central);
    offset += localFull.length;
  }
  const centralStart = offset;
  const body = Buffer.concat(locals);
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(centralStart, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([body, cd, eocd]);
}

const DOCX_XML = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>项目周报</w:t></w:r></w:p>
    <w:p><w:r><w:t>本周完成了附件解析链路。</w:t></w:r></w:p>
    <w:tbl>
      <w:tr><w:tc><w:t>指标</w:t></w:tc><w:tc><w:t>数值</w:t></w:tc></w:tr>
      <w:tr><w:tc><w:t>覆盖率</w:t></w:tc><w:tc><w:t>82%</w:t></w:tc></w:tr>
    </w:tbl>
  </w:body>
</w:document>`;

function makeDocx(): Buffer {
  return buildStoredZip([
    { name: '[Content_Types].xml', content: '<Types/>' },
    { name: 'word/document.xml', content: DOCX_XML },
  ]);
}

const dirs: string[] = [];
function makeStore(): { store: ArtifactStore; dataDir: string } {
  const dataDir = mkdtempSync(join(tmpdir(), 'shanhai-att-'));
  dirs.push(dataDir);
  const store = new ArtifactStore({
    baseDir: join(dataDir, 'artifacts'),
    inlineThreshold: 8 * 1024,
    maxBytesPerSession: 64 * 1024 * 1024,
  });
  return { store, dataDir };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('docx 提取', () => {
  it('能从 word/document.xml 抽取段落与表格文本，并登记 media', () => {
    const docx = makeDocx();
    const entries = listZipEntries(docx);
    expect(entries.map((e) => e.name)).toContain('word/document.xml');
    const extracted = extractDocx(docx);
    expect(extracted.text).toContain('项目周报');
    expect(extracted.text).toContain('本周完成了附件解析链路。');
    expect(extracted.text).toContain('覆盖率');
    expect(extracted.tables).toBe(1);
    expect(extracted.media).toEqual([]);
  });

  it('无标题长文本会生成合成目录', () => {
    const text = Array.from({ length: 500 }, (_, i) => `第 ${i} 行内容`).join('\n');
    const markdown = buildAttachmentMarkdown('长文本', text);
    expect(markdown.startsWith('# 长文本')).toBe(true);
    expect(markdown).toContain('## 第 2 部分');
  });
});

describe('附件 ingest + 提示词预算', () => {
  it('小文本附件：ready + artifact，且可直接内联', async () => {
    const { store, dataDir } = makeStore();
    const ingested = await ingestAttachment(
      { name: 'notes.md', mimeType: 'text/markdown', text: '# 备注\n\n只有一小段内容。' },
      { sessionId: 's1', dataDir, artifacts: store },
    );
    expect(ingested.summary.status).toBe('ready');
    expect(ingested.summary.artifactId).toBeTruthy();
    expect(ingested.summary.needsDecision).toBeUndefined();

    const prompt = buildAttachmentPrompt({ userText: '看看这个', attachments: [ingested] });
    expect(prompt.promptText).toContain('只有一小段内容');
    expect(prompt.inlineAttachmentIds).toContain(ingested.summary.attachmentId);

    const textIngested = await ingestAttachment(
      { name: 'report.docx', mimeType: 'application/octet-stream', data: base64(makeDocx()) },
      { sessionId: 's1', dataDir, artifacts: store },
    );
    expect(textIngested.summary.status).toBe('ready');
    expect(textIngested.summary.kind).toBe('document');
    expect(textIngested.summary.tables).toBe(1);
  });

  it('大文本附件：只给清单，正文完全不进入 prompt', async () => {
    const { store, dataDir } = makeStore();
    const head = 'HEAD_MARKER_VISIBLE_IN_EXCERPT';
    const tail = 'TAIL_MARKER_VISIBLE_IN_EXCERPT';
    const middle = 'MIDDLE_MARKER_MUST_NOT_BE_INLINED';
    const body = `${head}\n${'内容'.repeat(10_000)}\n${middle}\n${'内容'.repeat(10_000)}\n${tail}`;
    const ingested = await ingestAttachment(
      { name: 'huge.md', mimeType: 'text/markdown', text: body },
      { sessionId: 's1', dataDir, artifacts: store },
    );
    expect((ingested.summary.tokens ?? 0) > MAX_INLINE_TOKENS_PER_ATTACHMENT).toBe(true);
    const prompt = buildAttachmentPrompt({ userText: '总结一下', attachments: [ingested] });
    expect(prompt.inlineAttachmentIds).toEqual([]);
    // 2026-11-18：外部化附件不再内联任何正文（含开头/结尾节选）——
    //   节选只覆盖头尾，中段仍需读，却先花掉约 6k tokens。
    expect(prompt.promptText).not.toContain(head);
    expect(prompt.promptText).not.toContain(tail);
    expect(prompt.promptText).not.toContain(middle);
    // 清单必须可执行：先 stat 定位，再按 section 读
    expect(prompt.promptText).toContain('artifact_stat');
    expect(prompt.promptText).toContain('artifact_read');
  });

  it('不支持的二进制：显式 unsupported + needsDecision，并保留原件', async () => {
    const { store, dataDir } = makeStore();
    const pdf = Buffer.from('%PDF-1.7\nnot really a pdf', 'utf8');
    const ingested = await ingestAttachment(
      { name: 'scan.pdf', mimeType: 'application/pdf', data: base64(pdf) },
      { sessionId: 's1', dataDir, artifacts: store },
    );
    expect(ingested.summary.status).toBe('unsupported');
    expect(ingested.summary.needsDecision).toBe(true);
    expect(ingested.summary.error?.code).toBe('pdf_unsupported');
    expect(ingested.summary.originalPath).toBeTruthy();

    const prompt = buildAttachmentPrompt({ userText: '看看', attachments: [ingested] });
    expect(prompt.promptText).toContain('ask_user');
    expect(prompt.promptText).toContain('scan.pdf');
  });
});

function base64(buf: Buffer): string {
  return buf.toString('base64');
}

// ── XLSX ─────────────────────────────────────────────────────────────

const XLSX_WORKBOOK = `<?xml version="1.0"?>
<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="销售明细" sheetId="1" r:id="rId1"/></sheets>
</workbook>`;

const XLSX_RELS = `<?xml version="1.0"?>
<Relationships>
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`;

const XLSX_SHARED = `<?xml version="1.0"?>
<sst><si><t>产品</t></si><si><t>数量</t></si><si><t>键盘</t></si><si><t>鼠标</t></si></sst>`;

const XLSX_SHEET = `<?xml version="1.0"?>
<worksheet><sheetData>
  <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
  <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>42</v></c></row>
  <row r="3"><c r="A3" t="s"><v>3</v></c><c r="B3"><v>7</v></c></row>
</sheetData></worksheet>`;

function makeXlsx(): Buffer {
  return buildStoredZip([
    { name: '[Content_Types].xml', content: '<Types/>' },
    { name: 'xl/workbook.xml', content: XLSX_WORKBOOK },
    { name: 'xl/_rels/workbook.xml.rels', content: XLSX_RELS },
    { name: 'xl/sharedStrings.xml', content: XLSX_SHARED },
    { name: 'xl/worksheets/sheet1.xml', content: XLSX_SHEET },
  ]);
}

// ── 旧版 .doc（CFB + Word97 piece table）─────────────────────────────

const SECTOR = 512;

function buildCfb(streams: Array<{ name: string; data: Buffer }>): Buffer {
  const dirSectors = Math.ceil(((streams.length + 1) * 128) / SECTOR);
  const padded = streams.map((s) => {
    const sectors = Math.max(8, Math.ceil(s.data.length / SECTOR));
    const buf = Buffer.alloc(sectors * SECTOR);
    s.data.copy(buf);
    return { name: s.name, buf, sectors, start: 0 };
  });
  let cursor = 1 + dirSectors;
  for (const s of padded) {
    s.start = cursor;
    cursor += s.sectors;
  }
  const totalSectors = cursor;
  const file = Buffer.alloc(SECTOR + totalSectors * SECTOR);
  const sectorOff = (sid: number): number => SECTOR + sid * SECTOR;

  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(file, 0);
  file.writeUInt16LE(0x003e, 0x18);
  file.writeUInt16LE(0x0003, 0x1a);
  file.writeUInt16LE(0xfffe, 0x1c);
  file.writeUInt16LE(9, 0x1e);
  file.writeUInt16LE(6, 0x20);
  file.writeUInt32LE(1, 0x2c);
  file.writeUInt32LE(1, 0x30);
  file.writeUInt32LE(4096, 0x38);
  file.writeUInt32LE(0xfffffffe, 0x3c);
  file.writeUInt32LE(0, 0x40);
  file.writeUInt32LE(0xfffffffe, 0x44);
  file.writeUInt32LE(0, 0x48);
  for (let i = 0; i < 109; i += 1) file.writeUInt32LE(0xffffffff, 0x4c + i * 4);
  file.writeUInt32LE(0, 0x4c);

  const fat = Buffer.alloc(SECTOR, 0xff);
  const setFat = (sid: number, next: number): void => {
    fat.writeUInt32LE(next, sid * 4);
  };
  setFat(0, 0xfffffffd);
  for (let i = 0; i < dirSectors; i += 1) {
    setFat(1 + i, i === dirSectors - 1 ? 0xfffffffe : 2 + i);
  }
  for (const s of padded) {
    for (let i = 0; i < s.sectors; i += 1) {
      setFat(s.start + i, i === s.sectors - 1 ? 0xfffffffe : s.start + i + 1);
    }
  }
  fat.copy(file, sectorOff(0));

  const dirOff = sectorOff(1);
  const writeEntry = (
    index: number,
    e: { name?: string; type: number; start: number; size: number; child?: number },
  ): void => {
    if (!e.name) return;
    const off = dirOff + index * 128;
    const name = Buffer.from(`${e.name}\0`, 'utf16le');
    name.copy(file, off, 0, Math.min(64, name.length));
    file.writeUInt16LE(Math.min(64, name.length), off + 0x40);
    file.writeUInt8(e.type, off + 0x42);
    file.writeUInt8(1, off + 0x43);
    file.writeUInt32LE(0xffffffff, off + 0x44);
    file.writeUInt32LE(0xffffffff, off + 0x48);
    file.writeUInt32LE(e.child ?? 0xffffffff, off + 0x4c);
    file.writeUInt32LE(e.start >>> 0, off + 0x74);
    file.writeBigUInt64LE(BigInt(e.size), off + 0x78);
  };
  writeEntry(0, { name: 'Root Entry', type: 5, start: 0xfffffffe, size: 0, child: 1 });
  padded.forEach((s, i) => {
    writeEntry(i + 1, { name: s.name, type: 2, start: s.start, size: s.buf.length });
  });
  for (const s of padded) s.buf.copy(file, sectorOff(s.start));
  return file;
}

function makeLegacyDoc(): Buffer {
  const word = Buffer.alloc(4096);
  word.writeUInt16LE(0xa5ec, 0);
  word.writeUInt16LE(0x00c1, 2);
  word.writeUInt16LE(0, 0x0a);
  Buffer.from('Hello\rWorld', 'latin1').copy(word, 0x800);

  const table = Buffer.alloc(4096);
  const fc = ((0x800 << 1) | 0x40000000) >>> 0;
  table.writeUInt8(0x02, 0);
  table.writeUInt32LE(16, 1);
  table.writeUInt32LE(0, 5);
  table.writeUInt32LE(11, 9);
  table.writeUInt32LE(fc, 15);

  word.writeUInt32LE(0, 0x01a2);
  word.writeUInt32LE(21, 0x01a6);
  return buildCfb([
    { name: 'WordDocument', data: word },
    { name: '0Table', data: table },
  ]);
}

// ── HTML / EPUB / ZIP ────────────────────────────────────────────────

const HTML_PAGE = `<!doctype html>
<html><head><title>测试页</title><style>.x{color:red}</style></head>
<body>
  <h1>季度总结</h1>
  <p>正文 A</p>
  <table><tr><td>单元格1</td><td>单元格2</td></tr></table>
  <script>alert(1)</script>
</body></html>`;

function makeEpub(): Buffer {
  const container = `<?xml version="1.0"?>
<container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
  const opf = `<?xml version="1.0"?>
<package><manifest>
  <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
  <item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
</manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>`;
  const ch1 = `<html><head><title>第一章</title></head><body><h1>开始</h1><p>第一章正文</p></body></html>`;
  const ch2 = `<html><head><title>第二章</title></head><body><p>第二章正文</p></body></html>`;
  return buildStoredZip([
    { name: 'mimetype', content: 'application/epub+zip' },
    { name: 'META-INF/container.xml', content: container },
    { name: 'OEBPS/content.opf', content: opf },
    { name: 'OEBPS/ch1.xhtml', content: ch1 },
    { name: 'OEBPS/ch2.xhtml', content: ch2 },
  ]);
}

describe('新增文档格式：xlsx / doc / html / epub / zip', () => {
  it('xlsx：多列表格转 Markdown，表格按 sheet 计章节', async () => {
    const { store, dataDir } = makeStore();
    const ingested = await ingestAttachment(
      { name: 'sales.xlsx', mimeType: 'application/octet-stream', data: base64(makeXlsx()) },
      { sessionId: 's1', dataDir, artifacts: store },
    );
    expect(ingested.summary.status).toBe('ready');
    expect(ingested.summary.kind).toBe('document');
    expect(ingested.summary.tables).toBe(1);
    expect(ingested.markdown).toContain('## 销售明细');
    expect(ingested.markdown).toContain('| 产品 | 数量 |');
    expect(ingested.markdown).toContain('| 键盘 | 42 |');
  });

  it('旧版 .doc：通过 CFB + piece table 提取正文', async () => {
    const { store, dataDir } = makeStore();
    const ingested = await ingestAttachment(
      { name: 'legacy.doc', mimeType: 'application/msword', data: base64(makeLegacyDoc()) },
      { sessionId: 's1', dataDir, artifacts: store },
    );
    expect(ingested.summary.status, JSON.stringify(ingested.summary.error)).toBe('ready');
    expect(ingested.summary.kind).toBe('document');
    expect(ingested.markdown).toContain('Hello');
    expect(ingested.markdown).toContain('World');
  });

  it('html：去脚本/样式，保留正文与表格', async () => {
    const { store, dataDir } = makeStore();
    const ingested = await ingestAttachment(
      { name: 'page.html', mimeType: 'text/html', text: HTML_PAGE },
      { sessionId: 's1', dataDir, artifacts: store },
    );
    expect(ingested.summary.status).toBe('ready');
    expect(ingested.markdown).toContain('季度总结');
    expect(ingested.markdown).toContain('正文 A');
    expect(ingested.markdown).toContain('单元格1');
    expect(ingested.markdown).not.toContain('alert(1)');
    expect(ingested.markdown).not.toContain('color:red');
  });

  it('epub：按 spine 顺序生成章节', async () => {
    const { store, dataDir } = makeStore();
    const ingested = await ingestAttachment(
      { name: 'book.epub', mimeType: 'application/epub+zip', data: base64(makeEpub()) },
      { sessionId: 's1', dataDir, artifacts: store },
    );
    expect(ingested.summary.status).toBe('ready');
    expect(ingested.markdown).toContain('## 第 1 章：第一章');
    expect(ingested.markdown).toContain('第一章正文');
    expect(ingested.markdown).toContain('## 第 2 章：第二章');
    expect(ingested.markdown).toContain('第二章正文');
  });

  it('zip：安全解包并给出清单，目录穿越条目被拒绝', async () => {
    const { store, dataDir } = makeStore();
    const zip = buildStoredZip([
      { name: 'notes/a.txt', content: 'hello from zip' },
      { name: 'notes/b.md', content: '# zip markdown' },
      { name: '../evil.txt', content: 'should not escape' },
      { name: 'pic.png', content: 'fake-image-bytes' },
    ]);
    const ingested = await ingestAttachment(
      { name: 'bundle.zip', mimeType: 'application/zip', data: base64(zip) },
      { sessionId: 's1', dataDir, artifacts: store },
    );
    expect(ingested.summary.status).toBe('ready');
    expect(ingested.summary.kind).toBe('document');
    expect(ingested.summary.media).toBe(1);
    expect(ingested.markdown).toContain('压缩包清单');
    expect(ingested.markdown).toContain('notes/a.txt');
    expect(ingested.markdown).toContain('路径不安全');

    const extractedDir = join(dirname(ingested.summary.originalPath ?? ''), 'extracted');
    expect(existsSync(join(extractedDir, 'notes', 'a.txt'))).toBe(true);
    expect(existsSync(join(extractedDir, '..', 'evil.txt'))).toBe(false);
  });
});
