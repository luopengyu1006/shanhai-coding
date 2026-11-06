/**
 * 无第三方依赖的 XLSX / XLSM 文本抽取：
 *   - xl/workbook.xml 取工作表名与顺序，xl/_rels/workbook.xml.rels 定位 sheet 文件
 *   - xl/sharedStrings.xml 还原共享字符串（含富文本 run）
 *   - 每个 sheet 渲染成 Markdown 表格，按 sheet 生成章节
 *
 * 限制：只读单元格值，不计算公式、不保留样式/合并单元格；
 *       行列与总单元格数有上限，超出部分会显式标注「已截断」。
 */

import { AttachmentExtractError } from './attachment-error.ts';
import { decodeXmlEntities, escapeMarkdownCell, resolveZipPath } from './text-utils.ts';
import { findZipEntry, listZipEntries, readZipEntry, type ZipEntryMeta } from './zip-reader.ts';

export const MAX_ROWS_PER_SHEET = 200;
export const MAX_COLS_PER_SHEET = 30;
const MAX_TOTAL_CELLS = 20_000;

export interface XlsxExtraction {
  markdown: string;
  sheets: number;
  tables: number;
  rows: number;
  truncated: boolean;
  warnings: string[];
}

interface SheetRef {
  name: string;
  path: string;
}

function readAttr(tag: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name.replace(':', '\\:')}="([^"]*)"`, 'i');
  return re.exec(tag)?.[1];
}

function xmlUnescape(value: string): string {
  return decodeXmlEntities(value);
}

function tagText(xml: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const m = re.exec(xml);
  return m ? xmlUnescape(m[1] ?? '') : undefined;
}

function collectRuns(xml: string): string {
  const parts: string[] = [];
  const re = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
  for (const m of xml.matchAll(re)) parts.push(xmlUnescape(m[1] ?? ''));
  return parts.join('');
}

function parseSharedStrings(xml: string | undefined): string[] {
  if (!xml) return [];
  const out: string[] = [];
  const re = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  for (const m of xml.matchAll(re)) out.push(collectRuns(m[1] ?? ''));
  return out;
}

function resolveSheets(
  workbookXml: string,
  relsXml: string | undefined,
  entries: readonly ZipEntryMeta[],
): SheetRef[] {
  const relMap = new Map<string, string>();
  if (relsXml) {
    const re = /<Relationship\b[^>]*>/g;
    for (const m of relsXml.matchAll(re)) {
      const tag = m[0];
      const id = readAttr(tag, 'Id');
      const target = readAttr(tag, 'Target');
      if (id && target) relMap.set(id, target);
    }
  }
  const sheets: SheetRef[] = [];
  const re = /<sheet\b[^>]*>/g;
  for (const m of workbookXml.matchAll(re)) {
    const tag = m[0];
    const name = xmlUnescape(readAttr(tag, 'name') ?? `Sheet ${sheets.length + 1}`);
    const rid = readAttr(tag, 'r:id') ?? readAttr(tag, 'id');
    const target = rid ? relMap.get(rid) : undefined;
    if (target) {
      sheets.push({ name, path: resolveZipPath('xl', target) });
    }
  }
  if (sheets.length > 0) return sheets;
  // 兜底：按文件名顺序收集 worksheet
  return entries
    .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))
    .map((e, i) => ({ name: `Sheet ${i + 1}`, path: e.name }));
}

function columnIndexFromRef(ref: string | undefined, fallback: number): number {
  if (!ref) return fallback;
  const letters = /^([A-Z]+)/i.exec(ref)?.[1];
  if (!letters) return fallback;
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function cellValue(attrs: string, inner: string, shared: readonly string[]): string {
  const type = readAttr(attrs, 't') ?? '';
  if (type === 'inlineStr') return collectRuns(inner).trim();
  const raw = tagText(inner, 'v') ?? '';
  if (raw === '') return '';
  if (type === 's') {
    const idx = Number.parseInt(raw, 10);
    return Number.isFinite(idx) ? (shared[idx] ?? '') : '';
  }
  if (type === 'b') return raw === '1' ? 'TRUE' : 'FALSE';
  return raw.trim();
}

interface ParsedSheet {
  rows: string[][];
  totalRows: number;
  truncated: boolean;
  cells: number;
}

function parseSheet(xml: string, shared: readonly string[], cellBudget: number): ParsedSheet {
  const rows: string[][] = [];
  let totalRows = 0;
  let truncated = false;
  let cells = 0;
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  for (const rowMatch of xml.matchAll(rowRe)) {
    totalRows += 1;
    if (rows.length >= MAX_ROWS_PER_SHEET || cells >= cellBudget) {
      truncated = true;
      continue;
    }
    const inner = rowMatch[1] ?? '';
    const values: string[] = [];
    let cursor = 0;
    let rowCells = 0;
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    for (const cellMatch of inner.matchAll(cellRe)) {
      const attrs = cellMatch[1] ?? '';
      const col = columnIndexFromRef(readAttr(attrs, 'r'), cursor);
      cursor = col + 1;
      if (col < 0 || col >= MAX_COLS_PER_SHEET) {
        truncated = true;
        continue;
      }
      values[col] = escapeMarkdownCell(cellValue(attrs, cellMatch[2] ?? '', shared));
      rowCells += 1;
    }
    if (values.some((v) => v !== undefined && v !== '')) {
      rows.push(values);
      cells += rowCells;
    }
  }
  return { rows, totalRows, truncated, cells };
}

function rowWidth(row: readonly string[]): number {
  for (let i = row.length - 1; i >= 0; i -= 1) {
    const v = row[i];
    if (v !== undefined && v !== '') return i + 1;
  }
  return 0;
}

function renderSheet(name: string, sheet: ParsedSheet): string {
  const used = sheet.rows;
  if (used.length === 0) return `## ${name}\n\n（空工作表）`;
  const width = Math.max(1, Math.min(MAX_COLS_PER_SHEET, Math.max(...used.map(rowWidth))));
  const cols = width;
  const line = (vals: string[]): string =>
    `| ${Array.from({ length: cols }, (_, i) => vals[i] ?? '').join(' | ')} |`;
  const header = used[0] ?? [];
  const body = used.slice(1);
  const out = [`## ${name}`, '', line(header), `| ${Array(cols).fill('---').join(' | ')} |`];
  for (const row of body) out.push(line(row));
  out.push('');
  if (sheet.truncated) {
    out.push(
      `（已截断：共 ${sheet.totalRows} 行，仅显示前 ${used.length} 行 / 前 ${MAX_COLS_PER_SHEET} 列）`,
    );
    out.push('');
  }
  return out.join('\n');
}

export function extractXlsx(buf: Buffer, entries?: readonly ZipEntryMeta[]): XlsxExtraction {
  const all = entries ?? listZipEntries(buf);
  const workbookEntry = findZipEntry(all, 'xl/workbook.xml');
  if (!workbookEntry) {
    throw new AttachmentExtractError('xlsx_structure_missing', 'ZIP 容器中缺少 xl/workbook.xml');
  }
  const workbookXml = readZipEntry(buf, workbookEntry).toString('utf8');
  const relsEntry = findZipEntry(all, 'xl/_rels/workbook.xml.rels');
  const relsXml = relsEntry ? readZipEntry(buf, relsEntry).toString('utf8') : undefined;
  const sharedEntry = findZipEntry(all, 'xl/sharedStrings.xml');
  const shared = parseSharedStrings(
    sharedEntry ? readZipEntry(buf, sharedEntry).toString('utf8') : undefined,
  );

  const refs = resolveSheets(workbookXml, relsXml, all);
  const warnings: string[] = [];
  const blocks: string[] = [];
  let rows = 0;
  let cellsUsed = 0;
  let sheets = 0;
  let truncated = false;

  for (const ref of refs) {
    const entry = findZipEntry(all, ref.path);
    if (!entry) {
      warnings.push(`工作表「${ref.name}」的 XML 缺失，已跳过`);
      continue;
    }
    const budget = MAX_TOTAL_CELLS - cellsUsed;
    if (budget <= 0) {
      truncated = true;
      warnings.push('工作表数量/单元格过多，其余工作表未包含');
      break;
    }
    const parsed = parseSheet(readZipEntry(buf, entry).toString('utf8'), shared, budget);
    if (parsed.rows.length === 0) continue;
    cellsUsed += parsed.cells;
    rows += parsed.rows.length;
    sheets += 1;
    truncated = truncated || parsed.truncated;
    blocks.push(renderSheet(ref.name, parsed));
  }

  if (blocks.length === 0) {
    throw new AttachmentExtractError('empty_document', '表格没有可提取的内容');
  }
  warnings.push('仅提取单元格值：公式按缓存值、日期按 Excel 序列号显示，样式/合并单元格不保留');

  return {
    markdown: blocks.join('\n'),
    sheets,
    tables: sheets,
    rows,
    truncated,
    warnings,
  };
}
