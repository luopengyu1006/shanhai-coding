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
  { re: /\b(?:mkfs|diskpart|format(?:\.exe)?)\b|\bdd\s+if=/i, flag: 'destructive_disk' },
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
  { re: /\b(npm|pnpm)\s+publish\b/i, flag: 'destructive_rm' },
  {
    re: /\b(curl|wget|Invoke-WebRequest)\b[^\n]*\|\s*(sh|bash|powershell|iex)\b/i,
    flag: 'downloads_script',
  },
  { re: /\beval\s/i, flag: 'downloads_script' },
  { re: /\bInvoke-Expression\b|\biex\s/i, flag: 'downloads_script' },
  { re: /\b(sudo|su\s-|runas|Start-Process\s+-Verb\s+RunAs)\b/i, flag: 'elevated_shell' },
  { re: /\b(--no-sandbox|--disable-web-security)\b/i, flag: 'elevated_shell' },
  { re: /\bexport\s+\w*(KEY|SECRET|TOKEN|PASSWORD)=\S+/i, flag: 'env_modification' },
];

const SECRET_ENV_PATTERN = /\$\{?(SECRET|TOKEN|KEY|PASSWORD|PASSWD|PWD)\}?/i;

export function analyzeCommand(raw: string, _cwd: string): CommandAnalysis {
  const tokens = tokenize(raw);
  const executables = tokens.filter((t) => t.kind === 'word').map((t) => t.value);

  const flags: CommandRiskFlag[] = [];
  let isDestructive = false;
  let matchedAllowPrefix: string | null = null;

  for (const { re, flag } of DESTRUCTIVE_PATTERNS) {
    if (re.test(raw)) {
      isDestructive = true;
      if (!flags.includes(flag)) flags.push(flag);
    }
  }

  if (tokens.some((t) => t.kind === 'pipeline' || t.kind === 'subshell'))
    flags.push('background_daemon');
  if (tokens.some((t) => t.kind === 'redirect')) flags.push('background_daemon');
  if (/\$\(.+\)/.test(raw)) flags.push('background_daemon');
  if (executables.some((e) => /(curl|wget|http|Invoke-WebRequest)/i.test(e)))
    flags.push('network_call');

  for (const prefix of ALLOW_PREFIX) {
    if (raw.trimStart().startsWith(prefix)) {
      matchedAllowPrefix = prefix.trimEnd();
      break;
    }
  }

  if (SECRET_ENV_PATTERN.test(raw)) flags.push('env_modification');

  const suggestedTier: PermissionTier = isDestructive
    ? 'destructive'
    : executables.length > 0
      ? 'execute'
      : 'read';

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
    matchedAllowPrefix,
    parsedOk: true,
    hasSubshell: tokens.some((t) => t.kind === 'subshell'),
    hasRedirect: tokens.some((t: { kind: string }) => t.kind === 'redirect'),
    hasSudo: flags.includes('elevated_shell'),
    hasSecretEnv: SECRET_ENV_PATTERN.test(raw),
    suggestedTier,
    subshellCount: tokens.filter((t) => t.kind === 'subshell').length,
    redirectCount: tokens.filter((t: { kind: string }) => t.kind === 'redirect').length,
  };
}

type Token =
  | { kind: 'word'; value: string }
  | { kind: 'op'; value: '&&' | '||' | '|' | ';' }
  | { kind: 'pipeline'; value: '|' }
  | { kind: 'subshell'; value: string }
  | { kind: 'redirect'; value: string }
  | { kind: 'quote'; value: string };

export function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let buf = '';
  let inSingle = false;
  let inDouble = false;

  const flush = () => {
    if (buf.length > 0) {
      tokens.push({ kind: 'word', value: buf });
      buf = '';
    }
  };

  while (i < input.length) {
    const ch = input[i] ?? '';
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
        buf += ch;
        i += 1;
        continue;
      }
      buf += ch;
      i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
        buf += ch;
        i += 1;
        continue;
      }
      if (ch === '\\') {
        buf += ch + (input[i + 1] ?? '');
        i += 2;
        continue;
      }
      buf += ch;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      buf += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      buf += ch;
      i += 1;
      continue;
    }
    if (ch === '$' && input[i + 1] === '(') {
      flush();
      const end = findMatchingParen(input, i + 1);
      const inner = input.slice(i + 2, end);
      tokens.push({ kind: 'subshell', value: inner });
      i = end + 1;
      continue;
    }
    if (ch === '`') {
      flush();
      const end = input.indexOf('`', i + 1);
      const inner = end === -1 ? input.slice(i + 1) : input.slice(i + 1, end);
      tokens.push({ kind: 'subshell', value: inner });
      i = end === -1 ? input.length : end + 1;
      continue;
    }
    if (ch === '|' && input[i + 1] === '|') {
      flush();
      tokens.push({ kind: 'op', value: '||' });
      i += 2;
      continue;
    }
    if (ch === '&' && input[i + 1] === '&') {
      flush();
      tokens.push({ kind: 'op', value: '&&' });
      i += 2;
      continue;
    }
    if (ch === '|' || ch === ';') {
      flush();
      tokens.push({ kind: 'op', value: ch });
      i += 1;
      continue;
    }
    if (ch === '>' || ch === '<') {
      flush();
      tokens.push({ kind: 'redirect', value: ch });
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n') {
      flush();
      i += 1;
      continue;
    }
    buf += ch;
    i += 1;
  }
  flush();
  return tokens;
}

function findMatchingParen(input: string, openIdx: number): number {
  let depth = 1;
  let i = openIdx + 1;
  let inSingle = false;
  let inDouble = false;
  while (i < input.length) {
    const c = input[i] ?? '';
    if (inSingle) {
      if (c === "'") inSingle = false;
      i += 1;
      continue;
    }
    if (inDouble) {
      if (c === '\\') i += 2;
      else if (c === '"') inDouble = false;
      else i += 1;
      continue;
    }
    if (c === "'") {
      inSingle = true;
      i += 1;
      continue;
    }
    if (c === '"') {
      inDouble = true;
      i += 1;
      continue;
    }
    if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return input.length - 1;
}

function normalize(input: string): string {
  return input.replace(/\s+/g, ' ').replace(/\s+$/, '').trim();
}

export function detectDestructive(raw: string): boolean {
  return DESTRUCTIVE_PATTERNS.some(({ re }) => re.test(raw));
}
