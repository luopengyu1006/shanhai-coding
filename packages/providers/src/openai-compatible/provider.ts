import type {
  EmbedRequest,
  FinishReason,
  LlmRequest,
  LlmStreamChunk,
  ModelCapabilities,
  ModelDescriptor,
  ModelProvider,
  ProviderConfig,
  ProviderHealth,
} from '@shanhai/contracts';
import {
  buildOpenAiChatBody,
  createSseState,
  finalizeAccumulator,
  parseSseLine,
} from '@shanhai/contracts';
import { request } from 'undici';

export interface OpenAiCompatibleProviderOptions {
  config: ProviderConfig;
  fetchImpl?: typeof fetch;
}

export class OpenAiCompatibleProvider implements ModelProvider {
  readonly id: ProviderConfig['id'];
  readonly kind = 'openai_compatible' as const;
  private readonly config: ProviderConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: OpenAiCompatibleProviderOptions) {
    this.id = opts.config.id;
    this.config = opts.config;
    this.fetchImpl = opts.fetchImpl ?? ((u, init) => undiciFetch(String(u), init));
  }

  async listModels(): Promise<ModelDescriptor[]> {
    const url = `${this.config.baseUrl.replace(/\/$/, '')}/v1/models`;
    const res = await this.fetchImpl(url, { method: 'GET' });
    if (!res.ok) {
      throw new Error(`listModels failed: ${res.status} ${res.statusText}`);
    }
    const json = (await res.json()) as { data: Array<{ id: string }> };
    return json.data.map((m) => ({
      id: m.id,
      providerId: this.id,
      displayName: m.id,
      capabilities: defaultCapabilities(),
      pricing: { promptUsdPer1k: 0, completionUsdPer1k: 0, cachedPromptUsdPer1k: 0 },
      roles: ['executor'],
      latencyHintMs: 0,
      enabled: true,
    }));
  }

  async probeCapabilities(_modelId: string): Promise<ModelCapabilities> {
    return defaultCapabilities();
  }

  async *chatStream(req: LlmRequest): AsyncIterable<LlmStreamChunk> {
    const url = `${this.config.baseUrl.replace(/\/$/, '')}/v1/chat/completions`;
    const body = buildOpenAiChatBody(req, req.meta.attempt === 0 ? '' : '', req.tools);
    body.model = req.meta.purpose ?? body.model;
    if (body.model.length === 0) body.model = 'default';
    const startMs = Date.now();
    let ttft = 0;
    let firstDelta = true;

    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: jsonHeaders(this.config),
      body: JSON.stringify(body),
      ...(req.signal ? { signal: req.signal } : {}),
    });
    if (!res.ok || res.body == null) {
      yield {
        type: 'finish',
        finishReason: classifyHttpError(res.status) satisfies FinishReason,
      };
      return;
    }

    const state = createSseState();
    const decoder = new TextDecoder();
    let buffer = '';

    const reader = res.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep = buffer.indexOf('\n');
      while (sep !== -1) {
        const line = buffer.slice(0, sep).replace(/\r$/, '');
        buffer = buffer.slice(sep + 1);
        if (line.startsWith('data:') || line.startsWith('event:') || line.length > 0) {
          const { chunks } = parseSseLine({ rawLine: line, state });
          for (const c of chunks) {
            if (firstDelta && c.type === 'text_delta') {
              ttft = Date.now() - startMs;
              firstDelta = false;
            }
            yield c;
          }
        }
        sep = buffer.indexOf('\n');
      }
    }

    const finalized = finalizeAccumulator(state, body.model, this.id);
    for (const c of finalized.chunks) {
      if (c.type === 'usage') {
        yield {
          type: 'usage',
          usage: {
            ...c.usage,
            latencyMs: Date.now() - startMs,
            ttftMs: ttft,
          },
        };
      } else {
        yield c;
      }
    }
    if (
      finalized.toolCalls.length > 0 &&
      (state.finishReason == null || state.finishReason === 'stop')
    ) {
      yield { type: 'finish', finishReason: 'tool_calls' };
    }
  }

  async healthCheck(): Promise<ProviderHealth> {
    try {
      const res = await this.fetchImpl(`${this.config.baseUrl.replace(/\/$/, '')}/v1/models`, {
        method: 'GET',
      });
      return {
        ok: res.ok,
        latencyMs: 0,
        consecutiveFailures: res.ok ? 0 : 1,
        circuitState: 'closed',
      };
    } catch (e) {
      return {
        ok: false,
        latencyMs: 0,
        consecutiveFailures: 1,
        circuitState: 'closed',
        lastError: (e as Error).message,
      };
    }
  }

  async embed(req: EmbedRequest): Promise<number[][]> {
    const url = `${this.config.baseUrl.replace(/\/$/, '')}/v1/embeddings`;
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: jsonHeaders(this.config),
      body: JSON.stringify({
        model: req.model,
        input: req.inputs,
        ...(req.dimensions ? { dimensions: req.dimensions } : {}),
      }),
    });
    if (!res.ok) throw new Error(`embed failed: ${res.status}`);
    const json = (await res.json()) as { data: Array<{ embedding: number[] }> };
    return json.data.map((d) => d.embedding);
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

function jsonHeaders(c: ProviderConfig): Record<string, string> {
  const h: Record<string, string> = { 'content-type': 'application/json' };
  if (c.apiKey) h.authorization = `Bearer ${c.apiKey}`;
  if (c.headers) Object.assign(h, c.headers);
  return h;
}

function classifyHttpError(status: number): FinishReason {
  if (status === 401 || status === 403) return 'error';
  if (status === 429) return 'error';
  if (status >= 500) return 'error';
  if (status === 400) return 'error';
  return 'error';
}

async function undiciFetch(url: string, init: RequestInit | undefined): Promise<Response> {
  const headers: Record<string, string> = {};
  if (init?.headers) {
    const h = init.headers;
    if (h instanceof Headers) {
      for (const [k, v] of h.entries()) headers[k] = v;
    } else if (Array.isArray(h)) {
      for (const pair of h) {
        if (Array.isArray(pair) && pair.length === 2) {
          const k = pair[0];
          const v = pair[1];
          if (typeof k === 'string') headers[k] = String(v);
        }
      }
    } else {
      Object.assign(headers, h as Record<string, string>);
    }
  }
  const res = await request(url, {
    method: ((init?.method as string | undefined) ?? 'GET') as 'GET',
    headers,
    ...(init?.body != null ? { body: init.body as string } : {}),
  });
  return new Response(res.body, {
    status: res.statusCode,
    headers: res.headers as unknown as Record<string, string>,
  });
}
