import type {
  AllowScope,
  AuthorizeOutcome,
  AuthorizeRequest,
  PermissionDetail,
  PermissionEffect,
  PermissionPromptLevel,
  PermissionRule,
  PermissionTier,
  SensitiveFinding,
  YoloConfirmation,
} from '@shanhai/contracts';
import { canonicalStringify } from '@shanhai/contracts';
import { sha256Hex } from '@shanhai/contracts/utils/sha256';
import { type CacheStats, DecisionCache, makeDecisionKey } from './decision-cache.ts';
import {
  buildExecutionPlan,
  type ExecutionPlan,
  planHasOnlyReadonlyCommands,
  planOutsideWorkspace,
} from './execution-plan.ts';
import { PathGuard } from './path-guard.ts';
import { normalizePath } from './paths.ts';
import { scanExecutionPlan } from './sensitive-operation.ts';
import { canonicalizeWorkspaceRoot, WorkspaceBinder } from './workspace.ts';

export { normalizePath } from './paths.ts';
export type { WorkspaceBinderOptions, WorkspaceBindingErrorCode } from './workspace.ts';
export { WorkspaceBinder, WorkspaceBindingError } from './workspace.ts';

export interface GuardState {
  rules: PermissionRule[];
  yolo: {
    active: boolean;
    workspaceRoot: string | null;
    expiresAt: string | null;
    understoodRisks: string[];
  };
}

export interface GuardCacheOptions {
  enabled?: boolean;
  maxEntries?: number;
  ttlMs?: number;
}

export interface GuardOptions {
  workspaceRoot: string;
  additionalRoots?: string[];
  /** 权限决策缓存；默认开启，可用 enabled:false 关闭 */
  cache?: GuardCacheOptions;
}

export class Guard {
  private readonly workspaceRoot: string;
  private readonly additionalRoots: string[];
  private readonly binder: WorkspaceBinder;
  /** 按会话工作区根缓存 binder（多项目并行会话各用自己的边界判定） */
  private readonly binders = new Map<string, WorkspaceBinder>();
  /** 按会话工作区根缓存 PathGuard（realpath / symlink / 系统目录检查） */
  private readonly pathGuards = new Map<string, PathGuard>();
  private readonly cache: DecisionCache<AuthorizeOutcome> | null;
  private readonly rules = new Map<string, PermissionRule>();
  private yolo: GuardState['yolo'] = {
    active: false,
    workspaceRoot: null,
    expiresAt: null,
    understoodRisks: [],
  };

  constructor(opts: GuardOptions) {
    this.workspaceRoot = opts.workspaceRoot;
    this.additionalRoots = opts.additionalRoots ?? [];
    // Guard 允许绑定不存在的路径（测试 / 延迟创建），目录存在性校验在
    //   WorkspaceBinder.bind（用户选目录入口）做。
    this.binder = new WorkspaceBinder({
      root: opts.workspaceRoot,
      additionalRoots: this.additionalRoots,
      requireExisting: false,
    });
    this.cache =
      opts.cache?.enabled === false
        ? null
        : new DecisionCache<AuthorizeOutcome>({
            ...(opts.cache?.maxEntries !== undefined ? { maxEntries: opts.cache.maxEntries } : {}),
            ...(opts.cache?.ttlMs !== undefined ? { ttlMs: opts.cache.ttlMs } : {}),
          });
  }

  async authorize(req: AuthorizeRequest): Promise<AuthorizeOutcome> {
    const detail = req.detail;
    const binder = this.binderFor(req.workspaceRoot);
    const key = this.cacheKey(detail, binder);
    const cached = this.cache?.get(key);
    if (cached) return cached;

    const plan = buildExecutionPlan({
      toolName: detail.toolName,
      tier: detail.tier,
      args: detail.args,
      binder,
      ...(detail.effects !== undefined ? { effects: detail.effects } : {}),
    });
    const findings = scanExecutionPlan({
      plan,
      binder,
      pathGuard: this.pathGuardFor(binder.root, binder),
    });
    const enriched = withPlan(detail, plan);
    const critical = findings.filter((f) => f.severity === 'critical');

    // 关键项（越界执行 / 提权 / 破坏性 / 凭据目录）不可被 YOLO、allow 规则或缓存豁免：
    //   每次都必须由人确认，因此不进缓存。
    if (critical.length > 0) {
      return {
        allowed: 'ask',
        request: withFindings(enriched, findings, true),
        findings,
        requiresReview: true,
        promptLevel: 'modal',
      };
    }

    const outcome = this.decide(enriched, findings, binder, plan);
    if (outcome.allowed !== 'ask') this.cache?.set(key, outcome);
    return outcome;
  }

  /** 取本会话的工作区绑定器；未指定 / 空串时退回默认根 */
  private binderFor(workspaceRoot: string | undefined): WorkspaceBinder {
    if (workspaceRoot === undefined || workspaceRoot === '') return this.binder;
    const key = canonicalizeWorkspaceRoot(workspaceRoot);
    const cached = this.binders.get(key);
    if (cached) return cached;
    const binder = new WorkspaceBinder({
      root: workspaceRoot,
      additionalRoots: this.additionalRoots,
      requireExisting: false,
    });
    this.binders.set(key, binder);
    return binder;
  }

  private pathGuardFor(root: string, binder: WorkspaceBinder): PathGuard {
    const key = normalizePath(root);
    const cached = this.pathGuards.get(key);
    if (cached) return cached;
    const guard = new PathGuard({
      workspaceRoot: binder.root,
      additionalRoots: this.additionalRoots,
    });
    this.pathGuards.set(key, guard);
    return guard;
  }

  private decide(
    detail: PermissionDetail,
    findings: SensitiveFinding[],
    binder: WorkspaceBinder,
    plan: ExecutionPlan,
  ): AuthorizeOutcome {
    const viaYolo = this.authorizeViaYolo(detail, binder, plan);
    if (viaYolo !== null) return viaYolo;

    const viaRule = this.authorizeViaRule(detail);
    if (viaRule !== null) return viaRule;

    const insideWorkspace = !planOutsideWorkspace(plan, binder);

    // 只读命令：按执行计划判定（不再看命令前缀白名单）
    if (planHasOnlyReadonlyCommands(plan) && findings.length === 0 && insideWorkspace) {
      return { allowed: true, via: 'readonly_command' };
    }

    if (plan.effectiveTier === 'read' && findings.length === 0 && insideWorkspace) {
      return { allowed: true, via: 'tier_readonly' };
    }

    // 步骤 1：工具声明了 effects 且副作用全部落在工作区内、无任何敏感项
    //   → 语义已知且安全，不弹窗。
    //   这条让 create_skill（项目级）/ memory_* / todo_* 等「目标路径在执行期
    //   才算出」的工具按其真实作用域判定，而不是靠猜 args 猜不出来而弹窗。
    if (
      detail.effects !== undefined &&
      findings.length === 0 &&
      insideWorkspace &&
      plan.effectiveTier !== 'destructive'
    ) {
      return { allowed: true, via: 'declared_effects_safe' };
    }

    // 步骤 4：提醒分级。
    //   工作区内、无 critical 敏感项、且不含不可逆操作 → 弱提醒（notice）：
    //   常规 write / execute 不必打断用户，规则不完备时也不会淹没弹窗。
    //   elevated 级 finding（内联解释器 / 非法名等）只做提示，不升级为模态；
    //   越界 / critical findings / destructive / 含删除意图 → 强提醒（modal）。
    const hasCritical = findings.some((f) => f.severity === 'critical');
    const promptLevel: PermissionPromptLevel =
      !hasCritical && insideWorkspace && !hasIrreversibleIntent(plan) ? 'notice' : 'modal';
    return {
      allowed: 'ask',
      request: withPromptLevel(withFindings(detail, findings, false), promptLevel),
      ...(findings.length > 0 ? { findings } : {}),
      promptLevel,
    };
  }

  private authorizeViaYolo(
    detail: PermissionDetail,
    binder: WorkspaceBinder,
    plan: ExecutionPlan,
  ): AuthorizeOutcome | null {
    // YOLO 只对「开启时所在的项目」有效：切到别的项目后必须重新授权
    if (!this.isYoloEnabled() || !this.yoloAppliesForWorkspace(binder.root)) return null;
    // 破坏性语义（manifest 或命令语义）一律不走 YOLO
    if (plan.effectiveTier === 'destructive') {
      return { allowed: 'ask', request: detail, promptLevel: 'modal' };
    }
    if (planOutsideWorkspace(plan, binder)) {
      return { allowed: 'ask', request: detail, promptLevel: 'modal' };
    }
    return { allowed: true, via: 'yolo' };
  }

  private authorizeViaRule(detail: PermissionDetail): AuthorizeOutcome | null {
    for (const r of this.rules.values()) {
      if (!this.matchesRule(r, detail)) continue;
      if (r.effect === 'allow') {
        r.hitCount += 1;
        return { allowed: true, via: 'rule', ruleId: r.id };
      }
      if (r.effect === 'deny') return { allowed: false, reason: 'denied_by_rule' };
    }
    return null;
  }

  listRules(scope?: AllowScope): PermissionRule[] {
    const all = [...this.rules.values()];
    return scope ? all.filter((r) => r.scope === scope) : all;
  }

  async addRule(
    input: Omit<PermissionRule, 'id' | 'createdAt' | 'hitCount'>,
  ): Promise<PermissionRule> {
    const rule: PermissionRule = {
      ...input,
      id: `pr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      createdAt: new Date().toISOString(),
      hitCount: 0,
    };
    this.rules.set(rule.id, rule);
    // 规则变化 → 已缓存的决策可能失效，必须整表清空（正确性优先于命中率）
    this.cache?.clear();
    return { ...rule };
  }

  async removeRule(id: string): Promise<void> {
    this.rules.delete(id);
    this.cache?.clear();
  }

  isYoloEnabled(): boolean {
    if (!this.yolo.active) return false;
    if (this.yolo.expiresAt != null && Date.now() > Date.parse(this.yolo.expiresAt)) {
      this.yolo.active = false;
      return false;
    }
    return true;
  }

  async setYolo(on: boolean, confirmation: YoloConfirmation): Promise<void> {
    this.yolo = {
      active: on,
      workspaceRoot: confirmation.workspaceRoot,
      expiresAt: confirmation.expiresAt ?? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      understoodRisks: confirmation.understoodRisks,
    };
    this.cache?.clear();
  }

  /** 目录绑定信息（root 已归一化） */
  get binding() {
    return this.binder.binding;
  }

  /** 权限决策缓存命中情况；接到 telemetry 后可观测命中率 */
  cacheStats(): CacheStats | null {
    return this.cache?.stats() ?? null;
  }

  clearCache(): void {
    this.cache?.clear();
    this.binder.clearCache();
  }

  private cacheKey(detail: PermissionDetail, binder: WorkspaceBinder): string {
    // binder.root 参与键：两个项目里相同的相对路径不能互相命中缓存。
    const base = `${normalizePath(binder.root)}|${makeDecisionKey(detail, binder)}`;
    // YOLO 开关参与键：开关切换后旧决策自然失配（TTL 之外的第二道保险）
    return `${base}|yolo=${this.isYoloEnabled() ? '1' : '0'}`;
  }

  private yoloAppliesForWorkspace(workspaceRoot: string): boolean {
    if (this.yolo.workspaceRoot === null) return false;
    return canonicalizeWorkspaceRoot(this.yolo.workspaceRoot) === workspaceRoot;
  }

  private matchesRule(r: PermissionRule, detail: PermissionDetail): boolean {
    return (
      this.matchesToolName(r, detail) &&
      this.matchesArgPatterns(r, detail) &&
      this.matchesPathGlobs(r, detail)
    );
  }

  private matchesToolName(r: PermissionRule, detail: PermissionDetail): boolean {
    const expected = r.match.toolName;
    if (Array.isArray(expected)) {
      return (expected as readonly string[]).includes(detail.toolName);
    }
    return expected === detail.toolName;
  }

  private matchesArgPatterns(r: PermissionRule, detail: PermissionDetail): boolean {
    if (!r.match.argPatterns) return true;
    const args = detail.args as Record<string, unknown>;
    for (const [k, pat] of Object.entries(r.match.argPatterns)) {
      const v = args?.[k];
      if (typeof v !== 'string') return false;
      if (!new RegExp(pat).test(v)) return false;
    }
    return true;
  }

  private matchesPathGlobs(r: PermissionRule, detail: PermissionDetail): boolean {
    const globs = r.match.pathGlobs;
    if (!globs || globs.length === 0) return true;
    const args = detail.args as { path?: string };
    const path = args?.path;
    if (!path) return false;
    return globs.some((g) => picomatchLite(g, path));
  }
}

function withPlan(detail: PermissionDetail, plan: ExecutionPlan): PermissionDetail {
  const risk = [...new Set(plan.commands.flatMap((c) => c.riskFlags))];
  const first = plan.commands[0];
  return {
    ...detail,
    explanation: `${plan.summary}（有效级别：${plan.effectiveTier}）`,
    ...(first
      ? {
          command: first.raw,
          commandTokens: first.raw.split(/\s+/).filter((t) => t !== ''),
        }
      : {}),
    ...(risk.length > 0 ? { commandRisk: risk } : {}),
  };
}

function withFindings(
  detail: PermissionDetail,
  findings: SensitiveFinding[],
  requiresReview: boolean,
): PermissionDetail {
  if (findings.length === 0) return detail;
  return {
    ...detail,
    findings,
    ...(requiresReview ? { requiresReview: true } : {}),
  };
}

/** 步骤 4：把提醒强度写进 detail，UI 直接读它决定弹模态还是打标 */
function withPromptLevel(
  detail: PermissionDetail,
  promptLevel: PermissionPromptLevel,
): PermissionDetail {
  return { ...detail, promptLevel };
}

/**
 * 步骤 4：删除意图判定。删除不可逆，因此即便在工作区内也必须强提醒。
 *   覆盖两类表达：路径语义（intent='delete'）与命令语义（rm / del / Remove-Item）。
 */
function hasIrreversibleIntent(plan: ExecutionPlan): boolean {
  if (plan.paths.some((p) => p.intent === 'delete')) return true;
  return plan.commands.some((c) => c.riskFlags.includes('destructive_rm'));
}

function picomatchLite(pattern: string, str: string): boolean {
  const norm = normalizePath(str);
  const re = new RegExp(
    '^' +
      pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '::DOUBLESTAR::')
        .replace(/\*/g, '[^/]*')
        .replace(/::DOUBLESTAR::/g, '.*') +
      '$',
  );
  return re.test(norm);
}

export function makeFingerprint(req: AuthorizeRequest): string {
  const detail = req.detail;
  const normArgs = normalizeArgs(detail.args);
  return sha256Hex(canonicalStringify({ toolName: detail.toolName, args: normArgs }));
}

function normalizeArgs(args: unknown): unknown {
  if (args === null || typeof args !== 'object') return args;
  const obj = args as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string') {
      const cleaned = v
        .replace(/(?:[A-Z]:)?[/\\][^\s'")\]]+/g, (m) =>
          m
            .replace(/users\/[^/]+/i, 'users/<user>')
            .replace(/home\/[^/]+/i, 'home/<user>')
            .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, '<ts>'),
        )
        .replace(/users\/[^/]+/i, 'users/<user>')
        .replace(/home\/[^/]+/i, 'home/<user>');
      out[k] = cleaned;
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function describeFingerprint(rule: Pick<PermissionRule, 'match'>): string {
  return sha256Hex(canonicalStringify(rule));
}

export function defaultPermissionEffect(tier: PermissionTier): PermissionEffect {
  if (tier === 'read') return 'allow';
  if (tier === 'write') return 'ask';
  if (tier === 'execute') return 'ask';
  if (tier === 'network') return 'ask';
  return 'ask';
}
