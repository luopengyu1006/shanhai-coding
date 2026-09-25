import type {
  LlmRequest,
  ModelDescriptor,
  ModelRole,
  ProviderId,
  ResolvedModel,
  RoutingContext,
  RoutingPolicy,
} from '@shanhai/contracts';
import { ModelNoFallbackError } from '@shanhai/contracts';

export interface ModelRouterOptions {
  policy: RoutingPolicy;
  catalog: Map<string, ModelDescriptor>;
  budgetPressureThreshold: number;
}

export class ModelRouter {
  constructor(private readonly opts: ModelRouterOptions) {}

  resolve(req: LlmRequest, ctx: RoutingContext): ResolvedModel {
    const policy = this.opts.policy;
    let candidateId = this.applyBudgetDowngrade(policy, req, ctx);
    candidateId = this.applyRules(policy, candidateId, req, ctx);

    if (ctx.requiresVision) {
      const visionModel = this.findByCapability('vision');
      if (visionModel) candidateId = visionModel;
    }

    this.noteToolCallingDowngrade(candidateId, req);

    const finalId = this.resolveFinalId(policy, candidateId, req);
    const descriptor = this.opts.catalog.get(finalId);
    if (!descriptor) throw this.noFallbackError(req, finalId);
    return {
      modelId: descriptor.id,
      providerId: descriptor.providerId as ProviderId,
      role: req.role,
      reason: this.composeReason(req, ctx, finalId),
    };
  }

  private applyBudgetDowngrade(
    policy: RoutingPolicy,
    req: LlmRequest,
    ctx: RoutingContext,
  ): string | undefined {
    const candidateId = policy.roleAssignments[req.role];
    const chain = policy.downgradeChain[req.role];
    if (ctx.budgetPressure <= this.opts.budgetPressureThreshold || !chain?.length) {
      return candidateId;
    }
    return this.pickFirstAvailable(chain) ?? candidateId;
  }

  private applyRules(
    policy: RoutingPolicy,
    candidateId: string | undefined,
    req: LlmRequest,
    ctx: RoutingContext,
  ): string | undefined {
    const rules = [...policy.rules].sort((a, b) => b.priority - a.priority);
    let resolved = candidateId;
    for (const r of rules) {
      if (!this.matchesRule(r, ctx, req)) continue;
      resolved = this.applyRule(r, policy, resolved);
    }
    return resolved;
  }

  private applyRule(
    r: RoutingPolicy['rules'][number],
    policy: RoutingPolicy,
    candidateId: string | undefined,
  ): string | undefined {
    if (r.apply.modelId) return r.apply.modelId;
    if (r.apply.role && policy.roleAssignments[r.apply.role]) {
      return policy.roleAssignments[r.apply.role];
    }
    return candidateId;
  }

  private noteToolCallingDowngrade(candidateId: string | undefined, req: LlmRequest): void {
    if (!req.tools || req.tools.length === 0) return;
    const model = this.opts.catalog.get(candidateId ?? '');
    if (model && model.capabilities.toolCalling === 'none') {
      // 降级为 prompted 模式：保持 candidateId，但调用方负责把 schema 渲染进 system
      // 本类不感知 prompt 内容
    }
  }

  private resolveFinalId(
    policy: RoutingPolicy,
    candidateId: string | undefined,
    req: LlmRequest,
  ): string {
    const finalId = candidateId ?? '';
    if (this.opts.catalog.has(finalId)) return finalId;
    const fallback = policy.downgradeChain[req.role] ?? [];
    for (const f of fallback) {
      if (this.opts.catalog.has(f)) return f;
    }
    return finalId;
  }

  private noFallbackError(
    req: LlmRequest,
    finalId: string,
  ): InstanceType<typeof ModelNoFallbackError> {
    return new ModelNoFallbackError({
      message: `no available model for role=${req.role}`,
      userMessage: '无可用模型',
      details: { role: req.role, attempted: finalId },
    });
  }

  private matchesRule(
    r: RoutingPolicy['rules'][number],
    ctx: RoutingContext,
    req: LlmRequest,
  ): boolean {
    const w = r.when;
    if (w.purposeMatches && !new RegExp(w.purposeMatches).test(ctx.purpose)) return false;
    if (w.estimatedInputTokensGt != null && ctx.estimatedInputTokens <= w.estimatedInputTokensGt)
      return false;
    if (w.requiresVision && !ctx.requiresVision) return false;
    if (w.budgetPressureGt != null && ctx.budgetPressure <= w.budgetPressureGt) return false;
    if (w.sessionStage && ctx.sessionStage !== w.sessionStage) return false;
    void req;
    return true;
  }

  private pickFirstAvailable(chain: readonly string[]): string | null {
    for (const id of chain) {
      if (this.opts.catalog.has(id)) return id;
    }
    return null;
  }

  private findByCapability(capability: 'vision'): string | null {
    for (const [id, m] of this.opts.catalog.entries()) {
      if (capability === 'vision' && m.capabilities.vision) return id;
    }
    return null;
  }

  private composeReason(req: LlmRequest, ctx: RoutingContext, modelId: string): string {
    const parts: string[] = [`role=${req.role}`, `model=${modelId}`];
    if (ctx.budgetPressure > this.opts.budgetPressureThreshold)
      parts.push('budget_pressure=downgrade');
    if (ctx.requiresVision) parts.push('vision=switched');
    return parts.join(';');
  }
}

export interface RoleSlotDefaults {
  planner: string;
  executor: string;
  compactor: string;
  classifier: string;
  embedder: string;
  vision: string;
  fallback: string;
}

export const DEFAULT_ROLE_ASSIGNMENTS: RoleSlotDefaults = {
  planner: 'planner-default',
  executor: 'executor-default',
  compactor: 'compactor-default',
  classifier: 'classifier-default',
  embedder: 'embedder-default',
  vision: 'vision-default',
  fallback: 'fallback-default',
};

export const DEFAULT_DOWNGRADE_CHAIN: Record<ModelRole, string[]> = {
  planner: ['planner-default'],
  executor: ['executor-default', 'fallback-default'],
  compactor: ['compactor-default'],
  classifier: ['classifier-default'],
  embedder: ['embedder-default'],
  vision: ['vision-default'],
  fallback: [],
};

export function defaultRoutingPolicy(): RoutingPolicy {
  return {
    roleAssignments: { ...DEFAULT_ROLE_ASSIGNMENTS },
    downgradeChain: { ...DEFAULT_DOWNGRADE_CHAIN },
    rules: [],
  };
}
