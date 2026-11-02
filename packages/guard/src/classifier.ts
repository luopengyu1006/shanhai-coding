/**
 * 灰色区权限分类器端口。
 *
 * 分层约定（见 Guard.decide）：
 *   L0 critical findings → 永远人工，不经过分类器
 *   L1 确定性规则     → 直接 allow / notice / modal
 *   L2 本文件的分类器 → 只处理「L1 判不了、又不是 critical」的灰色区
 *
 * 分类器只能收紧或放宽「灰色区」的提醒强度，不能覆盖 L0；
 * 返回 null 表示拒绝表态（超时 / 解析失败 / 无 provider）→ 调用方 fail-closed。
 */
import type {
  PermissionClassifierVerdict,
  PermissionDetail,
  PermissionMode,
  PermissionTier,
  SensitiveFinding,
} from '@shanhai/contracts';

export interface ClassificationPath {
  raw: string;
  intent: 'read' | 'write' | 'delete';
  insideWorkspace: boolean;
}

export interface ClassificationCommand {
  raw: string;
  readonly: boolean;
  riskFlags: readonly string[];
}

/** 传给分类器的结构化执行计划（不含任何文件内容，避免注入面） */
export interface PermissionClassificationPlan {
  toolName: string;
  tier: PermissionTier;
  effectiveTier: PermissionTier;
  commands: readonly ClassificationCommand[];
  paths: readonly ClassificationPath[];
  unknownSemantics: boolean;
  summary: string;
}

export interface PermissionClassificationInput {
  mode: PermissionMode;
  detail: PermissionDetail;
  plan: PermissionClassificationPlan;
  findings: readonly SensitiveFinding[];
  /** 该操作是否可回滚（工作区内 + 写前快照） */
  reversible: boolean;
  workspaceRoot: string;
  sessionId?: string;
  runId?: string;
}

export interface PermissionClassifier {
  classify(input: PermissionClassificationInput): Promise<PermissionClassifierVerdict | null>;
}

/**
 * 无 LLM 时的确定性兜底分类器。
 *   它只敢把「只读 / 可回滚且完全在工作区内」判成 low；
 *   其余一律 medium → 交回人工。绝不自动放行不确定操作。
 */
export class HeuristicPermissionClassifier implements PermissionClassifier {
  async classify(input: PermissionClassificationInput): Promise<PermissionClassifierVerdict> {
    const { plan, findings } = input;
    if (plan.unknownSemantics || plan.effectiveTier === 'destructive') {
      return { risk: 'high', reversible: false, reasonCode: 'unknown_or_destructive' };
    }
    const onlyReads = plan.paths.every((p) => p.intent === 'read');
    const onlyReadonlyCommands = plan.commands.every((c) => c.readonly);
    if (plan.effectiveTier === 'read' && onlyReads && onlyReadonlyCommands) {
      return {
        risk: 'low',
        reversible: true,
        reasonCode: findings.length === 0 ? 'read_only' : 'read_only_with_findings',
      };
    }
    if (plan.effectiveTier === 'network') {
      return { risk: 'medium', reversible: false, reasonCode: 'network_effect' };
    }
    const writes = plan.paths.filter((p) => p.intent !== 'read');
    if (writes.length === 0) {
      // 有执行语义但解析不出路径 → 不敢自动放行
      return { risk: 'medium', reversible: false, reasonCode: 'non_readonly_without_paths' };
    }
    const outside = writes.some((p) => !p.insideWorkspace);
    if (!outside && input.reversible) {
      return { risk: 'low', reversible: true, reasonCode: 'in_workspace_reversible' };
    }
    return { risk: 'medium', reversible: false, reasonCode: 'mutation_without_reversibility' };
  }
}
