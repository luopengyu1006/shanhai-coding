import { homedir, tmpdir } from 'node:os';
import { resolve as resolvePath } from 'node:path';
import type {
  AllowScope,
  AuthorizeOutcome,
  AuthorizeRequest,
  IsoTimestamp,
  PermissionClassifierVerdict,
  PermissionDetail,
  PermissionEffect,
  PermissionMode,
  PermissionPromptLevel,
  PermissionRule,
  PermissionRulePreviewCandidate,
  PermissionRulePreviewResult,
  PermissionTier,
  SensitiveFinding,
  YoloConfirmation,
} from '@shanhai/contracts';
import { canonicalStringify } from '@shanhai/contracts';
import { deriveProjectKeyId } from '@shanhai/contracts/utils/project-key';
import { sha256Hex } from '@shanhai/contracts/utils/sha256';
import {
  boundaryDigestOf,
  boundaryRootsOf,
  isWorkingDirPath,
  planExecutesScript,
} from './boundary-scope.ts';
import type {
  PermissionClassificationInput,
  PermissionClassificationPlan,
  PermissionClassifier,
} from './classifier.ts';
import { tokenize } from './command-analyzer.ts';
import { type CacheStats, DecisionCache, makeDecisionKey } from './decision-cache.ts';
import {
  buildExecutionPlan,
  type ExecutionPlan,
  type PlannedPath,
  planHasOnlyReadonlyCommands,
} from './execution-plan.ts';
import { PathGuard } from './path-guard.ts';
import { isPathInside, normalizePath } from './paths.ts';
import type { PermissionRuleStore } from './rule-store.ts';
import { scanExecutionPlan } from './sensitive-operation.ts';
import { canonicalizeWorkspaceRoot, WorkspaceBinder } from './workspace.ts';

export { normalizePath } from './paths.ts';
export type { WorkspaceBinderOptions, WorkspaceBindingErrorCode } from './workspace.ts';
export { WorkspaceBinder, WorkspaceBindingError } from './workspace.ts';

/**
 * 「边界类」敏感项：路径越出工作区 / 执行外部脚本。
 *   这类 critical 与「行为危险」（提权 / 破坏性 / 凭据 / 远程代码）分开：
 *   - 仍然 modal 打断，不能静默放行；
 *   - 但允许按 classKey 记忆（classKey 里带越界根目录，授权不会放大到任意路径）。
 */
const BOUNDARY_SENSITIVITY_KINDS: ReadonlySet<SensitiveFinding['kind']> = new Set([
  'outside_workspace',
  'external_script',
]);

/** 带 shell 命令的工具：副作用写在命令文本里，不能按 manifest.effects 声明放行。
 *  ADR-0094 修订：移除 'terminal_exec'（SPEC 旧名，五件套里不存在；
 *  terminal_create 走 args.command 兜底分支，terminal_send 走 data 逐行解析）。 */
const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set(['run_command', 'terminal_send']);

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

export interface GuardDecisionEvent {
  at: IsoTimestamp;
  sessionId?: string;
  runId?: string;
  toolName: string;
  tier: PermissionTier;
  mode: PermissionMode;
  classKey?: string;
  reversible?: boolean;
  outcome: 'allow' | 'ask' | 'deny';
  via?: string;
  promptLevel?: PermissionPromptLevel;
  requiresReview?: boolean;
  classifier?: PermissionClassifierVerdict;
  findings?: Array<{ kind: string; severity: string }>;
  latencyMs?: number;
}

export interface GuardOptions {
  workspaceRoot: string;
  additionalRoots?: string[];
  /**
   * 受信任写根（技能 / 用户级配置目录，必须为绝对路径）。
   *   只对「工具声明了 effects」的写路径生效：声明路径落在这些根内时不判越界，
   *   从而让 create_skill(scope=user) 这类已知语义的工具免审核。
   *   与 additionalRoots 的区别：不放开 run_command / write_file 等任意工具，
   *   删除（intent=delete）也不在豁免范围内。
   */
  trustedWriteRoots?: string[];
  /** 权限决策缓存；默认开启，可用 enabled:false 关闭 */
  cache?: GuardCacheOptions;
  /** 审批模式；缺省 balanced */
  mode?: PermissionMode;
  /**
   * 规则持久化端口（启动时 load、add/remove 后 save）。
   *   缺省 null = 纯内存（测试 / 临时进程）。desktop / CLI 的 runtime 会在
   *   bootstrap 时注入 FilePermissionRuleStore。
   */
  ruleStore?: PermissionRuleStore | null;
  /**
   * 命中次数（hitCount）落盘节流。add/remove 永远立即落盘；
   *   命中的增量写入按此间隔合并，避免每个工具调用都写文件。缺省 1000ms。
   */
  rulePersistDebounceMs?: number;
  /**
   * 规则表发生增删时回调（load 恢复不触发）。
   *   desktop 装配层据此向 renderer 推 permission.changed，实现设置页实时刷新。
   */
  onRulesChanged?: () => void;
  /**
   * 删除是否可回滚：true = 运行时有写前快照（/ 回收站），
   *   工作区内的删除可降级为 notice（仍会被快照兜底）。
   *   缺省 false（保守：删除仍走 modal）。
   */
  reversibleDeletes?: boolean;
  /** 灰色区分类器；缺省 undefined = 灰色区一律人工审核 */
  classifier?: PermissionClassifier | null;
  /** 分类器结果缓存 TTL（默认 10 分钟；按类别键命中） */
  classifierCacheTtlMs?: number;
  /** 决策审计回调（批量落盘 / 统计由装配层决定） */
  onDecision?: (event: GuardDecisionEvent) => void;
  now?: () => number;
}

export class Guard {
  private readonly workspaceRoot: string;
  private readonly additionalRoots: string[];
  private readonly trustedWriteRoots: string[];
  private readonly binder: WorkspaceBinder;
  /** 按会话工作区根缓存 binder（多项目并行会话各用自己的边界判定） */
  private readonly binders = new Map<string, WorkspaceBinder>();
  /** 按会话工作区根缓存 PathGuard（realpath / symlink / 系统目录检查） */
  private readonly pathGuards = new Map<string, PathGuard>();
  private readonly cache: DecisionCache<AuthorizeOutcome> | null;
  private readonly rules = new Map<string, PermissionRule>();
  private readonly ruleStore: PermissionRuleStore | null;
  private readonly rulePersistDebounceMs: number;
  private readonly onRulesChanged: (() => void) | undefined;
  private rulePersistTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly classifier: PermissionClassifier | null;
  private readonly classifierCache: DecisionCache<PermissionClassifierVerdict | null> | null;
  /** `${runId}|${classKey}` → 过期时间戳（run 级授权） */
  private readonly runAllowances = new Map<string, number>();
  private readonly now: () => number;
  private readonly onDecision: ((event: GuardDecisionEvent) => void) | undefined;
  private mode: PermissionMode;
  private reversibleDeletes: boolean;
  private yolo: GuardState['yolo'] = {
    active: false,
    workspaceRoot: null,
    expiresAt: null,
    understoodRisks: [],
  };

  constructor(opts: GuardOptions) {
    this.workspaceRoot = opts.workspaceRoot;
    this.additionalRoots = opts.additionalRoots ?? [];
    this.trustedWriteRoots = (opts.trustedWriteRoots ?? []).map((r) =>
      normalizePath(resolvePath(r)),
    );
    this.mode = opts.mode ?? 'balanced';
    this.reversibleDeletes = opts.reversibleDeletes ?? false;
    this.classifier = opts.classifier ?? null;
    this.now = opts.now ?? Date.now;
    this.onDecision = opts.onDecision;
    this.ruleStore = opts.ruleStore ?? null;
    this.rulePersistDebounceMs = Math.max(0, opts.rulePersistDebounceMs ?? 1000);
    this.onRulesChanged = opts.onRulesChanged;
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
    // 分类器结果按「操作类别」缓存：同类操作不重复调用 LLM（长任务的关键）。
    this.classifierCache =
      this.classifier === null
        ? null
        : new DecisionCache<PermissionClassifierVerdict | null>({
            maxEntries: 512,
            ttlMs: opts.classifierCacheTtlMs ?? 10 * 60 * 1000,
          });
    // 启动恢复：规则表是权威内存态；持久化介质损坏时退化为空表（fail-closed）。
    if (this.ruleStore !== null) {
      try {
        for (const rule of this.ruleStore.load()) {
          if (!this.rules.has(rule.id)) this.rules.set(rule.id, rule);
        }
      } catch {
        // 读取失败不影响启动；用户可在设置页重新沉淀规则
      }
    }
  }

  async authorize(req: AuthorizeRequest): Promise<AuthorizeOutcome> {
    const start = this.now();
    const detail = req.detail;
    const binder = this.binderFor(req.workspaceRoot);
    // 可能越界的调用不读 / 不写决策缓存：边界类授权把脚本内容摘要放进 classKey，
    //   缓存键不含摘要，只有每次都走 prepare 才能发现「脚本被改过」。
    const cacheable = !crossesBoundaryHint(detail, binder);
    // 规则可能按 session / run 绑定 → 缓存键必须带 sessionId + runId，否则
    //   A 会话的「本会话允许」/ run-1 的「本次任务允许」会被其它作用域命中。
    const key = cacheable ? this.cacheKey(detail, binder, req.sessionId, req.runId) : '';
    const cached = key === '' ? undefined : this.cache?.get(key);
    if (cached) {
      this.emitDecision(req, cached, start, undefined);
      return cached;
    }

    const { plan, findings, enriched } = this.prepare(req, binder);

    // open 模式 = 用户明确选择「放开」：任何敏感项（越界路径 / 外部脚本 / critical）
    //   都不再弹窗，包括临时目录、脚本执行与破坏性命令。
    //   唯一保留的是显式 deny 规则（拒绝不需要用户确认，也不打断任务）；
    //   ask 规则同样不弹窗 —— 否则历史沉淀的 ask 会让「放开」名不副实。
    if (this.mode === 'open') {
      const ruleOutcome = this.evaluateRules(enriched, req, binder);
      const outcome: AuthorizeOutcome =
        ruleOutcome !== null && ruleOutcome.kind === 'deny'
          ? this.applyRuleOutcome(ruleOutcome, enriched, findings)
          : { allowed: true, via: 'mode_open' };
      if (key !== '' && outcome.allowed === true) {
        this.cache?.set(key, outcome);
      }
      this.emitDecision(req, outcome, start, enriched);
      return outcome;
    }

    const critical = findings.filter((f) => f.severity === 'critical');

    // critical 分两类：
    //   hard     —— 提权 / 破坏性 / 凭据目录 / 远程代码：不可被 YOLO、allow 规则、
    //               分类器或缓存豁免，每次都必须由人确认。
    //   boundary —— 越界路径 / 外部脚本：仍然 modal 打断，但允许按 classKey 记忆
    //               （classKey 已绑定越界根目录，见 deriveClassKey）。
    //   越界「删除」按 hard 处理：不可逆，不能靠一次点击记住。
    const hardCritical = critical.filter((f) => !BOUNDARY_SENSITIVITY_KINDS.has(f.kind));
    const outsideDelete = plan.paths.some(
      (p) => p.intent === 'delete' && !binder.contains(p.absolute),
    );
    if (hardCritical.length > 0 || (critical.length > 0 && outsideDelete)) {
      const outcome = this.ask(enriched, findings, { requiresReview: true });
      this.emitDecision(req, outcome, start, enriched);
      return outcome;
    }
    const boundaryOnly = critical.length > 0;

    const outcome = await this.decide(enriched, findings, binder, plan, req, { boundaryOnly });
    // run 级授权与 runId 绑定；缓存键不含 runId，若缓存会跨 run 泄漏
    if (key !== '' && outcome.allowed === true && outcome.via !== 'run_allowance') {
      this.cache?.set(key, outcome);
    }
    this.emitDecision(req, outcome, start, enriched);
    return outcome;
  }

  /** 决策审计：失败不影响判定（§0.1 hard rule 10） */
  private emitDecision(
    req: AuthorizeRequest,
    outcome: AuthorizeOutcome,
    start: number,
    detail: PermissionDetail | undefined,
  ): void {
    if (this.onDecision === undefined) return;
    const requestDetail = outcome.allowed === 'ask' ? outcome.request : detail;
    try {
      this.onDecision({
        at: new Date(this.now()).toISOString() as IsoTimestamp,
        ...(req.sessionId !== undefined ? { sessionId: req.sessionId } : {}),
        ...(req.runId !== undefined ? { runId: req.runId } : {}),
        toolName: req.detail.toolName,
        tier: req.detail.tier,
        mode: this.mode,
        ...(requestDetail?.classKey !== undefined ? { classKey: requestDetail.classKey } : {}),
        ...(requestDetail?.reversible !== undefined
          ? { reversible: requestDetail.reversible }
          : {}),
        outcome: outcome.allowed === true ? 'allow' : outcome.allowed === false ? 'deny' : 'ask',
        ...(outcome.allowed === true ? { via: outcome.via } : {}),
        ...(outcome.allowed === 'ask' && outcome.promptLevel !== undefined
          ? { promptLevel: outcome.promptLevel }
          : {}),
        ...(outcome.allowed === 'ask' && outcome.requiresReview === true
          ? { requiresReview: true }
          : {}),
        ...(outcome.allowed === 'ask' && outcome.request.classifier !== undefined
          ? { classifier: outcome.request.classifier }
          : {}),
        ...(outcome.allowed === 'ask' && outcome.findings !== undefined
          ? { findings: outcome.findings.map((f) => ({ kind: f.kind, severity: f.severity })) }
          : {}),
        latencyMs: this.now() - start,
      });
    } catch {
      // 审计失败不阻断工具调用
    }
  }

  /**
   * 授权 / 试算共用的前置加工：执行计划 → 敏感项 → 类别键 / 可回滚 / 模式。
   *   authorize 与 preview 必须走同一条加工链，否则「试算结果」与「真实判定」会漂移。
   */
  private prepare(
    req: AuthorizeRequest,
    binder: WorkspaceBinder,
  ): {
    plan: ExecutionPlan;
    findings: SensitiveFinding[];
    enriched: PermissionDetail;
  } {
    const detail = req.detail;
    const plan = buildExecutionPlan({
      toolName: detail.toolName,
      tier: detail.tier,
      args: detail.args,
      binder,
      ...(detail.effects !== undefined ? { effects: detail.effects } : {}),
    });
    const rawFindings = scanExecutionPlan({
      plan,
      binder,
      pathGuard: this.pathGuardFor(binder.root, binder),
      ...(this.trustedWriteRoots.length > 0 ? { trustedWriteRoots: this.trustedWriteRoots } : {}),
    });
    const reversible = this.isReversible(plan, binder);
    const findings = this.applyReversibility(rawFindings, plan, binder, reversible);
    const enriched = withContext(withPlan(detail, plan), {
      classKey: deriveClassKey(detail, plan, binder),
      reversible,
      mode: this.mode,
      // 越界根目录：供「全局允许」沉淀目录级规则（dirRoots），
      //   避免同一目录下每个文件 / 每条命令都生成一次性 classKey。
      outsideRoots: boundaryRootsOf(plan, binder),
    });
    return { plan, findings, enriched };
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

  /**
   * 边界判定：所有路径都在工作区内，或属于「声明式写入 + 受信任写根」。
   *   受信任根只豁免写路径（create_skill 的 $home/.dsh/skills 等）；
   *   读 / 删除 / 未声明 effects 的路径仍按工作区边界处理。
   */
  private outsideBoundary(plan: ExecutionPlan, binder: WorkspaceBinder): boolean {
    return plan.paths.some(
      (p) =>
        !isWorkingDirPath(p) && !binder.contains(p.absolute) && !this.isTrustedDeclaredWrite(p),
    );
  }

  private isTrustedDeclaredWrite(path: PlannedPath): boolean {
    if (this.trustedWriteRoots.length === 0) return false;
    if (path.intent !== 'write') return false;
    if (!path.source.startsWith('effects:')) return false;
    return this.trustedWriteRoots.some((root) => isPathInside(root, path.absolute));
  }

  /** 规则层结果落地：命中计数 + 节流落盘 + deny/ask/allow 分派 */
  private applyRuleOutcome(
    ruleOutcome: { kind: 'allow' | 'deny' | 'ask'; rule: PermissionRule },
    detail: PermissionDetail,
    findings: SensitiveFinding[],
  ): AuthorizeOutcome {
    ruleOutcome.rule.hitCount += 1;
    ruleOutcome.rule.lastHitAt = new Date(this.now()).toISOString() as IsoTimestamp;
    // 命中次数是低频增量 → 节流落盘；规则本身的新增/删除立即落盘
    this.schedulePersistRules();
    if (ruleOutcome.kind === 'deny') return { allowed: false, reason: 'denied_by_rule' };
    // 显式 ask 规则优先于 allow（open 模式在 authorize 入口已整体放行，不会走到这里）
    if (ruleOutcome.kind === 'ask') return this.ask(detail, findings);
    return { allowed: true, via: 'rule', ruleId: ruleOutcome.rule.id };
  }

  private async decide(
    detail: PermissionDetail,
    findings: SensitiveFinding[],
    binder: WorkspaceBinder,
    plan: ExecutionPlan,
    req: AuthorizeRequest,
    opts: { boundaryOnly?: boolean } = {},
  ): Promise<AuthorizeOutcome> {
    // 边界类（越界路径 / 外部脚本）：仍然打断，但允许「本会话 / 项目 / 全局允许」。
    //   1) 只接受带 classKey 的精确类别规则 —— 只写 toolName 的宽规则不能豁免越界；
    //   2) YOLO 不参与（越界永远需要人看）；
    //   3) 没有命中规则/run 授权时 modal 询问，UI 可给出「记住」选项。
    if (opts.boundaryOnly === true) {
      const boundaryRule = this.evaluateRules(detail, req, binder, {
        allowRequiresClassKey: true,
      });
      if (boundaryRule !== null) return this.applyRuleOutcome(boundaryRule, detail, findings);
      if (this.hasRunAllowance(detail, req)) {
        return { allowed: true, via: 'run_allowance' };
      }
      return this.ask(detail, findings);
    }

    const viaYolo = this.authorizeViaYolo(detail, binder, plan);
    if (viaYolo !== null) return viaYolo;

    const ruleOutcome = this.evaluateRules(detail, req, binder);
    if (ruleOutcome !== null) return this.applyRuleOutcome(ruleOutcome, detail, findings);

    // run 级授权：同一 run 内已批准的同类操作直接放行（critical 已在前面截断）
    if (this.hasRunAllowance(detail, req)) {
      return { allowed: true, via: 'run_allowance' };
    }

    const insideWorkspace = !this.outsideBoundary(plan, binder);
    const onlyElevated = findings.every((f) => f.severity !== 'critical');
    const reversibleDestructive = this.canDowngradeDestructive(plan, binder);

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
    //   带 shell 命令的工具除外：它们的副作用写在命令文本里（effects 只描述了
    //   cwd），按声明放行等于给任意命令开静默通道。
    if (
      detail.effects !== undefined &&
      findings.length === 0 &&
      insideWorkspace &&
      plan.effectiveTier !== 'destructive' &&
      !carriesShellCommand(detail)
    ) {
      return { allowed: true, via: 'declared_effects_safe' };
    }

    // L1.5-a：越界只读 → 弱提醒。读不改变任何状态，不必为它打断长任务；
    //   凭据目录 / 外部脚本仍是 critical，已在上面被截断。
    if (onlyElevated && isReadOnlyPlan(plan) && !insideWorkspace) {
      return this.ask(detail, findings, { promptLevel: 'notice' });
    }

    // L1.5-b：工作区内、有写前快照（/ 回收站）的写入与删除 → 弱提醒（可回退）。
    //   destructive 语义只有在该破坏确实来自「工作区内的文件删除」时才降级：
    //   磁盘级破坏 / 没有文件路径的破坏性工具（如 git_branch delete）仍 modal。
    //   仅覆盖 write / execute：network 等外部副作用没有「工作区内」语义，留给灰色区。
    if (
      onlyElevated &&
      insideWorkspace &&
      (detail.tier === 'write' || detail.tier === 'execute') &&
      (!hasIrreversibleIntent(plan) || reversibleDestructive)
    ) {
      return this.ask(detail, findings, { promptLevel: 'notice' });
    }

    // 毁灭级语义（manifest destructive / 命令语义 destructive）不交给分类器：
    //   即使模型说「可回滚」也不自动放行，必须人看（L0 边界的延伸）。
    if (plan.effectiveTier === 'destructive') {
      return this.ask(detail, findings);
    }

    // L2 灰色区：按审批模式收敛。
    //   strict    → 全部人工（notice 也升级 modal）
    //   balanced  → 分类器裁决：low+可回滚放行；low 弱提醒；其余人工
    //   open      → 已在 authorize 入口整体放行（含边界 / critical），不会走到这里
    if (this.mode === 'strict') return this.ask(detail, findings);
    if (this.mode === 'balanced') {
      const verdict = await this.classify(
        detail,
        findings,
        binder,
        plan,
        req,
        reversibleDestructive,
      );
      if (verdict !== null) {
        const enriched = withClassifier(detail, verdict);
        if (verdict.risk === 'low' && verdict.reversible) {
          return { allowed: true, via: 'classifier' };
        }
        if (verdict.risk === 'low') {
          return this.ask(enriched, findings, { promptLevel: 'notice' });
        }
        return this.ask(enriched, findings);
      }
    }
    return this.ask(detail, findings);
  }

  /** 统一的 ask 出口：strict 模式在此把 notice 升级为 modal */
  private ask(
    detail: PermissionDetail,
    findings: SensitiveFinding[],
    opts: { requiresReview?: boolean; promptLevel?: PermissionPromptLevel } = {},
  ): AuthorizeOutcome {
    const requiresReview = opts.requiresReview === true;
    const requested = opts.promptLevel ?? 'modal';
    const promptLevel: PermissionPromptLevel = this.mode === 'strict' ? 'modal' : requested;
    return {
      allowed: 'ask',
      request: withPromptLevel(withFindings(detail, findings, requiresReview), promptLevel),
      ...(findings.length > 0 ? { findings } : {}),
      ...(requiresReview ? { requiresReview: true } : {}),
      promptLevel,
    };
  }

  /** 写前快照覆盖的删除是否可降级为 notice */
  private canDowngradeDestructive(plan: ExecutionPlan, binder: WorkspaceBinder): boolean {
    if (!this.reversibleDeletes) return false;
    if (plan.commands.some((c) => c.riskFlags.includes('destructive_disk'))) return false;
    const mutations = plan.paths.filter((p) => p.intent !== 'read');
    if (mutations.length === 0) return false;
    return mutations.every((p) => binder.contains(p.absolute));
  }

  private isReversible(plan: ExecutionPlan, binder: WorkspaceBinder): boolean {
    if (!this.reversibleDeletes) return false;
    return plan.paths.every((p) => p.intent === 'read' || binder.contains(p.absolute));
  }

  /** destructive_command 的 critical 仅在「可回退的工作区内删除」时降为 elevated */
  private applyReversibility(
    findings: SensitiveFinding[],
    plan: ExecutionPlan,
    binder: WorkspaceBinder,
    reversible: boolean,
  ): SensitiveFinding[] {
    if (!reversible || !this.canDowngradeDestructive(plan, binder)) return findings;
    return findings.map((f) =>
      f.kind === 'destructive_command' && f.severity === 'critical'
        ? {
            ...f,
            severity: 'elevated' as const,
            detail: `${f.detail}（工作区内，已建立可回退点）`,
          }
        : f,
    );
  }

  private async classify(
    detail: PermissionDetail,
    findings: SensitiveFinding[],
    binder: WorkspaceBinder,
    plan: ExecutionPlan,
    req: AuthorizeRequest,
    reversibleDestructive: boolean,
  ): Promise<PermissionClassifierVerdict | null> {
    if (this.classifier === null) return null;
    const cacheKey = `${detail.classKey ?? detail.toolName}|${findings
      .map((f) => `${f.kind}:${f.severity}`)
      .sort()
      .join(',')}`;
    if (this.classifierCache !== null) {
      const cached = this.classifierCache.get(cacheKey);
      if (cached !== undefined) return cached;
    }
    const input: PermissionClassificationInput = {
      mode: this.mode,
      detail,
      plan: toClassificationPlan(plan, binder),
      findings,
      reversible: this.isReversible(plan, binder) || reversibleDestructive,
      workspaceRoot: binder.root,
      ...(req.sessionId !== undefined ? { sessionId: req.sessionId } : {}),
      ...(req.runId !== undefined ? { runId: req.runId } : {}),
    };
    let verdict: PermissionClassifierVerdict | null = null;
    try {
      verdict = normalizeVerdict(await this.classifier.classify(input));
    } catch {
      // 分类器失败 = 无法判断 → 交回人工（fail-closed）
      verdict = null;
    }
    this.classifierCache?.set(cacheKey, verdict);
    return verdict;
  }

  /** 记录「本次 run 内允许这一类操作」；runId 缺省时不做任何事 */
  addRunAllowance(detail: PermissionDetail, runId: string, ttlMs = 12 * 60 * 60 * 1000): void {
    if (detail.classKey === undefined || detail.classKey === '') return;
    this.runAllowances.set(`${runId}|${detail.classKey}`, this.now() + ttlMs);
  }

  clearRunAllowance(runId: string): void {
    for (const key of [...this.runAllowances.keys()]) {
      if (key.startsWith(`${runId}|`)) this.runAllowances.delete(key);
    }
  }

  private hasRunAllowance(detail: PermissionDetail, req: AuthorizeRequest): boolean {
    if (req.runId === undefined || detail.classKey === undefined) return false;
    const key = `${req.runId}|${detail.classKey}`;
    const expiresAt = this.runAllowances.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt <= this.now()) {
      this.runAllowances.delete(key);
      return false;
    }
    return true;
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
    if (this.outsideBoundary(plan, binder)) {
      return { allowed: 'ask', request: detail, promptLevel: 'modal' };
    }
    return { allowed: true, via: 'yolo' };
  }

  /**
   * 规则评估（deny-overrides + scope 具体度）：
   *   1) 任意命中 deny → deny（不受规则添加顺序影响）
   *   2) 否则命中 ask → ask（即使同时有 allow，也必须人看）
   *   3) 否则取 scope 最具体的 allow（run > session > project > global）
   * 只对「最终胜出的那条规则」累加 hitCount。
   *
   * allowRequiresClassKey：边界类（越界路径 / 外部脚本）授权只接受带 classKey 的
   *   类别规则。只写 toolName 的宽规则（历史遗留 / 手工添加）不能豁免越界执行。
   */
  private evaluateRules(
    detail: PermissionDetail,
    req: AuthorizeRequest,
    binder: WorkspaceBinder,
    opts: { allowRequiresClassKey?: boolean } = {},
  ): { kind: 'allow' | 'deny' | 'ask'; rule: PermissionRule } | null {
    // projectKey 每次 authorize 只算一次（sha256 不便宜），供所有 project 规则复用
    const projectKey = this.projectKeyForBinder(binder);
    let bestAllow: { rule: PermissionRule; rank: number } | null = null;
    let bestAsk: { rule: PermissionRule; rank: number } | null = null;
    for (const rule of this.rules.values()) {
      // 停用的规则保留在列表里（便于恢复），但不参与任何判定
      if (rule.enabled === false) continue;
      if (!this.ruleAppliesTo(rule, req, projectKey)) continue;
      if (!this.matchesRule(rule, detail)) continue;
      if (rule.effect === 'deny') return { kind: 'deny', rule };
      const rank = scopeRank(rule.scope);
      if (rule.effect === 'ask') {
        if (bestAsk === null || rank > bestAsk.rank) bestAsk = { rule, rank };
        continue;
      }
      if (
        opts.allowRequiresClassKey === true &&
        rule.match.classKey === undefined &&
        rule.match.dirRoots === undefined
      ) {
        continue;
      }
      if (bestAllow === null || rank > bestAllow.rank) bestAllow = { rule, rank };
    }
    if (bestAsk !== null) return { kind: 'ask', rule: bestAsk.rule };
    if (bestAllow !== null) return { kind: 'allow', rule: bestAllow.rule };
    return null;
  }

  /**
   * scope 绑定校验 —— 规则只在它「购买」的范围内生效。
   *   global  → 恒生效
   *   project → projectKey 必须等于当前工作区 root 派生的 key
   *   session → sessionId 必须等于本次调用的 sessionId
   *   run     → sessionId + runId 都相等（run 授权日常走 runAllowances）
   *   once    → 规则表里不存在（单次授权不落规则），一律不匹配
   * 任何绑定缺失一律 fail-closed，避免「本会话允许」退化成全局。
   */
  private ruleAppliesTo(rule: PermissionRule, req: AuthorizeRequest, projectKey: string): boolean {
    switch (rule.scope) {
      case 'global':
        return true;
      case 'project':
        return rule.projectKey !== null && rule.projectKey === projectKey;
      case 'session':
        return (
          rule.sessionId !== null && req.sessionId !== undefined && rule.sessionId === req.sessionId
        );
      case 'run':
        return (
          rule.sessionId !== null &&
          rule.runId !== undefined &&
          rule.runId !== null &&
          req.sessionId !== undefined &&
          req.runId !== undefined &&
          rule.sessionId === req.sessionId &&
          rule.runId === req.runId
        );
      case 'once':
        return false;
      default:
        return false;
    }
  }

  private projectKeyForBinder(binder: WorkspaceBinder): string {
    return deriveProjectKeyId(binder.root);
  }

  /**
   * workspaceRoot → projectKey（与 ruleAppliesTo 使用同一算法）。
   *   装配层（rememberPermission）用它给 scope='project' 的规则补绑定。
   */
  projectKeyFor(workspaceRoot?: string): string {
    return this.projectKeyForBinder(this.binderFor(workspaceRoot));
  }

  private persistRulesNow(): void {
    if (this.ruleStore === null) return;
    if (this.rulePersistTimer !== null) {
      clearTimeout(this.rulePersistTimer);
      this.rulePersistTimer = null;
    }
    try {
      this.ruleStore.save([...this.rules.values()]);
    } catch {
      // 落盘失败不阻断判定（§0.1 hard rule 10）
    }
  }

  private schedulePersistRules(): void {
    if (this.ruleStore === null || this.rulePersistTimer !== null) return;
    this.rulePersistTimer = setTimeout(() => {
      this.rulePersistTimer = null;
      this.persistRulesNow();
    }, this.rulePersistDebounceMs);
    const timer = this.rulePersistTimer as unknown as { unref?: () => void };
    if (typeof timer.unref === 'function') timer.unref();
  }

  /** 立即把规则表落盘（before-quit / 测试用）；无 ruleStore 时 no-op。 */
  flushRuleStore(): void {
    this.persistRulesNow();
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
      createdAt: new Date(this.now()).toISOString() as IsoTimestamp,
      hitCount: 0,
      // 来源缺省视为用户手动沉淀；远端 / 系统规则由调用方显式传入
      source: input.source ?? 'user',
    };
    this.rules.set(rule.id, rule);
    // 规则变化 → 已缓存的决策可能失效，必须整表清空（正确性优先于命中率）
    this.cache?.clear();
    this.persistRulesNow();
    this.emitRulesChanged();
    return { ...rule };
  }

  async removeRule(id: string): Promise<void> {
    const existed = this.rules.delete(id);
    this.cache?.clear();
    if (existed) {
      this.persistRulesNow();
      this.emitRulesChanged();
    }
  }

  /**
   * 启用 / 停用规则（不删除，便于用户随时恢复）。
   *   返回 false = 规则不存在（例如已被其它窗口撤销）。
   */
  setRuleEnabled(id: string, enabled: boolean): boolean {
    const rule = this.rules.get(id);
    if (rule === undefined) return false;
    rule.enabled = enabled;
    // 规则参与判定的方式变了 → 决策缓存必须整表清空（与 add/remove 同型）
    this.cache?.clear();
    this.persistRulesNow();
    this.emitRulesChanged();
    return true;
  }

  /**
   * 规则试算：用与 authorize 相同的加工链，列出每条规则的适用范围 / 匹配结果，
   *   并给出「仅看规则层」的结论。不累加 hitCount、不写缓存（纯只读）。
   */
  preview(req: AuthorizeRequest): PermissionRulePreviewResult {
    const binder = this.binderFor(req.workspaceRoot);
    const { enriched } = this.prepare(req, binder);
    const projectKey = this.projectKeyForBinder(binder);
    const candidates: PermissionRulePreviewCandidate[] = [];
    let bestAllow: { candidate: PermissionRulePreviewCandidate; rank: number } | null = null;
    let bestAsk: { candidate: PermissionRulePreviewCandidate; rank: number } | null = null;
    let deny: PermissionRulePreviewCandidate | null = null;

    for (const rule of this.rules.values()) {
      const candidate: PermissionRulePreviewCandidate = {
        ruleId: rule.id,
        scope: rule.scope,
        effect: rule.effect,
        enabled: rule.enabled !== false,
        applies: this.ruleAppliesTo(rule, req, projectKey),
        matched: this.matchesRule(rule, enriched),
        selected: false,
      };
      candidates.push(candidate);
      if (!candidate.enabled || !candidate.applies || !candidate.matched) continue;
      const rank = scopeRank(rule.scope);
      if (candidate.effect === 'deny') {
        if (deny === null) deny = candidate;
      } else if (candidate.effect === 'ask') {
        if (bestAsk === null || rank > bestAsk.rank) bestAsk = { candidate, rank };
      } else if (bestAllow === null || rank > bestAllow.rank) {
        bestAllow = { candidate, rank };
      }
    }

    const winner = deny ?? bestAsk?.candidate ?? bestAllow?.candidate ?? null;
    if (winner !== null) winner.selected = true;
    return {
      toolName: enriched.toolName,
      classKey: enriched.classKey ?? null,
      final: winner === null ? 'none' : winner.effect,
      winnerRuleId: winner?.ruleId ?? null,
      candidates,
    };
  }

  /**
   * 会话删除时级联清理该会话的 session / run 规则（含持久化）。
   *   返回被移除的规则数；0 表示无变化（不写盘、不通知）。
   */
  removeRulesForSessions(sessionIds: readonly string[]): number {
    if (sessionIds.length === 0) return 0;
    const ids = new Set(sessionIds);
    let removed = 0;
    for (const [id, rule] of this.rules) {
      if (rule.sessionId !== null && ids.has(rule.sessionId)) {
        this.rules.delete(id);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.cache?.clear();
      this.persistRulesNow();
      this.emitRulesChanged();
    }
    return removed;
  }

  /** 清空所有 session / run 规则（session.delete deleteAll 时用）。 */
  removeSessionRules(): number {
    let removed = 0;
    for (const [id, rule] of this.rules) {
      if (rule.scope === 'session' || rule.scope === 'run') {
        this.rules.delete(id);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.cache?.clear();
      this.persistRulesNow();
      this.emitRulesChanged();
    }
    return removed;
  }

  private emitRulesChanged(): void {
    try {
      this.onRulesChanged?.();
    } catch {
      // 通知失败不影响规则变更
    }
  }

  getMode(): PermissionMode {
    return this.mode;
  }

  /** 切换审批模式（立即生效；清空缓存与分类器缓存） */
  setMode(mode: PermissionMode): void {
    if (mode === this.mode) return;
    this.mode = mode;
    this.cache?.clear();
    this.classifierCache?.clear();
  }

  /** 运行时开关「删除可回滚」（写前快照就绪后由装配层调用） */
  setReversibleDeletes(on: boolean): void {
    if (on === this.reversibleDeletes) return;
    this.reversibleDeletes = on;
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

  private cacheKey(
    detail: PermissionDetail,
    binder: WorkspaceBinder,
    sessionId?: string,
    runId?: string,
  ): string {
    // binder.root 参与键：两个项目里相同的相对路径不能互相命中缓存。
    const base = `${normalizePath(binder.root)}|${makeDecisionKey(detail, binder)}`;
    // YOLO 开关参与键：开关切换后旧决策自然失配（TTL 之外的第二道保险）
    // 审批模式同理：strict 下的「人工审核」不能命中 balanced 的自动放行结果。
    // sessionId / runId 参与键：session / run 级规则只在自己的作用域生效。
    return `${base}|yolo=${this.isYoloEnabled() ? '1' : '0'}|mode=${this.mode}|sid=${sessionId ?? ''}|rid=${runId ?? ''}`;
  }

  private yoloAppliesForWorkspace(workspaceRoot: string): boolean {
    if (this.yolo.workspaceRoot === null) return false;
    return canonicalizeWorkspaceRoot(this.yolo.workspaceRoot) === workspaceRoot;
  }

  private matchesRule(r: PermissionRule, detail: PermissionDetail): boolean {
    // 目录级规则：本次调用涉及的所有越界根目录都落在已授权目录内才算命中。
    //   这样用户「全局允许」一个目录后，该目录下不同文件 / 不同命令都能复用，
    //   而不会因为 classKey（含脚本摘要 / 绝对路径）每次都变而重新弹窗。
    if (r.match.dirRoots !== undefined) {
      if (!this.matchesToolName(r, detail)) return false;
      const roots = detail.outsideRoots ?? [];
      if (roots.length === 0) return false;
      return roots.every((root) =>
        (r.match.dirRoots as readonly string[]).some((dir) => isPathInside(dir, root)),
      );
    }
    // 类别规则优先：classKey 相等即命中（不依赖 args 的具体写法）
    if (r.match.classKey !== undefined) {
      return r.match.classKey === detail.classKey && this.matchesToolName(r, detail);
    }
    return (
      this.matchesToolName(r, detail) &&
      this.matchesArgPatterns(r, detail) &&
      this.matchesPathGlobs(r, detail) &&
      this.matchesCommandPattern(r, detail)
    );
  }

  private matchesCommandPattern(r: PermissionRule, detail: PermissionDetail): boolean {
    const pattern = r.match.commandPattern;
    if (pattern === undefined) return true;
    const command = detail.command ?? '';
    if (command === '') return false;
    try {
      return new RegExp(pattern, 'i').test(command);
    } catch {
      return false;
    }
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

/** scope 具体度：越具体越优先（allow 冲突时用；deny 永远全胜）。 */
function scopeRank(scope: AllowScope): number {
  switch (scope) {
    case 'run':
      return 4;
    case 'session':
      return 3;
    case 'project':
      return 2;
    case 'global':
      return 1;
    case 'once':
      return 0;
    default:
      return 0;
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

function withContext(
  detail: PermissionDetail,
  ctx: {
    classKey: string;
    reversible: boolean;
    mode: PermissionMode;
    outsideRoots: string[];
  },
): PermissionDetail {
  const { outsideRoots, ...rest } = ctx;
  return {
    ...detail,
    ...rest,
    ...(outsideRoots.length > 0 ? { outsideRoots } : {}),
  };
}

function withClassifier(
  detail: PermissionDetail,
  verdict: PermissionClassifierVerdict,
): PermissionDetail {
  return { ...detail, classifier: verdict };
}

/**
 * 操作类别键：同工具 + 同命令形态 / 同目录 = 同一类。
 *   - 普通命令：可执行体 + 至多两个子命令词（`npm run build`）
 *   - 破坏性命令：优先按「删除目标所在目录」归类（run 级清理循环可复用）
 *   - 路径型工具：按目标所在目录归类；工作区外的路径按绝对目录归类
 *   - 其余：工具 + tier
 */
export function deriveClassKey(
  detail: PermissionDetail,
  plan: ExecutionPlan,
  binder: WorkspaceBinder,
): string {
  const tool = detail.toolName;
  const command = plan.commands.find((c) => c.raw.trim() !== '');
  if (command !== undefined) {
    const destructive =
      command.riskFlags.includes('destructive_rm') ||
      command.riskFlags.includes('destructive_disk');
    if (destructive) {
      const dir = mutationDir(plan, binder);
      if (dir !== null) return `${tool}|rmdir:${dir}`;
      return `${tool}|exact:${normalizeCommandForClass(command.raw, binder)}`;
    }
    const signature = commandSignature(command.raw);
    if (signature !== '') {
      // 越界执行的授权必须绑定「用户当时批准的作用域」：
      //   |x: 收录本次调用涉及的全部越界根目录（不只是第一个）；
      //   |h: 是实际执行脚本的内容摘要 —— 脚本被修改后 classKey 变化，
      //       旧授权自然失效（等价于技能目录 hash 固定）。
      const roots = boundaryRootsOf(plan, binder);
      if (roots.length === 0) return `${tool}|cmd:${signature}`;
      // 只有真正执行脚本时摘要才有意义；纯路径越界（cd / git add 等）
      //   不该因为目录树里有 SKILL.md 就把 classKey 打成一次性键。
      const digest = planExecutesScript(plan) ? boundaryDigestOf(plan, binder) : null;
      return `${tool}|cmd:${signature}|x:${roots.join(',')}${digest === null ? '' : `|h:${digest}`}`;
    }
  }
  const target = plan.paths.find((p) => p.intent !== 'read') ?? plan.paths[0];
  if (target !== undefined) {
    const rel = binder.relative(target.absolute);
    if (rel !== null) return `${tool}|dir:${dirOf(rel)}`;
    const abs = normalizePath(target.absolute);
    // 附加根（系统临时目录 / 构建缓存）：只按「根」归类。
    //   子目录名往往是 mkdtemp 随机串，按它归类会导致全局允许永远命中不了。
    const addRoot = additionalRootTag(binder, abs);
    if (addRoot !== null) return `${tool}|${addRoot}`;
    return `${tool}|abs:${dirOf(abs)}`;
  }
  return `${tool}|tier:${detail.tier}`;
}

/** 「本会话 / 项目 / 全局允许」落规则时的匹配条件（破坏性命令只精确匹配） */
export function deriveRuleMatch(detail: PermissionDetail): PermissionRule['match'] {
  const destructive =
    detail.commandRisk?.some((f) => f === 'destructive_rm' || f === 'destructive_disk') === true;
  if (destructive && detail.command !== undefined) {
    return {
      toolName: detail.toolName,
      commandPattern: `^\\s*${escapeRegExp(detail.command.trim())}\\s*$`,
    };
  }
  // 越界操作：按「目录」沉淀，而不是按一次性的 classKey。
  //   否则同一目录下换个文件名 / 命令参数就会生成新 classKey，用户点过的
  //   「全局允许」几乎永远不会复用。destructive 已在上面单独精确匹配。
  //   但「执行越界脚本」必须保留 classKey（含脚本 / 技能内容摘要）：
  //   脚本内容变了就要重新审核，不能被目录级授权一路放行。
  const executesExternalScript =
    detail.findings?.some((f) => f.kind === 'external_script') === true ||
    detail.classKey?.includes('|h:') === true;
  if (
    !executesExternalScript &&
    detail.outsideRoots !== undefined &&
    detail.outsideRoots.length > 0
  ) {
    return { toolName: detail.toolName, dirRoots: [...detail.outsideRoots] };
  }
  if (detail.classKey !== undefined && detail.classKey !== '') {
    return { toolName: detail.toolName, classKey: detail.classKey };
  }
  return { toolName: detail.toolName };
}

function mutationDir(plan: ExecutionPlan, binder: WorkspaceBinder): string | null {
  const mutation = plan.paths.find((p) => p.intent !== 'read');
  if (mutation === undefined) return null;
  const rel = binder.relative(mutation.absolute);
  if (rel !== null) return dirOf(rel);
  const abs = normalizePath(mutation.absolute);
  return additionalRootTag(binder, abs) ?? dirOf(abs);
}

/** 路径落在第几个附加根内（附加根按 Guard 配置顺序稳定） */
function additionalRootTag(binder: WorkspaceBinder, abs: string): string | null {
  const idx = binder.additionalRoots.findIndex((root) => isPathInside(root, abs));
  return idx < 0 ? null : `add:${idx}`;
}

function dirOf(path: string): string {
  const idx = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return idx <= 0 ? '.' : path.slice(0, idx);
}

/** 命令类别签名：可执行体 + 至多两个非选项词 */
function commandSignature(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => stripQuotes(t))
    .filter((t) => t !== '');
  if (tokens.length === 0) return '';
  const parts = [tokens[0]!.toLowerCase()];
  for (let i = 1; i < tokens.length && parts.length < 3; i += 1) {
    const token = tokens[i]!;
    if (token.startsWith('-')) continue;
    if (token.includes('/') || token.includes('\\') || token.includes(':')) continue;
    parts.push(token.toLowerCase());
  }
  return parts.join(' ');
}

function normalizeCommandForClass(raw: string, binder: WorkspaceBinder): string {
  let text = raw.trim().replace(/\s+/g, ' ').toLowerCase();
  for (const root of [binder.root, ...binder.additionalRoots]) {
    if (root === '') continue;
    text = text.replace(new RegExp(escapeRegExp(root), 'gi'), '<ws>');
  }
  return text;
}

function stripQuotes(value: string): string {
  const first = value[0];
  if ((first === '"' || first === "'") && value.endsWith(first)) return value.slice(1, -1);
  return value;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 只读计划：所有路径都是读、所有命令只读、无语义未知 */
function isReadOnlyPlan(plan: ExecutionPlan): boolean {
  if (plan.paths.some((p) => p.intent !== 'read')) return false;
  return plan.commands.every((c) => c.readonly) && !plan.unknownSemantics;
}

/**
 * 带 shell 命令的工具：真实副作用写在命令文本里，manifest.effects 只描述了 cwd。
 *   这类工具不能走 declared_effects_safe，否则工作区内任意 execute 命令都会被静默放行。
 */
function carriesShellCommand(detail: PermissionDetail): boolean {
  if (SHELL_TOOL_NAMES.has(detail.toolName)) return true;
  const command = detail.args?.['command'];
  return typeof command === 'string' && command.trim() !== '';
}

/**
 * 快速判断「这次调用可能越界」，用于跳过决策缓存。
 *   边界类授权的 classKey 含脚本内容摘要，而缓存键不含摘要；
 *   若命中旧缓存，脚本被修改后最多 60s 内仍会复用旧授权。
 *   这里只做保守判断：宁可多走一次完整判定，也不让摘要校验被缓存绕过。
 */
function crossesBoundaryHint(detail: PermissionDetail, binder: WorkspaceBinder): boolean {
  const args = detail.args;
  if (args === undefined) return false;
  const cwd = args['cwd'];
  if (typeof cwd === 'string' && cwd !== '' && !binder.contains(cwd)) return true;

  const command = args['command'];
  if (typeof command === 'string' && commandCarriesBoundary(command, binder)) return true;

  for (const value of Object.values(args)) {
    if (typeof value !== 'string' || value === command) continue;
    if (value.startsWith('~') || value.includes('..')) return true;
    if (looksLikeAbsolutePath(value) && !binder.contains(value)) return true;
  }
  return false;
}

function commandCarriesBoundary(command: string, binder: WorkspaceBinder): boolean {
  for (const token of tokenize(command)) {
    if (token.kind !== 'word') continue;
    const word = stripQuotes(token.value);
    if (word === '' || word.startsWith('-')) continue;
    if (
      word === '..' ||
      word.startsWith('../') ||
      word.startsWith('..\\') ||
      word.startsWith('~')
    ) {
      return true;
    }
    if (!looksLikeAbsolutePath(word)) continue;
    if (!binder.contains(word)) return true;
  }
  return false;
}

function looksLikeAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/') || value.startsWith('\\\\');
}

function toClassificationPlan(
  plan: ExecutionPlan,
  binder: WorkspaceBinder,
): PermissionClassificationPlan {
  return {
    toolName: plan.toolName,
    tier: plan.tier,
    effectiveTier: plan.effectiveTier,
    unknownSemantics: plan.unknownSemantics,
    summary: plan.summary,
    commands: plan.commands.map((c) => ({
      raw: c.raw.slice(0, 400),
      readonly: c.readonly,
      riskFlags: [...c.riskFlags],
    })),
    paths: plan.paths.map((p) => ({
      raw: p.raw.slice(0, 300),
      intent: p.intent,
      insideWorkspace: binder.contains(p.absolute),
    })),
  };
}

function normalizeVerdict(value: unknown): PermissionClassifierVerdict | null {
  if (typeof value !== 'object' || value === null) return null;
  const obj = value as Record<string, unknown>;
  const risk = obj['risk'];
  if (risk !== 'low' && risk !== 'medium' && risk !== 'high') return null;
  if (typeof obj['reversible'] !== 'boolean') return null;
  const reasonCode = typeof obj['reasonCode'] === 'string' ? obj['reasonCode'] : '';
  return { risk, reversible: obj['reversible'], reasonCode: reasonCode.slice(0, 120) };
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

/**
 * 桌面端可选的「系统默认可信根」：系统临时目录 + 常见构建工具缓存。
 *
 *   这些目录不属于用户项目，但构建 / 运行 / 测试会高频读写（%TEMP%、.m2、
 *   .gradle、.npm …）。把它们作为 Guard 的附加根后，balanced 模式不会再因为
 *   「工作区外」而反复打断。默认关闭：CLI / 测试必须显式开启，避免改变
 *   它们对「越界」的严格语义。
 */
export function resolveTrustedSystemRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const roots = new Set<string>();
  for (const dir of [tmpdir(), env['TMP'], env['TEMP'], env['TMPDIR']]) {
    if (typeof dir === 'string' && dir.trim() !== '') roots.add(resolvePath(dir));
  }
  const home = homedir();
  const caches = [
    '.m2/repository',
    '.gradle',
    '.npm',
    '.pnpm-store',
    '.yarn',
    '.bun',
    '.cargo/registry',
    '.nuget/packages',
    '.cache',
    '.local/share/pnpm',
  ];
  for (const rel of caches) roots.add(resolvePath(home, rel));
  return [...roots];
}
