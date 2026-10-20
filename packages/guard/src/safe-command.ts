import { analyzeCommand, tokenize } from './command-analyzer.ts';

type Token = ReturnType<typeof tokenize>[number];

/**
 * 只读命令自动放行白名单。
 *
 * 设计原则：**保守**。只放行「明显不会改文件、不会执行任意代码、不会访问网络」的命令；
 * 构建 / 测试 / 包管理器脚本 / 解释器 -e 一律不放行（它们能执行任意代码）。
 * 任何重定向（stderr 重定向除外）、subshell、`;`、`||`、破坏性参数都会退回人工确认。
 */
const SAFE_EXECUTABLES: ReadonlySet<string> = new Set([
  // POSIX 只读
  'ls',
  'll',
  'pwd',
  'cat',
  'head',
  'tail',
  'wc',
  'file',
  'stat',
  'which',
  'grep',
  'rg',
  'fd',
  'find',
  'tree',
  'du',
  'df',
  'cut',
  'tr',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'echo',
  'printf',
  'whoami',
  'uname',
  'printenv',
  // Windows 只读
  'dir',
  'type',
  'where',
  'findstr',
  'more',
  'ver',
  'systeminfo',
  'ipconfig',
  'netstat',
  'tasklist',
  'tree',
  // 目录切换（只改 cwd；后面接的危险命令由分段检查拦截）
  'cd',
  // PowerShell 只读 cmdlet
  'get-childitem',
  'get-content',
  'get-item',
  'get-itemproperty',
  'get-location',
  'get-command',
  'get-help',
  'get-process',
  'get-service',
  'get-date',
  'select-string',
  'select-object',
  'sort-object',
  'measure-object',
  'format-table',
  'format-list',
  'out-string',
  'test-path',
  'write-output',
  'resolve-path',
  'split-path',
  'join-path',
]);

const SAFE_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'status',
  'diff',
  'log',
  'show',
  'blame',
  'ls-files',
  'rev-parse',
  'describe',
  'shortlog',
  'whatchanged',
]);

const SAFE_PACKAGE_SUBCOMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['pnpm', new Set(['list', 'ls', 'why', 'outdated'])],
  ['npm', new Set(['ls', 'list', 'outdated'])],
  ['yarn', new Set(['list', 'why', 'outdated'])],
]);

const DANGEROUS_FIND_ARGS = /(?:^|\s)-(?:delete|exec|execdir|ok|okdir|fprint|fprintf|fls)(?:\s|$)/i;
const DANGEROUS_SHELL_TEXT = /\$\(|`|\{|\}|<\s*\(/;

/** 某些「只读」命令仍带可写文件 / 执行外部程序的参数，按命令单独拦截。 */
const UNSAFE_ARG_RULES: ReadonlyMap<string, RegExp> = new Map([
  // git log/diff/show --output=<file> 会写文件
  ['git', /^(?:--output(?:=|$)|-o$)/i],
  // ripgrep --pre <cmd> 会执行任意命令
  ['rg', /^--pre(?:-glob)?(?:=|$)/i],
  // fd -x / -X 会执行任意命令
  ['fd', /^(?:-[a-zA-Z]*x|--exec(?:-batch)?(?:=|$))/i],
]);

/** 去掉「只写 stderr」的重定向，避免 2>nul / 2>&1 被误判成写文件。 */
function stripStderrRedirects(raw: string): string {
  return raw
    .replace(/\s*2>\s*(?:nul|\/dev\/null)\b/gi, '')
    .replace(/\s*2>&1\b/g, '')
    .trim();
}

function executableName(value: string): string {
  let v = value.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1);
  }
  const base = v.replace(/\\/g, '/').split('/').pop() ?? v;
  return base.replace(/\.exe$/i, '').toLowerCase();
}

function splitSegments(tokens: readonly Token[]): Token[][] {
  const out: Token[][] = [];
  let cur: Token[] = [];
  for (const t of tokens) {
    if (t.kind === 'op' || t.kind === 'pipeline') {
      if (cur.length > 0) out.push(cur);
      cur = [];
      continue;
    }
    cur.push(t);
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

function isSafeSegment(tokens: readonly Token[]): boolean {
  const words = tokens.filter((t) => t.kind === 'word' || t.kind === 'quote');
  if (words.length === 0) return false;

  const exe = executableName(words[0]?.value ?? '');
  const unsafeRule = UNSAFE_ARG_RULES.get(exe);
  if (unsafeRule && words.some((w) => unsafeRule.test(w.value))) return false;

  if (exe === 'git') {
    const sub = (words[1]?.value ?? '').toLowerCase();
    if (!SAFE_GIT_SUBCOMMANDS.has(sub)) return false;
    // 分支删除 / 强制操作一律人工确认
    return !words.some((w) => /^-(?:d|D|f|force)$/i.test(w.value));
  }

  const pkgSubs = SAFE_PACKAGE_SUBCOMMANDS.get(exe);
  if (pkgSubs) {
    return pkgSubs.has((words[1]?.value ?? '').toLowerCase());
  }

  if (exe === 'find') {
    return !words.some((w) => DANGEROUS_FIND_ARGS.test(` ${w.value}`));
  }

  // tar 只允许列表（t/tf）；解压 / 创建会写文件
  if (exe === 'tar') {
    const flags = words[1]?.value.replace(/^-+/, '') ?? '';
    return /^t[a-z]*$/i.test(flags);
  }

  return SAFE_EXECUTABLES.has(exe);
}

/**
 * 是否为可自动放行的只读命令。
 *
 * 只用于 `tier=execute` 且没有越界 / 敏感 findings 的 run_command；
 * 无法确定时返回 false（走人工确认），不追求覆盖率。
 */
export function isSafeReadonlyCommand(raw: string): boolean {
  const command = stripStderrRedirects(raw);
  if (command.length === 0) return false;
  // PowerShell 脚本块 / 子表达式 / 反引号都可能执行任意代码
  if (DANGEROUS_SHELL_TEXT.test(command)) return false;

  const analysis = analyzeCommand(command, '');
  if (analysis.isDestructive) return false;
  if (analysis.hasSubshell || analysis.hasSecretEnv) return false;

  const tokens = tokenize(command);
  if (tokens.some((t) => t.kind === 'subshell')) return false;
  if (tokens.some((t) => t.kind === 'redirect')) return false;
  if (tokens.some((t) => t.kind === 'op' && (t.value === ';' || t.value === '||'))) return false;

  const segments = splitSegments(tokens);
  if (segments.length === 0) return false;
  return segments.every((segment) => isSafeSegment(segment));
}
