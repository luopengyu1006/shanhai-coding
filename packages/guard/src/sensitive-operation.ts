import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  CommandRiskFlag,
  PathVerdict,
  PermissionTier,
  SensitiveFinding,
  SensitivityKind,
  SensitivitySeverity,
} from '@shanhai/contracts';
import { analyzeCommand, tokenize } from './command-analyzer.ts';
import { isWorkingDirPath } from './boundary-scope.ts';
import { type ExecutionPlan, nearestExistingAncestor, type PlannedPath } from './execution-plan.ts';
import type { PathGuard } from './path-guard.ts';
import { isPathInside, normalizePath } from './paths.ts';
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
export const SCRIPT_EXT =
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

const HARD_SECRET_PATH = /(?:^|\/)\.(?:ssh|aws|gnupg|kube)(?:\/|$)/;
const CONFIG_SECRET_PATH = /(?:^|\/)\.config(?:\/|$)/;

export interface PlanScanInput {
  plan: ExecutionPlan;
  binder: WorkspaceBinder;
  pathGuard?: PathGuard;
  /**
   * 受信任写根（技能 / 用户级配置目录）。
   *   只对「工具声明了 effects」的写路径生效：声明路径落在这些根内时不算越界。
   *   未声明 effects 的工具（write_file / run_command）仍按工作区边界判定。
   */
  trustedWriteRoots?: readonly string[];
}

/** 声明式写入且落在受信任根内 → 不产出 outside_workspace */
function isTrustedDeclaredWrite(path: PlannedPath, roots: readonly string[]): boolean {
  if (roots.length === 0) return false;
  if (path.intent !== 'write') return false;
  if (!path.source.startsWith('effects:')) return false;
  return roots.some((root) => isPathInside(root, path.absolute));
}

/**
 * 基于「执行计划」的敏感判定：真实读写路径 + 命令语义。
 *   与 scanSensitiveOperations 的区别：
 *   - 路径来自工具语义解析（apply_patch 正文、git workspaceRoot、cd / 重定向），
 *     而不是只看 args 里的固定键名；
 *   - 路径经过 PathGuard 的 realpath / symlink / 系统目录检查；
 *   - 命令按段解析（cd 影响后续段、重定向识别写目标）。
 */
export function scanExecutionPlan(input: PlanScanInput): SensitiveFinding[] {
  const { plan, binder, pathGuard } = input;
  const trustedWriteRoots = input.trustedWriteRoots ?? [];
  const findings: SensitiveFinding[] = [];
  const usePathGuard = pathGuard !== undefined && existsSync(binder.root);

  for (const p of plan.paths) {
    // cwd / cd 只描述「在哪里执行」，本身不读写任何文件：
    //   把它当作越界路径会让「工作区外目录里跑一条只读命令」也弹窗。
    //   真实访问仍由命令里的路径 token / 工具参数单独扫描。
    if (isWorkingDirPath(p)) continue;
    const severity: SensitivitySeverity = plan.effectiveTier === 'read' ? 'elevated' : 'critical';
    const trustedWrite = isTrustedDeclaredWrite(p, trustedWriteRoots);
    if (!binder.contains(p.absolute) && !trustedWrite) {
      const script = p.source === 'command' && SCRIPT_EXT.test(p.raw);
      findings.push({
        kind: script ? 'external_script' : 'outside_workspace',
        severity,
        detail: script
          ? `命令执行绑定目录外的脚本：${p.raw}`
          : `${intentLabel(p.intent)}路径越出绑定目录：${p.raw}`,
        subject: p.raw,
      });
    }
    if (usePathGuard) {
      const verdict = checkPlannedPath(pathGuard, p);
      // 受信任的声明式写入：PathGuard 的「越出工作区」与声明授权同义；
      //   symlink_escape / system_protected 仍按原样上报（防止借道逃逸）。
      if (!(trustedWrite && verdict.ok === false && verdict.code === 'outside_workspace')) {
        const mapped = verdictFinding(verdict, p, binder);
        if (mapped) findings.push(mapped);
      }
    }
    const secret = secretAccessFinding(p, binder);
    if (secret) findings.push(secret);
  }

  for (const command of plan.commands) {
    for (const flag of command.riskFlags) {
      const mapped = RISK_TO_FINDING[flag];
      if (mapped) findings.push({ ...mapped, subject: command.raw });
    }
    if (INLINE_CODE_RE.test(command.raw) && !findings.some((f) => f.kind === 'remote_code_pipe')) {
      findings.push({
        kind: 'inline_interpreter',
        severity: 'elevated',
        detail: '命令通过解释器内联执行代码，无法静态审查内容',
        subject: command.raw,
      });
    }
  }

  return dedupe(findings);
}

function checkPlannedPath(pathGuard: PathGuard, p: PlannedPath): PathVerdict {
  const direct = pathGuard.checkPath({ path: p.absolute, kind: p.intent });
  if (direct.ok || direct.code !== 'nonexistent') return direct;
  if (p.intent === 'read') return direct;
  const ancestor = nearestExistingAncestor(dirname(p.absolute));
  if (ancestor === null) return { ok: false, code: 'outside_workspace' };
  const parent = pathGuard.checkPath({ path: ancestor, kind: 'read' });
  return parent.ok ? { ok: true, resolved: p.absolute } : parent;
}

function verdictFinding(
  verdict: PathVerdict,
  p: PlannedPath,
  binder: WorkspaceBinder,
): SensitiveFinding | null {
  if (verdict.ok) return null;
  switch (verdict.code) {
    case 'outside_workspace':
      return {
        kind: 'outside_workspace',
        severity: 'critical',
        detail: `realpath 越出绑定目录：${p.raw}`,
        subject: p.raw,
      };
    case 'symlink_escape':
      return {
        kind: 'outside_workspace',
        severity: 'critical',
        detail: `符号链接逃逸：${p.raw}`,
        subject: p.raw,
      };
    case 'system_protected':
      if (binder.contains(p.absolute) && !HARD_SECRET_PATH.test(normalizePath(p.absolute))) {
        return null;
      }
      return {
        kind: 'secret_access',
        severity: 'critical',
        detail: `写入系统保护目录：${p.raw}`,
        subject: p.raw,
      };
    case 'invalid_name':
      return {
        kind: 'outside_workspace',
        severity: 'elevated',
        detail: `Windows 保留名 / 非法字符：${p.raw}`,
        subject: p.raw,
      };
    case 'nonexistent':
      return null;
  }
}

function secretAccessFinding(p: PlannedPath, binder: WorkspaceBinder): SensitiveFinding | null {
  const abs = normalizePath(p.absolute);
  const hard = HARD_SECRET_PATH.test(abs);
  const configOutside = CONFIG_SECRET_PATH.test(abs) && !binder.contains(p.absolute);
  if (!hard && !configOutside) return null;
  return {
    kind: 'secret_access',
    severity: 'critical',
    detail: `访问敏感凭据目录：${p.raw}`,
    subject: p.raw,
  };
}

function intentLabel(intent: PlannedPath['intent']): string {
  if (intent === 'write') return '写入';
  if (intent === 'delete') return '删除';
  return '读取';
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
