// W1 mission 层：轻量 markdown 解析工具
//   只为「规格文档 → 任务书」服务，不引入通用 markdown 依赖。
//   支持：整行表格、标题层级区间、反引号片段、CRLF 归一化。

export interface MarkdownTable {
  header: string[];
  /** 数据行；cells 已按未转义竖线切分并 trim */
  rows: TableRow[];
}

export interface TableRow {
  cells: string[];
  /** 在输入行数组中的 0-based 下标 */
  line: number;
}

/** CRLF/CR → LF，避免 Windows 检出导致哈希与解析漂移 */
export function splitLines(text: string): string[] {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
}

/** 表格行切分；非表格行返回 null。支持 `\|` 转义。 */
export function splitTableRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|')) return null;
  const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let buf = '';
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i] ?? '';
    if (ch === '\\' && inner[i + 1] === '|') {
      buf += '|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  cells.push(buf.trim());
  return cells;
}

/** `| --- | :---: |` 形态的分隔行 */
export function isSeparatorRow(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c.trim()));
}

/**
 * 从 lines 中解析所有表格。
 *   表格定义：一行以 `|` 开头，且下一行是分隔行；数据行持续到首个非表格行为止。
 */
export function parseTables(lines: readonly string[]): MarkdownTable[] {
  const tables: MarkdownTable[] = [];
  let i = 0;
  while (i < lines.length) {
    const header = splitTableRow(lines[i] ?? '');
    const nextLine = lines[i + 1];
    const separator = nextLine === undefined ? null : splitTableRow(nextLine);
    if (header === null || separator === null || !isSeparatorRow(separator)) {
      i += 1;
      continue;
    }
    const rows: TableRow[] = [];
    let j = i + 2;
    while (j < lines.length) {
      const cells = splitTableRow(lines[j] ?? '');
      if (cells === null) break;
      if (!isSeparatorRow(cells)) rows.push({ cells, line: j });
      j += 1;
    }
    tables.push({ header, rows });
    i = j;
  }
  return tables;
}

/**
 * 定位从 `start(line)` 命中行开始、到下一个 1–2 级标题为止的半开区间 [start, end)。
 *   §15 内的 `### 阶段 X` 属于 3 级标题，不会截断区间。
 */
export function findSectionRange(
  lines: readonly string[],
  start: (line: string) => boolean,
): { start: number; end: number } | null {
  const startIdx = lines.findIndex((l) => start(l));
  if (startIdx < 0) return null;
  let end = lines.length;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    if (/^#{1,2}\s+/.test(lines[i] ?? '')) {
      end = i;
      break;
    }
  }
  return { start: startIdx, end };
}

/** 标题行 → 编号（如 "## 16.3 分级严格度" → "16.3"）；非编号标题返回 null */
export function headingNumber(line: string): string | null {
  const m = /^#{1,4}\s+(\d+(?:\.\d+)*)[.、\s]/.exec(line.trim());
  return m?.[1] ?? null;
}

/** 标题行 → 去掉编号后的标题文本 */
export function headingTitle(line: string): string {
  const t = line.trim().replace(/^#{1,6}\s+/, '');
  return t.replace(/^\d+(?:\.\d+)*[.、]?\s*/, '').trim();
}

/** 去掉 markdown 反引号 */
export function stripTicks(text: string): string {
  return text.replace(/`/g, '').trim();
}

/** 哈希前的文本归一化：统一换行、去行尾空白、去首尾空行 */
export function normalizeForHash(text: string): string {
  const lines = splitLines(text).map((l) => l.replace(/[ \t]+$/g, ''));
  while (lines.length > 0 && (lines[0] ?? '').trim() === '') lines.shift();
  while (lines.length > 0 && (lines[lines.length - 1] ?? '').trim() === '') lines.pop();
  return lines.join('\n');
}
