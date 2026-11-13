import type { IsoTimestamp, RunId, SessionId } from './ids.ts';
import type { ToolEffect } from './tool.ts';
import type { SensitiveFinding } from './workspace.ts';

export type PermissionTier = 'read' | 'write' | 'execute' | 'network' | 'destructive';

export type PermissionEffect = 'allow' | 'deny' | 'ask';

/**
 * 审批模式（三档）：
 *   strict   严格审批：规则无法判定为安全的一律人工审核（notice 也升级为 modal）
 *   balanced 平衡（默认）：确定性规则优先；灰色区交给分类器，low+可回滚自动放行
 *   open     放开：不再弹窗，全部自动放行（仅显式 deny 规则仍生效）
 */
export type PermissionMode = 'strict' | 'balanced' | 'open';

/** 分类器对灰色区操作的风险裁决 */
export interface PermissionClassifierVerdict {
  risk: 'low' | 'medium' | 'high';
  /** 该操作是否可回滚（有快照 / 回收站 / 只读） */
  reversible: boolean;
  /** 结构化理由码（用于审计与规则沉淀，不做自由文本展示） */
  reasonCode: string;
}

/**
 * 提醒强度（步骤 4：区分「强提醒」与「弱提醒」）。
 *
 * modal：必须打断用户。用于不可逆 / 越界 / 提权 / 破坏性 / 凭据访问。
 * notice：可展示但不必阻塞。用于工作区内、无 findings 的常规 write / execute
 *        （例如白名单外的构建命令），避免规则不完备时把用户淹没在弹窗里。
 *
 * 语义约束：notice 只降低「打断程度」，不改变判定结果——是否放行仍由
 * Guard.decide 的 allow/ask/deny 决定；notice 也允许被记住（不像 critical）。
 */
export type PermissionPromptLevel = 'modal' | 'notice';

/**
 * 授权作用域。'run' = 仅本次任务（runId 绑定，run 结束后不再命中）。
 */
export type AllowScope = 'once' | 'run' | 'session' | 'project' | 'global';

export interface PermissionDetail {
  tool?: string;
  toolName: string;
  tier: PermissionTier;
  argsSummary?: string;
  args?: Record<string, unknown>;
  argsDigest?: string;
  riskFactors?: CommandRiskFlag[];
  explanation?: string;
  command?: string;
  commandTokens?: string[];
  commandRisk?: CommandRiskFlag[];
  diffPreview?: {
    filePath: string;
    hunks: number;
    added: number;
    removed: number;
  };
  /** 敏感操作判定结果（见 SensitiveFinding）；命中 critical 时必须人工审核 */
  findings?: SensitiveFinding[];
  /**
   * true = 命中了「行为危险」类 critical（提权 / 破坏性 / 凭据 / 远程代码），
   * UI 必须弹审核且不提供「本会话记住」。
   * 越界路径 / 外部脚本（boundary）不再置 true：仍然 modal 打断，但允许按
   * classKey 记住（授权绑定越界根目录）；越界删除同样不可记忆。
   */
  requiresReview?: boolean;
  /**
   * 提醒强度（步骤 4）。默认 'modal'（强提醒）。
   *   'notice' 表示本次可以「非阻塞式」告知（如工具卡片打标 / 折叠记录），
   *   典型场景是工作区内、无敏感 findings 的常规 write / execute。
   */
  promptLevel?: PermissionPromptLevel;
  /**
   * 工具自述的副作用（ToolManifest.effects 透传）。
   *   Guard 优先按它构建执行计划；缺失时才回退到 args 键名推断。
   */
  effects?: ToolEffect[];
  /**
   * 操作类别键（由 Guard 依据执行计划派生）。
   *   同一类操作（同工具 + 同命令形态 / 同目录）共享 classKey：
   *   - 规则按 classKey 命中（「本会话允许」= 允许这一类，而不是仅这一次）
   *   - run 级授权、分类器结果缓存、审计聚合都以它为键
   */
  classKey?: string;
  /** 该操作是否可回滚（工作区内且有写前快照 / 回收站） */
  reversible?: boolean;
  /** 灰色区分类器裁决（仅 balanced 模式可能给出） */
  classifier?: PermissionClassifierVerdict;
  /** 本次判定生效的审批模式 */
  mode?: PermissionMode;
  /**
   * 本次调用涉及的越界根目录（由 Guard 依据执行计划派生，已归一化）。
   *   「全局 / 项目 / 会话允许」用它沉淀目录级规则（match.dirRoots），
   *   从而让同一目录下的后续操作复用授权，而不是每次生成新的 classKey。
   */
  outsideRoots?: string[];
}

export type CommandRiskFlag =
  | 'destructive_rm'
  | 'destructive_disk'
  | 'permission_change'
  | 'network_call'
  | 'downloads_script'
  | 'elevated_shell'
  | 'background_daemon'
  | 'env_modification';

export interface UserQuestionOption {
  label: string;
  description: string;
  preview?: string;
}

export interface UserQuestion {
  question: string;
  header: string;
  options: UserQuestionOption[];
  multiSelect: boolean;
}

export interface PermissionDecision {
  effect: PermissionEffect;
  scope: AllowScope;
  reason?: string;
  remembered: boolean;
  /** scope='run' 时绑定到哪个 run；缺省视为不生效（避免误扩权） */
  runId?: RunId;
}

/** 规则来源：用户手工沉淀 / 远端（飞书）创建 / 系统内置 */
export type PermissionRuleSource = 'user' | 'remote' | 'system';

export interface PermissionRule {
  id: string;
  scope: AllowScope;
  /** scope='project' 时必填：deriveProjectKeyId(workspaceRoot)；其它 scope 为 null */
  projectKey: string | null;
  /** scope='session' 时必填：绑定的会话；其它 scope 为 null */
  sessionId: SessionId | null;
  /**
   * scope='run' 时必填：绑定的 run。
   *   run 级授权日常走 Guard.runAllowances（内存 TTL）；此字段只服务于
   *   rules.add / 远端显式落规则等「把 run 规则真写进规则表」的路径。
   */
  runId?: RunId | null;
  match: {
    toolName: string | readonly string[];
    argsHash?: string;
    pattern?: string;
    argPatterns?: Record<string, string>;
    pathGlobs?: string[];
    /** 操作类别键：与 PermissionDetail.classKey 相等即命中 */
    classKey?: string;
    /**
     * 目录级授权：本次调用的所有越界根目录都落在这些目录内时命中。
     *   用于「全局允许」一个工作区外目录后，该目录下的后续操作不再重复弹窗。
     *   比 classKey 更稳定（不含文件名 / 脚本摘要），但只覆盖路径边界类判定。
     */
    dirRoots?: string[];
    /** 命令类操作的类别前缀（如 `^npm\s+run\s+build\b`） */
    commandPattern?: string;
  };
  effect: PermissionEffect;
  fingerprint: string;
  hitCount: number;
  createdAt: IsoTimestamp;
  note?: string;
  /**
   * 是否启用；缺省 = true（旧持久化文件没有该字段）。
   *   false 时规则保留但不参与匹配（设置页可随时恢复）。
   */
  enabled?: boolean;
  /** 规则来源（用于设置页区分「我加的」与「远端同步的」） */
  source?: PermissionRuleSource;
  /** 最近一次命中时间（evaluateRules 命中时更新；用于「规则为什么没生效」排查） */
  lastHitAt?: IsoTimestamp;
}

export interface AuthorizeRequest {
  detail: PermissionDetail;
  fingerprint?: string;
  /**
   * 本次调用所属会话的工作区根（per-session 绑定）。
   * 不传时退回 Guard 构造时的默认根；传了就用它做越界判定与缓存键，
   * 从而让「多项目并行会话」各自以自己的目录为边界。
   */
  workspaceRoot?: string;
  /** 会话 / run 标识：run 级授权与审计需要（可选，缺省不影响判定） */
  sessionId?: SessionId;
  runId?: RunId;
}

export type AuthorizeVia =
  | 'yolo'
  | 'rule'
  | 'tier_readonly'
  | 'tier_network_allowlist'
  | 'readonly_command'
  /** 步骤 3：工具声明的副作用全部落在工作区内且无敏感项（manifest.effects） */
  | 'declared_effects_safe'
  /** 工作区内、可回滚（写前快照 / 回收站）的删除或写入 */
  | 'reversible'
  /** 越界只读：不改变任何状态，仅弱提醒 */
  | 'readonly_outside'
  /** 本次 run 内同类操作已授权 */
  | 'run_allowance'
  /** 灰色区分类器判定 low 风险 */
  | 'classifier'
  /** open 模式：不弹窗，全部自动放行（仅显式 deny 规则可拒绝） */
  | 'mode_open';

export type AuthorizeOutcome =
  | { allowed: true; via: AuthorizeVia; ruleId?: string }
  | { allowed: false; reason: string; findings?: SensitiveFinding[] }
  | {
      allowed: 'ask';
      request: PermissionDetail;
      findings?: SensitiveFinding[];
      requiresReview?: boolean;
      /**
       * 步骤 4：本次提醒强度。缺省 'modal'（强提醒 / 必须打断）。
       *   'notice' = 可非阻塞告知；调用方（desktop broker / renderer）据此决定
       *   弹模态框还是仅在工具卡片上打标。
       */
      promptLevel?: PermissionPromptLevel;
    };

export interface YoloConfirmation {
  workspaceRoot: string;
  understoodRisks: string[];
  expiresAt?: string;
}

// ───── 审批历史（设置页「最近审批」）───────────────────────────────────────
//   * 数据源是持久化的 session events（permission.requested / permission.decided），
//     与「规则表」是两件事：规则是沉淀结果，历史是每一次人工裁决。
//   * 只返回已经裁决过的请求（pending 不进入历史）。

/** shanhai.permission.history.list params */
export interface PermissionHistoryListParams {
  /** 返回条数上限（缺省 20，主进程硬上限 100） */
  limit?: number;
}

export interface PermissionHistoryEntry {
  /** 一次审批请求的唯一 id（permission.requested / decided 共用） */
  requestId: string;
  at: IsoTimestamp;
  sessionId: SessionId;
  sessionTitle: string | null;
  runId: RunId | null;
  toolName: string;
  tier: PermissionTier;
  /** 用户最终选择的效果（allow / deny） */
  effect: PermissionEffect;
  /** 该次裁决的作用域（once / run / session / project / global） */
  scope: AllowScope;
  /** 是否沉淀成长期规则 */
  remembered: boolean;
}

/** shanhai.permission.history.list result */
export interface PermissionHistoryListResult {
  entries: PermissionHistoryEntry[];
}

// ───── 规则试算（设置页「规则试算」/ 排障）─────────────────────────────

/** shanhai.permission.rules.preview params */
export interface PermissionRulePreviewParams {
  toolName: string;
  /** 缺省 write（只看规则匹配时通常足够；classKey 会随之派生） */
  tier?: PermissionTier;
  args?: Record<string, unknown>;
  sessionId?: SessionId;
  runId?: RunId;
  /** 本次调用所属会话的工作区根（用于 project 规则绑定与 classKey） */
  workspaceRoot?: string;
}

export interface PermissionRulePreviewCandidate {
  ruleId: string;
  scope: AllowScope;
  effect: PermissionEffect;
  enabled: boolean;
  /** scope 绑定是否适用（session / project 是否匹配本次请求） */
  applies: boolean;
  /** 匹配条件（toolName / classKey / args / path / command）是否命中 */
  matched: boolean;
  /** 是否为规则层最终胜出的那条 */
  selected: boolean;
}

/** shanhai.permission.rules.preview result */
export interface PermissionRulePreviewResult {
  toolName: string;
  classKey: string | null;
  /** 规则层结论；none = 无规则命中（后续由 YOLO / 模式 / 分类器决定） */
  final: 'allow' | 'deny' | 'ask' | 'none';
  winnerRuleId: string | null;
  candidates: PermissionRulePreviewCandidate[];
}
