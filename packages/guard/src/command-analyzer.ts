import type { CommandAnalysis, CommandRiskFlag, PermissionTier } from '@shanhai/contracts';

const ALLOW_PREFIX = [
  'ls ',
  'ls\t',
  'll ',
  'dir ',
  'pwd ',
  'cat ',
  'type ',
  'head ',
  'tail ',
  'wc ',
  'file ',
  'stat ',
  'which ',
  'where ',
  'git status',
  'git diff',
  'git log',
  'git show',
  'git branch',
  'git blame',
  'git ls-files',
  'pnpm test',
  'pnpm lint',
  'pnpm typecheck',
  'pnpm build',
  'pnpm verify',
  'pnpm list',
  'pnpm why',
  'npm test',
  'npm run lint',
  'npm run build',
  'npx tsc --noEmit',
  'node --version',
  'node -e ',
  'vitest ',
  'jest ',
  'eslint ',
  'biome ',
  'tsc ',
  'rg ',
  'fd ',
  'find ',
  'grep ',
  'awk ',
  'sed -n ',
  'sort ',
  'uniq ',
  'cut ',
  'tr ',
  'echo ',
  'printf ',
  'date ',
  'env ',
  'printenv ',
];

const DESTRUCTIVE_PATTERNS: Array<{ re: RegExp; flag: CommandRiskFlag }> = [
  { re: /\brm\s+(-[a-z]*[rf][a-z]*\s+)+/i, flag: 'destructive_rm' },
  { re: /\brmdir\s+\/s/i, flag: 'destructive_rm' },
  { re: /\bdel\s+\/[sfq]/i, flag: 'destructive_rm' },
  { re: /\bRemove-Item\s+.*-Recurse/i, flag: 'destructive_rm' },
  // format 只在「格式化盘符」时命中；PowerShell 的 Format-Table / Format-List 是只读排版，不算破坏
  {
    re: /\b(?:mkfs|diskpart)\b|\bdd\s+if=|\bformat(?:\.(?:exe|com))?\s+[A-Za-z]:/i,
    flag: 'destructive_disk',
  },
  { re: /:\(\)\s*\{.*\};\s*:/, flag: 'destructive_disk' },
  { re: /\bchmod\s+(-R\s+)?777\b/i, flag: 'permission_change' },
  { re: /\bchown\s+-R\b/i, flag: 'permission_change' },
  { re: />\s*\/dev\/sd/i, flag: 'destructive_disk' },
  { re: />\s*[A-Z]:\\/i, flag: 'destructive_disk' },
  { re: /\b(shutdown|reboot|halt|poweroff|taskkill\s+\/f\s+\/im)\b/i, flag: 'destructive_disk' },
  {
    re: /\bgit\s+(push\s+.*(--force|-f)|reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--\s+\.|branch\s+-D)\b/i,
    flag: 'destructive_rm',
  },
  { re: /\bgit\s+stash\s+(drop|clear)\b/i, flag: 'destructive_rm' },
  { re: /\b(npm|pnpm)\s+publish\b/i, flag: 'destructive_rm' },
  {
    re: /\b(curl|wget|Invoke-WebRequest)\b[^\n]*\|\s*(sh|bash|powershell|iex)\b/i,
    flag: 'downloads_script',
  },
  // eval 只在「段首 / 命令分隔符之后」才是求值执行；参数里的目录名（如 packages,apps,eval）不算
  { re: /(?:^|[;&|]\s*|\bsudo\s+)eval\s/i, flag: 'downloads_script' },
  { re: /\bInvoke-Expression\b|\biex\s/i, flag: 'downloads_script' },
  { re: /\b(sudo|su\s-|runas|Start-Process\s+-Verb\s+RunAs)\b/i, flag: 'elevated_shell' },
  { re: /\b(--no-sandbox|--disable-web-security)\b/i, flag: 'elevated_shell' },
  { re: /\bexport\s+\w*(KEY|SECRET|TOKEN|PASSWORD)=\S+/i, flag: 'env_modification' },
];

const SECRET_ENV_PATTERN = /\$\{?(SECRET|TOKEN|KEY|PASSWORD|PASSWD|PWD)\}?/i;
const SUBSHELL_PATTERN = /\$\(.+\)/;
const NETWORK_EXECUTABLE_PATTERN = /(curl|wget|http|Invoke-WebRequest)/i;

export function analyzeCommand(raw: string, _cwd: string): CommandAnalysis {
  const tokens = tokenize(raw);
  const executables = tokens.filter((t) => t.kind === 'word').map((t) => t.value);
  const patternFlags = collectPatternFlags(raw);
  const tokenFlags = collectTokenFlags(tokens, raw, executables);
  const flags: CommandRiskFlag[] = [...patternFlags, ...tokenFlags];
  if (SECRET_ENV_PATTERN.test(raw)) flags.push('env_modification');
  const isDestructive = patternFlags.length > 0;

  return {
    raw,
    normalized: normalize(raw),
    tokens: tokens.map((t) => ({
      kind: t.kind as 'word' | 'quote' | 'op' | 'subshell' | 'redirect',
      value: t.value,
      start: 0,
      end: t.value.length,
    })),
    executables,
    isDestructive,
    riskFactors: flags,
    matchedAllowPrefix: matchAllowPrefix(raw),
    parsedOk: true,
    hasSubshell: hasKind(tokens, 'subshell'),
    hasRedirect: hasKind(tokens, 'redirect'),
    hasSudo: flags.includes('elevated_shell'),
    hasSecretEnv: SECRET_ENV_PATTERN.test(raw),
    suggestedTier: suggestTier(isDestructive, executables.length),
    subshellCount: countKind(tokens, 'subshell'),
    redirectCount: countKind(tokens, 'redirect'),
  };
}

type Token =
  | { kind: 'word'; value: string }
  | { kind: 'op'; value: '&&' | '&' | '||' | '|' | ';' }
  | { kind: 'pipeline'; value: '|' }
  | { kind: 'subshell'; value: string }
  | { kind: 'redirect'; value: string }
  | { kind: 'quote'; value: string };

interface Scan {
  tokens: Token[];
  buf: string;
}

function collectPatternFlags(raw: string): CommandRiskFlag[] {
  const flags: CommandRiskFlag[] = [];
  for (const { re, flag } of DESTRUCTIVE_PATTERNS) {
    if (re.test(raw) && !flags.includes(flag)) flags.push(flag);
  }
  return flags;
}

function collectTokenFlags(
  tokens: readonly Token[],
  raw: string,
  executables: readonly string[],
): CommandRiskFlag[] {
  const flags: CommandRiskFlag[] = [];
  if (hasKind(tokens, 'pipeline') || hasKind(tokens, 'subshell')) flags.push('background_daemon');
  if (hasKind(tokens, 'redirect')) flags.push('background_daemon');
  if (SUBSHELL_PATTERN.test(raw)) flags.push('background_daemon');
  if (executables.some((e) => NETWORK_EXECUTABLE_PATTERN.test(e))) flags.push('network_call');
  return flags;
}

function matchAllowPrefix(raw: string): string | null {
  const trimmed = raw.trimStart();
  for (const prefix of ALLOW_PREFIX) {
    if (trimmed.startsWith(prefix)) return prefix.trimEnd();
  }
  return null;
}

function suggestTier(isDestructive: boolean, executableCount: number): PermissionTier {
  if (isDestructive) return 'destructive';
  return executableCount > 0 ? 'execute' : 'read';
}

function hasKind(tokens: readonly Token[], kind: Token['kind']): boolean {
  return tokens.some((t) => t.kind === kind);
}

function countKind(tokens: readonly Token[], kind: Token['kind']): number {
  return tokens.filter((t) => t.kind === kind).length;
}

export function tokenize(input: string): Token[] {
  const scan: Scan = { tokens: [], buf: '' };
  let i = 0;
  while (i < input.length) {
    i = scanOne(input, i, scan);
  }
  flushWord(scan);
  return scan.tokens;
}

type QuoteState = 'none' | 'single' | 'double';

function flushWord(scan: Scan): void {
  if (scan.buf.length === 0) return;
  scan.tokens.push({ kind: 'word', value: scan.buf });
  scan.buf = '';
}

function scanOne(input: string, i: number, scan: Scan): number {
  const ch = input[i] ?? '';
  if (ch === "'") {
    const quoted = consumeSingleQuoted(input, i);
    scan.buf += quoted.text;
    return quoted.next;
  }
  if (ch === '"') {
    const quoted = consumeDoubleQuoted(input, i);
    scan.buf += quoted.text;
    return quoted.next;
  }
  const special = scanSpecial(input, i);
  if (special !== null) {
    flushWord(scan);
    scan.tokens.push(special.token);
    return special.next;
  }
  if (ch === ' ' || ch === '\t' || ch === '\n') {
    flushWord(scan);
    return i + 1;
  }
  scan.buf += ch;
  return i + 1;
}

interface Quoted {
  text: string;
  next: number;
}

function consumeSingleQuoted(input: string, start: number): Quoted {
  let i = start + 1;
  while (i < input.length) {
    if (input[i] === "'") return { text: input.slice(start, i + 1), next: i + 1 };
    i += 1;
  }
  return { text: input.slice(start), next: input.length };
}

function consumeDoubleQuoted(input: string, start: number): Quoted {
  let i = start + 1;
  while (i < input.length) {
    const c = input[i] ?? '';
    if (c === '"') return { text: input.slice(start, i + 1), next: i + 1 };
    i += c === '\\' ? 2 : 1;
  }
  return { text: input.slice(start), next: input.length };
}

function scanSpecial(input: string, i: number): { token: Token; next: number } | null {
  const ch = input[i] ?? '';
  if (ch === '$' && input[i + 1] === '(') {
    const end = findMatchingParen(input, i + 1);
    return { token: { kind: 'subshell', value: input.slice(i + 2, end) }, next: end + 1 };
  }
  if (ch === '`') {
    const end = input.indexOf('`', i + 1);
    const value = end === -1 ? input.slice(i + 1) : input.slice(i + 1, end);
    return { token: { kind: 'subshell', value }, next: end === -1 ? input.length : end + 1 };
  }
  const pair = input.slice(i, i + 2);
  if (pair === '||') return { token: { kind: 'op', value: '||' }, next: i + 2 };
  if (pair === '&&') return { token: { kind: 'op', value: '&&' }, next: i + 2 };
  // 单个 & 是 cmd 的命令分隔符；2>&1 里的 & 紧跟重定向，不算分隔符
  if (ch === '&' && input[i - 1] !== '>') {
    return { token: { kind: 'op', value: '&' }, next: i + 1 };
  }
  if (ch === '|' || ch === ';') return { token: { kind: 'op', value: ch }, next: i + 1 };
  if (ch === '>' || ch === '<') return { token: { kind: 'redirect', value: ch }, next: i + 1 };
  return null;
}

function findMatchingParen(input: string, openIdx: number): number {
  let depth = 1;
  let quote: QuoteState = 'none';
  let i = openIdx + 1;
  while (i < input.length) {
    if (quote !== 'none') {
      const stepped = stepQuote(input, i, quote);
      quote = stepped.quote;
      i = stepped.next;
      continue;
    }
    if (opensQuote(input, i)) {
      quote = (input[i] ?? '') === "'" ? 'single' : 'double';
      i += 1;
      continue;
    }
    const paren = stepParen(input, i, depth);
    if (paren.closed) return i;
    depth = paren.depth;
    i += 1;
  }
  return input.length - 1;
}

function stepQuote(
  input: string,
  i: number,
  quote: QuoteState,
): { next: number; quote: QuoteState } {
  const c = input[i] ?? '';
  if (quote === 'single') return { next: i + 1, quote: c === "'" ? 'none' : 'single' };
  if (c === '\\') return { next: i + 2, quote: 'double' };
  if (c === '"') return { next: i, quote: 'none' };
  return { next: i + 1, quote: 'double' };
}

function opensQuote(input: string, i: number): boolean {
  const c = input[i] ?? '';
  return c === "'" || c === '"';
}

function stepParen(input: string, i: number, depth: number): { depth: number; closed: boolean } {
  const c = input[i] ?? '';
  if (c === '(') return { depth: depth + 1, closed: false };
  if (c !== ')') return { depth, closed: false };
  const next = depth - 1;
  return { depth: next, closed: next === 0 };
}

function normalize(input: string): string {
  return input.replace(/\s+/g, ' ').replace(/\s+$/, '').trim();
}

export function detectDestructive(raw: string): boolean {
  return DESTRUCTIVE_PATTERNS.some(({ re }) => re.test(raw));
}
