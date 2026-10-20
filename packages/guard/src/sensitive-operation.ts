import type {
  CommandRiskFlag,
  PermissionTier,
  SensitiveFinding,
  SensitivityKind,
  SensitivitySeverity,
} from '@shanhai/contracts';
import { analyzeCommand, tokenize } from './command-analyzer.ts';
import type { WorkspaceBinder } from './workspace.ts';

/** 参数里可能承载路径的键。工具新增路径字段时在此登记即可被统一扫描。 */
const PATH_ARG_KEYS = [
  'path',
  'cwd',
  'paths',
  'targets',
  'file',
  'files',
  'dir',
  'dirs',
  'script',
  'entry',
  'destination',
  'source',
] as const;

/** 可执行脚本 / 二进制后缀：命中即视为「执行外部脚本」而不是普通越界访问 */
const SCRIPT_EXT =
  /\.(?:sh|bash|zsh|fish|ps1|psm1|bat|cmd|js|mjs|cjs|ts|mts|cts|py|rb|pl|php|jar|lua|exe|dll|com)$/i;

/** 命令内联求值：解释器 + 代码参数 */
const INLINE_CODE_RE =
  /\b(?:node|python3?|py|ruby|perl|php|powershell|pwsh|cmd|bash|sh|zsh)\b[^\n]*?\s(?:-e|-c|-p|--eval|--print|-Command|-EncodedCommand)\b/i;

const RISK_TO_FINDING: Partial<
  Record<CommandRiskFlag, { kind: SensitivityKind; severity: SensitivitySeverity; detail: string }>
> = {
  elevated_shell: {
    kind: 'privilege_escalation',
    severity: 'critical',
    detail: '命令请求提权（sudo / runas / 关闭沙箱），必须人工确认',
  },
  destructive_rm: {
    kind: 'destructive_command',
    severity: 'critical',
    detail: '命令包含删除 / 强制覆盖 / 强推等破坏性操作',
  },
  destructive_disk: {
    kind: 'destructive_command',
    severity: 'critical',
    detail: '命令包含磁盘级破坏性操作',
  },
  downloads_script: {
    kind: 'remote_code_pipe',
    severity: 'critical',
    detail: '命令从网络下载内容并直接执行 / eval',
  },
  permission_change: {
    kind: 'privilege_escalation',
    severity: 'critical',
    detail: '命令修改文件权限（chmod / chown）',
  },
};

export interface SensitiveScanInput {
  toolName: string;
  tier: PermissionTier;
  args: Record<string, unknown> | undefined;
  binder: WorkspaceBinder;
}

/**
 * 扫描一次工具调用是否触碰敏感边界。
 *
 * 判定分三源：
 *   1) 参数中的路径字段（path / cwd / script …）是否越出绑定目录
 *   2) shell 命令中的绝对路径、`..` 上跳、外部脚本
 *   3) 命令自身的风险模式（提权 / 破坏性 / 远程代码）
 */
export function scanSensitiveOperations(input: SensitiveScanInput): SensitiveFinding[] {
  const findings: SensitiveFinding[] = [];
  for (const p of collectPathArgs(input.args)) {
    const outside = outsideFinding(input.binder, p, input.tier);
    if (outside) findings.push(outside);
  }
  const command = typeof input.args?.['command'] === 'string' ? input.args['command'] : null;
  if (command) {
    findings.push(...scanCommand(command, input.binder, commandCwd(input.args)));
  }
  return dedupe(findings);
}

/** 单个路径是否越界；供 Guard 的 isOutsideWorkspace 复用同一套判定 */
export function outsideFinding(
  binder: WorkspaceBinder,
  p: string,
  tier: PermissionTier,
  base?: string,
): SensitiveFinding | null {
  if (binder.contains(p, base)) return null;
  const severity: SensitivitySeverity = tier === 'read' ? 'elevated' : 'critical';
  return {
    kind: 'outside_workspace',
    severity,
    detail: `路径越出绑定目录：${p}`,
    subject: p,
  };
}

function collectPathArgs(args: Record<string, unknown> | undefined): string[] {
  if (!args) return [];
  const out: string[] = [];
  for (const key of PATH_ARG_KEYS) {
    const v = args[key];
    if (typeof v === 'string' && v.trim() !== '') out.push(v);
    if (Array.isArray(v)) {
      for (const item of v) if (typeof item === 'string' && item !== '') out.push(item);
    }
  }
  return out;
}

function commandCwd(args: Record<string, unknown> | undefined): string | undefined {
  const cwd = args?.['cwd'];
  return typeof cwd === 'string' && cwd !== '' ? cwd : undefined;
}

function scanCommand(
  command: string,
  binder: WorkspaceBinder,
  cwd: string | undefined,
): SensitiveFinding[] {
  const findings: SensitiveFinding[] = [];
  const analysis = analyzeCommand(command, cwd ?? binder.root);

  for (const flag of analysis.riskFactors) {
    const mapped = RISK_TO_FINDING[flag];
    if (mapped) {
      findings.push({ ...mapped, subject: command });
    }
  }

  if (INLINE_CODE_RE.test(command) && !findings.some((f) => f.kind === 'remote_code_pipe')) {
    findings.push({
      kind: 'inline_interpreter',
      severity: 'elevated',
      detail: '命令通过解释器内联执行代码，无法静态审查内容',
      subject: command,
    });
  }

  const cwdBase = cwd ? binder.resolve(cwd) : binder.root;
  findings.push(...scanCommandPaths(command, binder, cwdBase));
  return findings;
}

/**
 * 抽取命令中的路径候选并判定越界。
 *   只认「看起来就是路径」的 token（绝对路径 / ./ ../ ~），避免把
 *   `git commit -m "fix a/b"` 这类普通文本误判成路径。
 */
function scanCommandPaths(
  command: string,
  binder: WorkspaceBinder,
  cwdBase: string,
): SensitiveFinding[] {
  const tokens = tokenize(command).filter((t) => t.kind === 'word');
  const findings: SensitiveFinding[] = [];
  let executableSeen = false;

  for (const token of tokens) {
    const raw = stripQuotes(token.value);
    if (raw === '' || raw.startsWith('-') || raw.includes('://') || /[*?]/.test(raw)) continue;

    // 管道 / 重定向 / && 之后仍按 token 顺序推进，第一个非选项词视为可执行体
    const isExec = !executableSeen;
    if (isExec) executableSeen = true;

    if (!looksLikePath(raw)) continue;
    const abs = binder.resolve(raw, cwdBase);
    if (binder.contains(abs)) continue;

    const isScript = SCRIPT_EXT.test(raw);
    const severity: SensitivitySeverity = isScript || isExec ? 'critical' : 'elevated';
    findings.push({
      kind: isScript || isExec ? 'external_script' : 'outside_workspace',
      severity,
      detail: isScript ? `命令执行绑定目录外的脚本：${raw}` : `命令引用了绑定目录外的路径：${raw}`,
      subject: raw,
    });
  }
  return findings;
}

function looksLikePath(token: string): boolean {
  if (/^[A-Za-z]:[\\/]/.test(token)) return true;
  if (token.startsWith('/') || token.startsWith('\\')) return true;
  if (/^\.{1,2}[\\/]/.test(token)) return true;
  if (token === '..' || token === '.' || token.startsWith('~')) return true;
  return false;
}

function stripQuotes(s: string): string {
  const first = s[0];
  if ((first === '"' || first === "'") && s.endsWith(first)) return s.slice(1, -1);
  return s;
}

function dedupe(findings: SensitiveFinding[]): SensitiveFinding[] {
  const seen = new Set<string>();
  const out: SensitiveFinding[] = [];
  for (const f of findings) {
    const key = `${f.kind}|${f.subject ?? f.detail}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
  }
  return out;
}
