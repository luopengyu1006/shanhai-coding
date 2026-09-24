// SPEC §3.5 / §8 tree-sitter 集成：WASM 加载 + 主流语言 grammar
// 主流 12 种 grammar（按 §8.3 codeintel_* 覆盖）：
//   ts / tsx / js / jsx / py / go / rs / java / json / yaml / md / sh / css / html
//
// 设计：抽象 ParserBackend 接口；M2 默认 fallback 实现使用轻量正则定位（无原生依赖）；
// 生产可在 M3 切到 web-tree-sitter + tree-sitter-wasms（已在 §3.5 白名单）。
// 调用方无需感知后端差异。

export type Language =
  | 'typescript'
  | 'tsx'
  | 'javascript'
  | 'jsx'
  | 'python'
  | 'go'
  | 'rust'
  | 'java'
  | 'json'
  | 'yaml'
  | 'markdown'
  | 'shell'
  | 'css'
  | 'html'
  | 'unknown';

export const SUPPORTED_LANGUAGES: readonly Language[] = [
  'typescript',
  'tsx',
  'javascript',
  'jsx',
  'python',
  'go',
  'rust',
  'java',
  'json',
  'yaml',
  'markdown',
  'shell',
  'css',
  'html',
];

export interface SyntaxNode {
  type: string;
  startLine: number;
  endLine: number;
  startColumn: number;
  endColumn: number;
  text: string;
  named: boolean;
  fields: Record<string, SyntaxNode>;
}

export interface ParseResult {
  language: Language;
  root: SyntaxNode;
  symbols: ParsedSymbol[];
  parseOk: boolean;
}

export interface ParsedSymbol {
  name: string;
  kind:
    | 'function'
    | 'class'
    | 'method'
    | 'variable'
    | 'interface'
    | 'type'
    | 'enum'
    | 'const'
    | 'import'
    | 'export';
  container: string | null;
  startLine: number;
  endLine: number;
  signature: string;
}

export interface ParserBackend {
  readonly id: string;
  parse(source: string, language: Language): Promise<ParseResult>;
  supported(language: Language): boolean;
}

export interface WebTreeSitterBackendInit {
  loadLanguage: (lang: Language) => Promise<unknown>;
}

export interface WebTreeSitterBackendOptions {
  init?: WebTreeSitterBackendInit;
  treeSitter?: (() => Promise<unknown>) | null;
}

export interface TreeNode {
  type: string;
  startPosition: { row: number; column: number };
  endPosition: { row: number; column: number };
  startIndex: number;
  endIndex: number;
  text: string;
  childForFieldName(name: string): TreeNode | null;
  namedChildren: TreeNode[];
}

export interface TreeSitterLike {
  parse(input: string): { rootNode: TreeNode };
}

export function detectLanguage(filePath: string): Language {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.ts') && !lower.endsWith('.d.ts')) return 'typescript';
  if (lower.endsWith('.tsx')) return 'tsx';
  if (lower.endsWith('.js') || lower.endsWith('.cjs') || lower.endsWith('.mjs'))
    return 'javascript';
  if (lower.endsWith('.jsx')) return 'jsx';
  if (lower.endsWith('.py') || lower.endsWith('.pyi')) return 'python';
  if (lower.endsWith('.go')) return 'go';
  if (lower.endsWith('.rs')) return 'rust';
  if (lower.endsWith('.java')) return 'java';
  if (lower.endsWith('.json')) return 'json';
  if (lower.endsWith('.yml') || lower.endsWith('.yaml')) return 'yaml';
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'markdown';
  if (lower.endsWith('.sh') || lower.endsWith('.bash') || lower.endsWith('.zsh')) return 'shell';
  if (lower.endsWith('.css')) return 'css';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html';
  return 'unknown';
}

export class RegexBackend implements ParserBackend {
  readonly id = 'regex-fallback';
  parse(source: string, language: Language): Promise<ParseResult> {
    const symbols = extractSymbols(source, language);
    const lines = source.split('\n');
    const root: SyntaxNode = {
      type: 'program',
      startLine: 0,
      endLine: lines.length - 1,
      startColumn: 0,
      endColumn: lines[lines.length - 1]?.length ?? 0,
      text: source,
      named: true,
      fields: {},
    };
    return Promise.resolve({ language, root, symbols, parseOk: true });
  }
  supported(_language: Language): boolean {
    return true;
  }
}

export class WebTreeSitterBackend implements ParserBackend {
  readonly id = 'web-tree-sitter';
  private cache = new Map<Language, unknown>();
  private readonly opts: WebTreeSitterBackendOptions;

  constructor(opts: WebTreeSitterBackendOptions = {}) {
    this.opts = opts;
  }

  supported(language: Language): boolean {
    return language !== 'unknown';
  }

  async parse(source: string, language: Language): Promise<ParseResult> {
    if (!this.opts.init || !this.opts.treeSitter) {
      return new RegexBackend().parse(source, language);
    }
    const lang = await this.ensureLanguage(language);
    const ts = (await this.opts.treeSitter()) as { new (): unknown } | null;
    if (!ts) return new RegexBackend().parse(source, language);
    const parser = new (
      ts as new () => {
        parse(input: string): { rootNode: TreeNode };
        setLanguage?(lang: unknown): void;
      }
    )();
    parser.setLanguage?.(lang);
    const tree = parser.parse(source);
    const symbols = traverseTree(tree.rootNode, source);
    return { language, root: toSyntaxNode(tree.rootNode), symbols, parseOk: true };
  }

  private async ensureLanguage(language: Language): Promise<unknown> {
    const hit = this.cache.get(language);
    if (hit) return hit;
    const lang = await this.opts.init?.loadLanguage(language);
    this.cache.set(language, lang);
    return lang;
  }
}

function toSyntaxNode(n: TreeNode): SyntaxNode {
  return {
    type: n.type,
    startLine: n.startPosition.row,
    endLine: n.endPosition.row,
    startColumn: n.startPosition.column,
    endColumn: n.endPosition.column,
    text: n.text,
    named: true,
    fields: {},
  };
}

function traverseTree(root: TreeNode, source: string): ParsedSymbol[] {
  const out: ParsedSymbol[] = [];
  function visit(node: TreeNode, container: string | null): void {
    if (
      node.type === 'function_declaration' ||
      node.type === 'function_definition' ||
      node.type === 'function_item' ||
      node.type === 'method_declaration'
    ) {
      const name = node.childForFieldName('name')?.text ?? '';
      out.push({
        name,
        kind: 'function',
        container,
        startLine: node.startPosition.row,
        endLine: node.endPosition.row,
        signature: source.slice(node.startIndex, node.endIndex).split('\n')[0]?.slice(0, 200) ?? '',
      });
    } else if (
      node.type === 'class_declaration' ||
      node.type === 'class_definition' ||
      node.type === 'struct_item'
    ) {
      const name = node.childForFieldName('name')?.text ?? '';
      out.push({
        name,
        kind: 'class',
        container,
        startLine: node.startPosition.row,
        endLine: node.endPosition.row,
        signature: `class ${name}`,
      });
    }
    for (const c of node.namedChildren) visit(c, node.childForFieldName('name')?.text ?? container);
  }
  visit(root, null);
  return out;
}

export function extractSymbols(source: string, language: Language): ParsedSymbol[] {
  switch (language) {
    case 'typescript':
    case 'tsx':
    case 'javascript':
    case 'jsx':
      return extractJsLikeSymbols(source);
    case 'python':
      return extractPythonSymbols(source);
    case 'go':
      return extractGoSymbols(source);
    case 'rust':
      return extractRustSymbols(source);
    case 'java':
      return extractJavaSymbols(source);
    case 'json':
    case 'yaml':
    case 'markdown':
    case 'shell':
    case 'css':
    case 'html':
      return [];
    default:
      return [];
  }
}

function lineAt(source: string, lineIdx: number): string {
  return source.split('\n')[lineIdx] ?? '';
}

function extractJsLikeSymbols(source: string): ParsedSymbol[] {
  const out: ParsedSymbol[] = [];
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const ln = lines[i] ?? '';
    const fnDecl = /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/.exec(ln);
    if (fnDecl) {
      out.push({
        name: fnDecl[1] ?? '',
        kind: 'function',
        container: null,
        startLine: i,
        endLine: i,
        signature: ln.trim().slice(0, 200),
      });
      continue;
    }
    const classDecl = /^(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(ln);
    if (classDecl) {
      out.push({
        name: classDecl[1] ?? '',
        kind: 'class',
        container: null,
        startLine: i,
        endLine: i,
        signature: ln.trim().slice(0, 200),
      });
      continue;
    }
    const ifaceDecl = /^(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/.exec(ln);
    if (ifaceDecl) {
      out.push({
        name: ifaceDecl[1] ?? '',
        kind: 'interface',
        container: null,
        startLine: i,
        endLine: i,
        signature: ln.trim().slice(0, 200),
      });
      continue;
    }
    const typeDecl = /^(?:export\s+)?type\s+([A-Za-z_$][\w$]*)/.exec(ln);
    if (typeDecl) {
      out.push({
        name: typeDecl[1] ?? '',
        kind: 'type',
        container: null,
        startLine: i,
        endLine: i,
        signature: ln.trim().slice(0, 200),
      });
      continue;
    }
    const methodDecl = /^\s+(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(/.exec(ln);
    if (methodDecl && /^\s/.test(ln) && !ln.includes('=>')) {
      out.push({
        name: methodDecl[1] ?? '',
        kind: 'method',
        container: '(class)',
        startLine: i,
        endLine: i,
        signature: ln.trim().slice(0, 200),
      });
    }
  }
  return out;
}

function extractPythonSymbols(source: string): ParsedSymbol[] {
  const out: ParsedSymbol[] = [];
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const ln = lines[i] ?? '';
    const m = /^(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(ln);
    if (m) {
      out.push({
        name: m[1] ?? '',
        kind: 'function',
        container: null,
        startLine: i,
        endLine: i,
        signature: ln.trim().slice(0, 200),
      });
    }
    const c = /^class\s+([A-Za-z_]\w*)/.exec(ln);
    if (c) {
      out.push({
        name: c[1] ?? '',
        kind: 'class',
        container: null,
        startLine: i,
        endLine: i,
        signature: ln.trim().slice(0, 200),
      });
    }
  }
  return out;
}

function extractGoSymbols(source: string): ParsedSymbol[] {
  const out: ParsedSymbol[] = [];
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const ln = lines[i] ?? '';
    const m = /^func\s+(?:\([^)]+\)\s+)?([A-Za-z_]\w*)/.exec(ln);
    if (m)
      out.push({
        name: m[1] ?? '',
        kind: 'function',
        container: null,
        startLine: i,
        endLine: i,
        signature: ln.trim().slice(0, 200),
      });
    const c = /^(?:type\s+)?struct\s+([A-Za-z_]\w*)/.exec(ln);
    if (c)
      out.push({
        name: c[1] ?? '',
        kind: 'class',
        container: null,
        startLine: i,
        endLine: i,
        signature: ln.trim().slice(0, 200),
      });
  }
  return out;
}

function extractRustSymbols(source: string): ParsedSymbol[] {
  const out: ParsedSymbol[] = [];
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const ln = lines[i] ?? '';
    const m = /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/.exec(ln);
    if (m)
      out.push({
        name: m[1] ?? '',
        kind: 'function',
        container: null,
        startLine: i,
        endLine: i,
        signature: ln.trim().slice(0, 200),
      });
    const c = /^\s*(?:pub\s+)?struct\s+([A-Za-z_]\w*)/.exec(ln);
    if (c)
      out.push({
        name: c[1] ?? '',
        kind: 'class',
        container: null,
        startLine: i,
        endLine: i,
        signature: ln.trim().slice(0, 200),
      });
    const e = /^\s*(?:pub\s+)?enum\s+([A-Za-z_]\w*)/.exec(ln);
    if (e)
      out.push({
        name: e[1] ?? '',
        kind: 'enum',
        container: null,
        startLine: i,
        endLine: i,
        signature: ln.trim().slice(0, 200),
      });
  }
  return out;
}

function extractJavaSymbols(source: string): ParsedSymbol[] {
  const out: ParsedSymbol[] = [];
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const ln = lines[i] ?? '';
    const m =
      /^\s*(?:public\s+|private\s+|protected\s+)?(?:static\s+)?[\w<>,\s[\]]+\s+([A-Za-z_]\w*)\s*\(/.exec(
        ln,
      );
    if (m && !/^(?:if|for|while|switch|catch|return|throw|new)\b/.test(ln.trim())) {
      out.push({
        name: m[1] ?? '',
        kind: 'method',
        container: '(class)',
        startLine: i,
        endLine: i,
        signature: ln.trim().slice(0, 200),
      });
    }
    const c =
      /^\s*(?:public\s+|private\s+|protected\s+)?(?:abstract\s+|final\s+)?class\s+([A-Za-z_]\w*)/.exec(
        ln,
      );
    if (c)
      out.push({
        name: c[1] ?? '',
        kind: 'class',
        container: null,
        startLine: i,
        endLine: i,
        signature: ln.trim().slice(0, 200),
      });
    const i2 = /^\s*(?:public\s+|private\s+|protected\s+)?interface\s+([A-Za-z_]\w*)/.exec(ln);
    if (i2)
      out.push({
        name: i2[1] ?? '',
        kind: 'interface',
        container: null,
        startLine: i,
        endLine: i,
        signature: ln.trim().slice(0, 200),
      });
  }
  return out;
}

void lineAt;
