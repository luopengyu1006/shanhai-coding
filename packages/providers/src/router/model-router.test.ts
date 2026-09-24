import type { LlmRequest, ModelDescriptor } from '@shanhai/contracts';
import { asProviderId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { defaultRoutingPolicy, ModelRouter } from './model-router.ts';

function makeDescriptor(
  id: string,
  capabilities: Partial<ModelDescriptor['capabilities']> = {},
): ModelDescriptor {
  return {
    id,
    providerId: asProviderId('mock'),
    displayName: id,
    capabilities: {
      streaming: true,
      toolCalling: 'native',
      parallelToolCalls: true,
      vision: false,
      audio: false,
      reasoning: false,
      promptCaching: 'none',
      contextWindow: 32_768,
      maxOutputTokens: 8_192,
      supportsSystemRole: true,
      strictJsonSchema: false,
      ...capabilities,
    },
    pricing: { promptUsdPer1k: 0, completionUsdPer1k: 0, cachedPromptUsdPer1k: 0 },
    roles: ['executor'],
    latencyHintMs: 0,
    enabled: true,
  };
}

function buildReq(role: 'executor' | 'planner'): LlmRequest {
  return {
    role,
    messages: [],
    meta: { sessionId: 's' as never, runId: 'r' as never, purpose: 'test', attempt: 1 },
  };
}

describe('ModelRouter', () => {
  it('resolves default role assignment', () => {
    const catalog = new Map<string, ModelDescriptor>([
      ['executor-default', makeDescriptor('executor-default')],
    ]);
    const r = new ModelRouter({
      policy: defaultRoutingPolicy(),
      catalog,
      budgetPressureThreshold: 0.8,
    });
    const m = r.resolve(buildReq('executor'), {
      estimatedInputTokens: 0,
      requiresVision: false,
      budgetPressure: 0,
      sessionStage: 'explore',
      purpose: 'exec',
    });
    expect(m.modelId).toBe('executor-default');
  });

  it('downgrades when budget pressure exceeds threshold', () => {
    const catalog = new Map<string, ModelDescriptor>([
      ['executor-default', makeDescriptor('executor-default')],
      ['fallback-default', makeDescriptor('fallback-default')],
    ]);
    const policy = defaultRoutingPolicy();
    policy.downgradeChain.executor = ['fallback-default'];
    const r = new ModelRouter({ policy, catalog, budgetPressureThreshold: 0.8 });
    const m = r.resolve(buildReq('executor'), {
      estimatedInputTokens: 0,
      requiresVision: false,
      budgetPressure: 0.9,
      sessionStage: 'implement',
      purpose: 'exec',
    });
    expect(m.modelId).toBe('fallback-default');
    expect(m.reason).toContain('budget_pressure=downgrade');
  });

  it('switches to vision model when required', () => {
    const catalog = new Map<string, ModelDescriptor>([
      ['executor-default', makeDescriptor('executor-default', { vision: false })],
      ['vision-default', makeDescriptor('vision-default', { vision: true })],
    ]);
    const policy = defaultRoutingPolicy();
    policy.roleAssignments.vision = 'vision-default';
    const r = new ModelRouter({ policy, catalog, budgetPressureThreshold: 0.8 });
    const m = r.resolve(buildReq('executor'), {
      estimatedInputTokens: 0,
      requiresVision: true,
      budgetPressure: 0,
      sessionStage: 'implement',
      purpose: 'exec',
    });
    expect(m.modelId).toBe('vision-default');
  });

  it('applies highest-priority matching rule first', () => {
    const catalog = new Map<string, ModelDescriptor>([
      ['executor-default', makeDescriptor('executor-default')],
      ['planner-default', makeDescriptor('planner-default')],
      ['fallback-default', makeDescriptor('fallback-default')],
    ]);
    const policy = defaultRoutingPolicy();
    policy.rules.push({
      when: { purposeMatches: 'plan' },
      apply: { role: 'planner' },
      priority: 5,
    });
    policy.rules.push({
      when: { purposeMatches: 'plan' },
      apply: { role: 'fallback' },
      priority: 10,
    });
    const r = new ModelRouter({ policy, catalog, budgetPressureThreshold: 0.8 });
    const m = r.resolve(buildReq('executor'), {
      estimatedInputTokens: 0,
      requiresVision: false,
      budgetPressure: 0,
      sessionStage: 'plan' as never,
      purpose: 'plan-something',
    });
    expect(m.modelId).toBe('planner-default');
  });

  it('throws NoAvailableModel when nothing resolves', () => {
    const catalog = new Map<string, ModelDescriptor>();
    const r = new ModelRouter({
      policy: defaultRoutingPolicy(),
      catalog,
      budgetPressureThreshold: 0.8,
    });
    expect(() =>
      r.resolve(buildReq('executor'), {
        estimatedInputTokens: 0,
        requiresVision: false,
        budgetPressure: 0,
        sessionStage: 'implement',
        purpose: 'x',
      }),
    ).toThrow();
  });
});
