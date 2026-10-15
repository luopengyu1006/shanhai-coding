import type {
  LlmRequest,
  LlmStreamChunk,
  ModelCapabilities,
  ModelDescriptor,
  ModelProvider,
  ProviderHealth,
} from '@shanhai/contracts';
import { asProviderId, type FinishReason, type LlmMessage } from '@shanhai/contracts';

export type MockStep =
  | {
      kind: 'text';
      text: string;
      usage?: {
        promptTokens?: number;
        completionTokens?: number;
        cachedPromptTokens?: number;
        /** §Cost-fix：mock 也允许携带 costUsd，供 orchestrator 端 usage 断言使用 */
        costUsd?: number;
      };
    }
  | { kind: 'tool_calls'; calls: Array<{ id: string; name: string; args: unknown }>; text?: string }
  | { kind: 'malformed_args'; raw: string }
  | { kind: 'length_cutoff'; partial: string }
  | { kind: 'finish'; reason: FinishReason };

export interface MockScenario {
  id: string;
  modelId?: string;
  steps: MockStep[];
  onFailure?: { atStep: number; error: { status: number; body: unknown } };
  latencyMs?: number;
  modelCapabilities?: Partial<ModelCapabilities>;
}

export interface MockProviderOptions {
  scenario: MockScenario;
}

export class MockProvider implements ModelProvider {
  readonly id = asProviderId('mock');
  readonly kind = 'mock' as const;
  private stepIndex = 0;
  private readonly scenario: MockScenario;
  private readonly health: ProviderHealth;

  constructor(opts: MockProviderOptions) {
    this.scenario = opts.scenario;
    this.health = {
      ok: true,
      latencyMs: 0,
      consecutiveFailures: 0,
      circuitState: 'closed',
    };
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [
      {
        id: this.scenario.modelId ?? 'mock-model',
        providerId: this.id,
        displayName: 'Mock Model',
        capabilities: { ...defaultCapabilities(), ...this.scenario.modelCapabilities },
        pricing: { promptUsdPer1k: 0, completionUsdPer1k: 0, cachedPromptUsdPer1k: 0 },
        roles: ['planner', 'executor', 'compactor', 'classifier', 'embedder', 'vision', 'fallback'],
        latencyHintMs: 0,
        enabled: true,
      },
    ];
  }

  async probeCapabilities(): Promise<ModelCapabilities> {
    return { ...defaultCapabilities(), ...this.scenario.modelCapabilities };
  }

  async healthCheck(): Promise<ProviderHealth> {
    return this.health;
  }

  async embed(): Promise<number[][]> {
    throw new Error('mock provider does not implement embed');
  }

  async countTokens(text: string): Promise<number> {
    return Math.max(1, Math.ceil(text.length / 3.6));
  }

  async *chatStream(_req: LlmRequest): AsyncIterable<LlmStreamChunk> {
    await this.applyLatency();
    if (this.shouldFail()) {
      yield { type: 'finish', finishReason: 'error' };
      return;
    }
    while (this.stepIndex < this.scenario.steps.length) {
      const step = this.scenario.steps[this.stepIndex];
      this.stepIndex += 1;
      if (!step) break;
      yield* this.emitStep(step);
    }
    if (this.stepIndex >= this.scenario.steps.length) {
      yield { type: 'finish', finishReason: 'stop' };
    }
  }

  private async applyLatency(): Promise<void> {
    if (this.scenario.latencyMs && this.scenario.latencyMs > 0) {
      await new Promise((r) => setTimeout(r, this.scenario.latencyMs));
    }
  }

  private shouldFail(): boolean {
    const failure = this.scenario.onFailure;
    return Boolean(failure && this.stepIndex >= failure.atStep);
  }

  private async *emitStep(step: MockStep): AsyncGenerator<LlmStreamChunk, void, unknown> {
    switch (step.kind) {
      case 'text':
        yield* this.emitText(step);
        break;
      case 'tool_calls':
        yield* this.emitToolCalls(step);
        break;
      case 'malformed_args':
        yield { type: 'tool_call_delta', index: 0, name: 'broken', argsJsonFragment: step.raw };
        yield { type: 'finish', finishReason: 'tool_calls' };
        break;
      case 'length_cutoff':
        yield { type: 'text_delta', text: step.partial };
        yield { type: 'finish', finishReason: 'length' };
        break;
      case 'finish':
        yield { type: 'finish', finishReason: step.reason };
        break;
    }
  }

  private async *emitText(
    step: Extract<MockStep, { kind: 'text' }>,
  ): AsyncGenerator<LlmStreamChunk, void, unknown> {
    yield { type: 'text_delta', text: step.text };
    if (!step.usage) return;
    yield {
      type: 'usage',
      usage: {
        promptTokens: step.usage.promptTokens ?? 0,
        completionTokens: step.usage.completionTokens ?? 0,
        cachedPromptTokens: step.usage.cachedPromptTokens ?? 0,
        costUsd: step.usage.costUsd ?? 0,
        modelId: this.scenario.modelId ?? 'mock',
        providerId: this.id,
        latencyMs: 0,
        ttftMs: 0,
      },
    };
  }

  private async *emitToolCalls(
    step: Extract<MockStep, { kind: 'tool_calls' }>,
  ): AsyncGenerator<LlmStreamChunk, void, unknown> {
    if (step.text) yield { type: 'text_delta', text: step.text };
    for (let i = 0; i < step.calls.length; i += 1) {
      const c = step.calls[i];
      if (!c) continue;
      yield {
        type: 'tool_call_delta',
        index: i,
        id: c.id as unknown as LlmMessage['role'] extends never ? never : never,
        name: c.name,
        argsJsonFragment: JSON.stringify(c.args),
      };
    }
    yield { type: 'finish', finishReason: 'tool_calls' };
  }
}

function defaultCapabilities(): ModelCapabilities {
  return {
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
  };
}

export function createMockProvider(scenario: MockScenario): ModelProvider {
  return new MockProvider({ scenario });
}
