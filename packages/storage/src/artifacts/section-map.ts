export type DocumentKind = 'markdown' | 'json' | 'csv' | 'html' | 'code' | 'text';

export type SectionKind = 'heading' | 'symbol' | 'key' | 'anchor' | 'rows' | 'block';

export interface SectionRange {
  name: string;
  startLine: number;
  endLine: number;
  kind: SectionKind;
}

export interface SectionMap {
  kind: DocumentKind;
  sections: SectionRange[];
  truncated: boolean;
}

export interface BuildSectionMapOptions {
  maxSections?: number;
}

const EXTENSION_KIND: Record<string, DocumentKind> = {
  md: 'markdown',
  markdown: 'markdown',
  mdx: 'markdown',
  json: 'json',
  jsonl: 'json',
  csv: 'csv',
  tsv: 'csv',
  html: 'html',
  htm: 'html',
  ts: 'code',
  tsx: 'code',
  js: 'code',
  jsx: 'code',
  mjs: 'code',
  cjs: 'code',
  py: 'code',
  go: 'code',
  rs: 'code',
  java: 'code',
  kt: 'code',
  cs: 'code',
  cpp: 'code',
  cc: 'code',
  c: 'code',
  h: 'code',
  hpp: 'code',
  rb: 'code',
  php: 'code',
  swift: 'code',
  sh: 'code',
  ps1: 'code',
  sql: 'code',
  yml: 'text',
  yaml: 'text',
  toml: 'text',
  xml: 'html',
  txt: 'text',
  log: 'text',
};

const DEFAULT_MAX_SECTIONS = 200;
const CSV_ROWS_PER_SECTION = 500;
const TEXT_LINES_PER_SECTION = 200;

export function detectDocumentKind(label: string, content = ''): DocumentKind {
  const bare = label.split(/[?#]/, 1)[0] ?? label;
  const dot = bare.lastIndexOf('.');
  if (dot >= 0) {
    const ext = bare.slice(dot + 1).toLowerCase();
    const byExt = EXTENSION_KIND[ext];
    if (byExt) return byExt;
  }
  const head = content.slice(0, 2000);
  if (/^\s*[[{]/.test(head)) return 'json';
  if (/^\s*#{1,6}\s+\S/m.test(head)) return 'markdown';
  if (/^\s*<(!doctype|html|div|section|article|h[1-6])\b/i.test(head)) return 'html';
  if (/^\s*(export\s+)?(async\s+)?(function|class|interface|const|let)\s+\w/m.test(head)) {
    return 'code';
  }
  if (/^\s*(def|class|func|fn|pub fn)\s+\w/m.test(head)) return 'code';
  if (head.includes(',') && head.split('\n').length > 1) return 'csv';
  return 'text';
}

export function buildSectionMap(
  content: string,
  kind: DocumentKind = detectDocumentKind('', content),
  opts?: BuildSectionMapOptions,
): SectionMap {
  const max = opts?.maxSections ?? DEFAULT_MAX_SECTIONS;
  const lines = content.split(/\r?\n/);
  const total = lines.length;
  if (total === 0) return { kind, sections: [], truncated: false };

  const raw = rawSections(lines, kind);
  const sections = raw.filter((s) => s.endLine >= s.startLine && s.startLine >= 1);
  if (sections.length <= max) return { kind, sections, truncated: false };

  const kept = sections.slice(0, max);
  const last = kept[kept.length - 1];
  if (last) last.endLine = Math.max(last.endLine, total);
  return { kind, sections: kept, truncated: true };
}

function rawSections(lines: string[], kind: DocumentKind): SectionRange[] {
  const total = lines.length;
  switch (kind) {
    case 'markdown':
      return markdownSections(lines, total);
    case 'json':
      return jsonSections(lines, total);
    case 'csv':
      return csvSections(lines, total);
    case 'html':
      return htmlSections(lines, total);
    case 'code':
      return codeSections(lines, total);
    default:
      return blockSections(total, TEXT_LINES_PER_SECTION, 'block');
  }
}

const MARKDOWN_HEADING = /^(#{1,6})[ \t]+(.+?)\s*$/;

function markdownSections(lines: string[], total: number): SectionRange[] {
  const heads: Array<{ level: number; name: string; line: number }> = [];
  for (let i = 0; i < total; i += 1) {
    const m = MARKDOWN_HEADING.exec(lines[i] ?? '');
    if (!m) continue;
    const name = stripHeadingDecor(m[2] ?? '');
    if (!name) continue;
    heads.push({ level: (m[1] ?? '#').length, name, line: i + 1 });
  }
  const out: SectionRange[] = [];
  for (let i = 0; i < heads.length; i += 1) {
    const head = heads[i];
    if (!head) continue;
    let end = total;
    for (let j = i + 1; j < heads.length; j += 1) {
      const next = heads[j];
      if (next && next.level <= head.level) {
        end = next.line - 1;
        break;
      }
    }
    out.push({
      name: head.name,
      startLine: head.line,
      endLine: Math.max(head.line, end),
      kind: 'heading',
    });
  }
  return out;
}

function stripHeadingDecor(raw: string): string {
  return raw
    .replace(/\s*#+\s*$/, '')
    .replace(/^\*\*(.+)\*\*$/, '$1')
    .replace(/^`(.+)`$/, '$1')
    .trim();
}

function jsonSections(lines: string[], total: number): SectionRange[] {
  const text = lines.join('\n');
  const keys: Array<{ name: string; line: number }> = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let line = 1;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    if (ch === '\n') {
      line += 1;
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      const keyLine = line;
      let j = i + 1;
      let name = '';
      while (j < text.length) {
        const c = text[j] ?? '';
        if (c === '\n') line += 1;
        if (c === '\\') {
          name += text[j + 1] ?? '';
          j += 2;
          continue;
        }
        if (c === '"') break;
        name += c;
        j += 1;
      }
      let k = j + 1;
      while (k < text.length) {
        const c = text[k] ?? '';
        if (c === '\n') line += 1;
        else if (!/\s/.test(c)) break;
        k += 1;
      }
      if (depth === 1 && text[k] === ':') keys.push({ name, line: keyLine });
      i = j;
      continue;
    }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') depth -= 1;
  }

  const out: SectionRange[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (!key) continue;
    const next = keys[i + 1];
    out.push({
      name: key.name,
      startLine: key.line,
      endLine: next ? Math.max(key.line, next.line - 1) : total,
      kind: 'key',
    });
  }
  return out;
}

function csvSections(lines: string[], total: number): SectionRange[] {
  const out: SectionRange[] = [];
  const header = lines[0] ?? '';
  const columns = header.split(',').length;
  out.push({ name: `header(${columns}列)`, startLine: 1, endLine: 1, kind: 'rows' });
  if (total <= 1) return out;
  for (let start = 2; start <= total; start += CSV_ROWS_PER_SECTION) {
    const end = Math.min(total, start + CSV_ROWS_PER_SECTION - 1);
    out.push({ name: `rows ${start}-${end}`, startLine: start, endLine: end, kind: 'rows' });
  }
  return out;
}

const HTML_HEADING = /<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/i;

function htmlSections(lines: string[], total: number): SectionRange[] {
  const heads: Array<{ name: string; line: number }> = [];
  for (let i = 0; i < total; i += 1) {
    const m = HTML_HEADING.exec(lines[i] ?? '');
    if (!m) continue;
    const name = stripTags(m[2] ?? '').trim();
    if (name) heads.push({ name, line: i + 1 });
  }
  if (heads.length === 0) return blockSections(total, TEXT_LINES_PER_SECTION, 'block');
  const out: SectionRange[] = [];
  for (let i = 0; i < heads.length; i += 1) {
    const head = heads[i];
    if (!head) continue;
    const next = heads[i + 1];
    out.push({
      name: head.name,
      startLine: head.line,
      endLine: next ? Math.max(head.line, next.line - 1) : total,
      kind: 'anchor',
    });
  }
  return out;
}

function stripTags(raw: string): string {
  return raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
}

type CodeLang = 'ts' | 'python' | 'go' | 'rust' | 'java' | 'generic';

const SYMBOL_PATTERNS: Record<CodeLang, RegExp[]> = {
  ts: [
    /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function|class|interface|type|enum|namespace)\s+([A-Za-z_$][\w$]*)/,
    /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*[:=]/,
    /^\s{2,4}(?:(?:public|private|protected|static|async|readonly|override)\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*[:{]/,
  ],
  python: [/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, /^\s*class\s+([A-Za-z_]\w*)/],
  go: [/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, /^type\s+([A-Za-z_]\w*)/],
  rust: [
    /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/,
    /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|impl)\s+([A-Za-z_]\w*)/,
  ],
  java: [
    /^\s*(?:(?:public|private|protected|static|final|abstract|sealed)\s+)*(?:class|interface|enum|record)\s+([A-Za-z_]\w*)/,
  ],
  generic: [/^\s*(?:function|class|def|func|fn)\s+([A-Za-z_]\w*)/],
};

const SYMBOL_STOPWORDS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'new',
  'await',
  'typeof',
  'else',
  'do',
  'try',
  'with',
]);

function detectCodeLang(lines: string[], total: number): CodeLang {
  const head = lines.slice(0, Math.min(total, 80)).join('\n');
  if (/^\s*(?:from\s+\w+\s+import|import\s+\w+|def\s+\w+\s*\()/m.test(head)) return 'python';
  if (/^\s*package\s+\w+/m.test(head) && /^func\s+/m.test(head)) return 'go';
  if (/^\s*(?:pub\s+)?(?:fn|struct|enum|trait|impl)\s+/m.test(head)) return 'rust';
  if (/^\s*(?:public|private|protected)\s+(?:class|interface|enum)\s+/m.test(head)) return 'java';
  if (
    /^\s*(?:export\s+)?(?:interface|type|const|let|function|class)\s+/m.test(head) ||
    /:\s*(?:string|number|boolean|void)\b/m.test(head)
  ) {
    return 'ts';
  }
  return 'generic';
}

function codeSections(lines: string[], total: number): SectionRange[] {
  const lang = detectCodeLang(lines, total);
  const patterns = SYMBOL_PATTERNS[lang];
  const hits: Array<{ name: string; line: number; indent: number }> = [];
  for (let i = 0; i < total; i += 1) {
    const line = lines[i] ?? '';
    if (line.trim().length === 0) continue;
    for (const re of patterns) {
      const m = re.exec(line);
      const name = m?.[1];
      if (!name || SYMBOL_STOPWORDS.has(name)) continue;
      hits.push({ name, line: i + 1, indent: leadingSpaces(line) });
      break;
    }
  }
  const out: SectionRange[] = [];
  for (let i = 0; i < hits.length; i += 1) {
    const hit = hits[i];
    if (!hit) continue;
    const next = hits[i + 1];
    const braceEnd = findBraceEnd(lines, hit.line - 1, total);
    const fallbackEnd = next ? next.line - 1 : total;
    const end = braceEnd ?? fallbackEnd;
    out.push({
      name: hit.name,
      startLine: hit.line,
      endLine: Math.max(hit.line, Math.min(total, end)),
      kind: 'symbol',
    });
  }
  return out;
}

function leadingSpaces(line: string): number {
  let n = 0;
  while (n < line.length && (line[n] === ' ' || line[n] === '\t')) n += 1;
  return n;
}

function findBraceEnd(lines: string[], startIdx: number, total: number): number | null {
  let depth = 0;
  let opened = false;
  const limit = Math.min(total, startIdx + 600);
  for (let i = startIdx; i < limit; i += 1) {
    const code = stripLineNoise(lines[i] ?? '');
    for (let c = 0; c < code.length; c += 1) {
      const ch = code[c];
      if (ch === '{') {
        depth += 1;
        opened = true;
      } else if (ch === '}') {
        depth -= 1;
        if (opened && depth === 0) return i + 1;
      }
    }
  }
  return opened ? total : null;
}

function stripLineNoise(line: string): string {
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? '';
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') break;
    if (ch === '#') break;
    out += ch;
  }
  return out;
}

function blockSections(total: number, size: number, prefix: string): SectionRange[] {
  const out: SectionRange[] = [];
  for (let start = 1; start <= total; start += size) {
    const end = Math.min(total, start + size - 1);
    out.push({ name: `${prefix} ${start}-${end}`, startLine: start, endLine: end, kind: 'block' });
  }
  return out;
}

export function locateSection(
  sections: readonly SectionRange[],
  query: string,
): SectionRange | null {
  const q = normalizeName(query);
  if (!q) return null;
  const exact = sections.find((s) => normalizeName(s.name) === q);
  if (exact) return exact;

  const partial = sections.filter((s) => {
    const n = normalizeName(s.name);
    return n.includes(q) || q.includes(n);
  });
  if (partial.length === 1) return partial[0] ?? null;
  if (partial.length > 1) {
    return pickBest(partial, q) ?? partial[0] ?? null;
  }

  const scored = sections
    .map((s) => ({ s, score: tokenOverlap(normalizeName(s.name), q) }))
    .filter((e) => e.score >= 0.5)
    .sort((a, b) => b.score - a.score);
  return scored[0]?.s ?? null;
}

function pickBest(candidates: SectionRange[], q: string): SectionRange | null {
  let best: SectionRange | null = null;
  let bestScore = -1;
  for (const c of candidates) {
    const score = tokenOverlap(normalizeName(c.name), q);
    if (score > bestScore) {
      best = c;
      bestScore = score;
    }
  }
  return best;
}

function normalizeName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/^[#*\s`]+/, '')
    .replace(/[`*\s]+$/, '')
    .replace(/^\d+(?:\.\d+)*[.)、]?\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenOverlap(a: string, b: string): number {
  const ta = new Set(a.split(/[^\p{L}\p{N}_]+/u).filter(Boolean));
  const tb = new Set(b.split(/[^\p{L}\p{N}_]+/u).filter(Boolean));
  if (ta.size === 0 || tb.size === 0) return 0;
  let hit = 0;
  for (const t of ta) if (tb.has(t)) hit += 1;
  return hit / Math.max(ta.size, tb.size);
}

export function sliceSection(content: string, range: SectionRange): string {
  const lines = content.split(/\r?\n/);
  return lines.slice(range.startLine - 1, range.endLine).join('\n');
}

export function formatSectionMap(sections: readonly SectionRange[], max = 20): string {
  const shown = sections.slice(0, max);
  const parts = shown.map((s) => `${s.startLine}-${s.endLine} ${s.name}`);
  if (sections.length > max) parts.push(`+${sections.length - max} more`);
  return parts.join(' | ');
}

export function sectionNames(sections: readonly SectionRange[], max = 20): string[] {
  return sections.slice(0, max).map((s) => s.name);
}
