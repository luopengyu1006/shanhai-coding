import type {
  EmbedRequest,
  FinishReason,
  LlmRequest,
  LlmStreamChunk,
  ModelCapabilities,
  ModelDescriptor,
  ModelEffort,
  ModelProvider,
  ProviderConfig,
  ProviderHealth,
} from '@shanhai/contracts';
import { ProviderTimeoutError, ProviderUnavailableError, ShanhaiError } from '@shanhai/contracts';
import { Agent, request } from 'undici';
import { CircuitBreaker, type CircuitKey } from '../retry/circuit-breaker.ts';
import { extractErrorCode, isAbortError, requestWithRetry } from '../retry/request-retry.ts';
import {
  buildOpenAiChatBody,
  createSseState,
  estimatePromptTokensFromRequest,
  finalizeAccumulator,
  type OpenAiChatRequestBody,
  parseSseLine,
  type SseAccumulatorState,
} from './sse.ts';

export interface OpenAiCompatibleProviderOptions {
  config: ProviderConfig;
  modelId?: string;
  fetchImpl?: typeof fetch;
  /**
   * §llm-resilience P1：熔断器。不传时用模块级共享单例（按 providerId::modelId 分桶，
   *   多个 provider 实例共享同一份健康视图 —— 同模型多 session 不会各自从零计数）。
   */
  circuitBreaker?: CircuitBreaker;
}

interface StreamTiming {
  ttftMs: number;
  firstDelta: boolean;
}

const DEFAULT_MODEL = 'default';

// ─── §llm-resilience P0：传输层超时 ──────────────────────────
// 事故现场：undici 默认 connectTimeout 只有 10s，且我们没传 dispatcher →
//   厂商/网关抖动一次就 ConnectTimeoutError 直接冒泡，整个 run failed。
// 现在显式配一个共享 Agent：
//   - connect.timeout    建连超时（默认 15s，可用 SHANHAI_LLM_CONNECT_TIMEOUT_MS 覆盖）
//   - headersTimeout     等响应头超时（默认 60s，SHANHAI_LLM_HEADERS_TIMEOUT_MS）
//   - bodyTimeout: 0     SSE 绝对不能有整体 body 超时 —— 长回答会被拦腰切断；
//                        「连接还在但不再下发数据」由 kernel 的 stream-watchdog 兜底。
//   - keepAliveTimeout   连接复用，减少每次 run 重新握手（抖动期建连是最贵的一步）。
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_HEADERS_TIMEOUT_MS = 60_000;

let sharedAgent: Agent | null = null;

function getSharedAgent(): Agent {
  if (sharedAgent === null) {
    sharedAgent = new Agent({
      connect: {
        timeout: readEnvInt('SHANHAI_LLM_CONNECT_TIMEOUT_MS', DEFAULT_CONNECT_TIMEOUT_MS),
      },
      headersTimeout: readEnvInt('SHANHAI_LLM_HEADERS_TIMEOUT_MS', DEFAULT_HEADERS_TIMEOUT_MS),
      bodyTimeout: 0,
      keepAliveTimeout: 60_000,
      keepAliveMaxTimeout: 120_000,
    });
  }
  return sharedAgent;
}

function readEnvInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
}

/** 模块级共享熔断器（按 providerId::modelId 分桶）。 */
const sharedCircuitBreaker = new CircuitBreaker();

/** 这些状态码说明「上游自己出问题」，计入熔断；4xx 认证/参数错不算（重试也无用）。 */
function shouldTripCircuit(status: number): boolean {
  return status >= 500 || status === 429 || status === 408;
}

/**
 * 把网络/超时类异常转成带 code 的上游错误（P2 语义分层的上游）。
 *   非上游类异常（如我们自己代码的 TypeError）原样返回 —— 不能把自身 bug 洗白成
 *   「模型服务不可用」，否则线上永远定位不到真问题。
 */
function toUpstreamError(
  e: unknown,
  ctx: { providerId: string; modelId: string; attempts: number },
): Error {
  if (e instanceof ShanhaiError) return e;
  const code = extractErrorCode(e);
  const message = e instanceof Error ? (e.message ?? e.name) : String(e);
  const details = {
    providerId: ctx.providerId,
    modelId: ctx.modelId,
    attempts: ctx.attempts,
    ...(code !== undefined ? { code } : {}),
  };
  if (
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    code === 'ETIMEDOUT'
  ) {
    return new ProviderTimeoutError({ message, details, cause: e });
  }
  if (
    code !== undefined &&
    /^(UND_ERR|ECONN|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE)/.test(code)
  ) {
    return new ProviderUnavailableError({ message, details, cause: e });
  }
  return e instanceof Error ? e : new Error(message);
}

class SseLineBuffer {
  private buffer = '';

  push(text: string): string[] {
    this.buffer += text;
    const lines: string[] = [];
    let sep = this.buffer.indexOf('\n');
    while (sep !== -1) {
      const line = this.buffer.slice(0, sep).replace(/\r$/, '');
      this.buffer = this.buffer.slice(sep + 1);
      if (isParsableLine(line)) lines.push(line);
      sep = this.buffer.indexOf('\n');
    }
    return lines;
  }
}

function isParsableLine(line: string): boolean {
  return line.startsWith('data:') || line.startsWith('event:') || line.length > 0;
}

function buildChatRequestBody(
  req: LlmRequest,
  modelId: string,
  effort?: ModelEffort,
): OpenAiChatRequestBody {
  const body = buildOpenAiChatBody(req, modelId, req.tools, effort);
  if (body.model.length === 0) body.model = DEFAULT_MODEL;
  return body;
}

function trackFirstDelta(timing: StreamTiming, chunk: LlmStreamChunk, startMs: number): void {
  if (!timing.firstDelta || chunk.type !== 'text_delta') return;
  timing.ttftMs = Date.now() - startMs;
  timing.firstDelta = false;
}

function withUsageTiming(chunk: LlmStreamChunk, ttftMs: number, startMs: number): LlmStreamChunk {
  if (chunk.type !== 'usage') return chunk;
  return {
    type: 'usage',
    usage: { ...chunk.usage, latencyMs: Date.now() - startMs, ttftMs },
  };
}

function shouldEmitToolCallsFinish(toolCallCount: number, finishReason: string | null): boolean {
  return toolCallCount > 0 && (finishReason == null || finishReason === 'stop');
}

function buildChatRequestInit(
  config: ProviderConfig,
  body: OpenAiChatRequestBody,
  signal: AbortSignal | undefined,
): RequestInit {
  return {
    method: 'POST',
    headers: chatStreamHeaders(config),
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  };
}

function errorFinish(status: number, providerMessage?: string): LlmStreamChunk {
  // [PROGRESS §82] / ADR-0064 / §34.4.1 L3.3：OpenAI provider 错误 chunk 必须携带
  //   httpStatus + providerMessage，让 orchestrator 端能在 finish chunk 内识别
  //   是 overflow 类（400 + context_length_exceeded）还是其他 4xx/5xx。OpenAI 端
  //   标准错误体形如 `{"error":{"type":"...","message":"... This model's maximum
  //   context length is X tokens."}}`，我们抽取 message 字段塞进 chunk
  //   （orchestrator 端按 §6.6 正则 `/（context|token).*(length|exceed|limit)/i` 匹配）。
  return {
    type: 'finish',
    finishReason: classifyHttpError(status) satisfies FinishReason,
    ...(status !== undefined ? { httpStatus: status } : {}),
    ...(providerMessage !== undefined ? { providerMessage } : {}),
  };
}

export class OpenAiCompatibleProvider implements ModelProvider {
  readonly id: ProviderConfig['id'];
  readonly kind = 'openai_compatible' as const;
  private readonly config: ProviderConfig;
  private readonly modelId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly circuitBreaker: CircuitBreaker;

  constructor(opts: OpenAiCompatibleProviderOptions) {
    this.id = opts.config.id;
    this.config = opts.config;
    this.modelId = opts.modelId ?? '';
    this.fetchImpl = opts.fetchImpl ?? ((u, init) => undiciFetch(String(u), init));
    this.circuitBreaker = opts.circuitBreaker ?? sharedCircuitBreaker;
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
    const body = buildChatRequestBody(req, this.modelId, this.config.effort);
    const startMs = Date.now();
    // §Usage-fallback 配套：在请求发出前预估算 promptTokens（CJK-aware），
    //   端点不发 usage chunk 时 fallback 用这个值，避免 0。
    const promptTokensEstimate = estimatePromptTokensFromRequest(req);
    const circuitKey: CircuitKey = { providerId: String(this.id), modelId: this.modelId };

    // §llm-resilience P1①：熔断器在「建连之前」先判一次。
    //   上游已经连续失败时直接给明确的可重试错误，而不是让用户白等一轮超时。
    const gate = this.circuitBreaker.beforeCall(circuitKey);
    if (!gate.allow) {
      throw new ProviderUnavailableError({
        message: `circuit open for ${circuitKey.providerId}::${circuitKey.modelId}`,
        userMessage: '模型服务连续失败，已暂时熔断，请稍后重试或切换模型',
        retryable: true,
        details: {
          providerId: circuitKey.providerId,
          modelId: circuitKey.modelId,
          circuitState: gate.state.state,
        },
      });
    }

    // §llm-resilience P1②：建连阶段带退避重试。
    //   关键不变量：走到这里为止函数体没有 yield 过任何 chunk，所以重试不会
    //   在 UI 上造成内容重复；SSE 一旦开始下发（下面 streamParsedChunks）就绝不重试。
    let res: Response;
    let attempts = 0;
    try {
      const out = await requestWithRetry<Response>(
        () => this.fetchImpl(url, buildChatRequestInit(this.config, body, req.signal)),
        {
          label: `${circuitKey.providerId}::${circuitKey.modelId}`,
          ...(req.signal ? { signal: req.signal } : {}),
          ...(req.onRetry
            ? {
                onRetry: (notice): void =>
                  req.onRetry?.({
                    ...notice,
                    providerId: circuitKey.providerId,
                    modelId: circuitKey.modelId,
                  }),
              }
            : {}),
        },
      );
      res = out.res;
      attempts = out.attempts;
    } catch (e) {
      // 用户主动中止（点停止 / 预算中止）不算上游故障 —— 不能计入熔断。
      if (isAbortError(e, req.signal)) throw e;
      this.circuitBreaker.recordFailure(circuitKey);
      throw toUpstreamError(e, {
        providerId: circuitKey.providerId,
        modelId: circuitKey.modelId,
        attempts,
      });
    }

    if (!res.ok || res.body == null) {
      // 上游自己坏了 → 计入熔断；4xx 认证/参数错不算（重试/熔断都救不了）。
      if (shouldTripCircuit(res.status)) this.circuitBreaker.recordFailure(circuitKey);
      else this.circuitBreaker.recordSuccess(circuitKey);
      // [PROGRESS §82] / ADR-0064：4xx/5xx 时尝试读 OpenAI 标准错误体（[PROGRESS §82]
      //   §X.3 抽取 `error.message` 字段）以便 orchestrator 端 OverflowHealer
      //   识别 token 溢出；body 为空 / 解析失败降级返 undefined（不阻塞）。
      let providerMessage: string | undefined;
      if (!res.ok) {
        try {
          const raw = await res.text();
          try {
            const parsed = JSON.parse(raw) as { error?: { message?: string } };
            if (parsed?.error?.message) providerMessage = parsed.error.message;
          } catch {
            providerMessage = raw.slice(0, 512);
          }
        } catch {
          /* noop —— 错误体读失败不阻塞 */
        }
      }
      yield errorFinish(res.status, providerMessage);
      return;
    }

    // §llm-resilience P1：拿到 200 + body → 连接层健康，重置熔断计数。
    //   注意只记「建连成功」：SSE 中途卡死 / 中途断流由 kernel 看门狗处理，
    //   那属于「已接通但流不正常」，不在这里重试（会产生重复内容）。
    this.circuitBreaker.recordSuccess(circuitKey);

    // §Usage-fallback 关键修复：state 必须跨 streamParsedChunks 和 finalizeStream 共享；
    //   之前 `createSseState()` 在 finalizeStream 里被重新 new —— state 全空 → finalizeAccumulator
    //   看不到任何累积的 text/reasoning/tool_calls → §Usage-fallback 永远 emit 0 tokens。
    //   修法：state 在 chatStream 里 new 一次，传给两个 helper。
    const state = createSseState();
    try {
      yield* this.streamParsedChunks(res.body, state, startMs);
    } catch (e) {
      // §stream-mid-error：**流已开始下发之后**的传输层故障（ECONNRESET / 对端
      //   重置 / TLS 中断）。重试边界不变 —— 已 yield 过 chunk 就绝不重发，
      //   否则 UI 会把两段回答拼在一起。
      //
      //   旧实现把裸 Error 直接冒泡：orchestrator 判 `e instanceof ShanhaiError`
      //   为 false → 上报 E_INTERNAL + retryable:false + 「Orchestrator 内部错误」，
      //   厂商抖动一次任务就死且不可重试，日志里也看不出真实原因。
      //   现在走 toUpstreamError → ECONNRESET 归类为 ProviderUnavailableError
      //   （E_PROVIDER_UNAVAILABLE / retryable:true），提示文案与重试策略都正确。
      if (isAbortError(e, req.signal)) throw e;
      // §circuit-mid-stream：中途断流同样是「该模型此刻不可用」的证据。
      //   旧实现只在建连失败时记熔断，拿到 200 后先 recordSuccess，之后断流
      //   永不计数 → 同一模型反复中途断也不会触发保护。
      this.circuitBreaker.recordFailure(circuitKey);
      throw toUpstreamError(e, {
        providerId: circuitKey.providerId,
        modelId: circuitKey.modelId,
        attempts,
      });
    }
    yield* this.finalizeStream(state, body.model, promptTokensEstimate, startMs);
  }

  private async *streamParsedChunks(
    body: ReadableStream<Uint8Array>,
    state: SseAccumulatorState,
    startMs: number,
  ): AsyncGenerator<LlmStreamChunk> {
    const timing: StreamTiming = { ttftMs: 0, firstDelta: true };
    const decoder = new TextDecoder();
    const lineBuffer = new SseLineBuffer();
    const reader = body.getReader();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const line of lineBuffer.push(decoder.decode(value, { stream: true }))) {
          for (const c of parseSseLine({ rawLine: line, state }).chunks) {
            trackFirstDelta(timing, c, startMs);
            yield c;
          }
        }
      }
    } finally {
      // §stream-cleanup：正常读完 / 上游断流 / 看门狗 abort / 消费方提前 break
      //   四种退出都必须放掉 body，否则 socket 停在「已读一半」不归还连接池 ——
      //   长会话反复断流会持续泄漏连接。
      //   不 await：abort 场景下 cancel 可能排在卡住的 read() 之后，await 会把
      //   新的等待点重新引入（与 kernel stream-watchdog 的退出纪律一致）。
      try {
        void reader.cancel().catch(() => undefined);
      } catch {
        /* swallow —— 清理失败不能盖住真正的上游错误 */
      }
    }
  }

  private *finalizeStream(
    state: SseAccumulatorState,
    model: string,
    promptTokensEstimate: number,
    startMs: number,
  ): Generator<LlmStreamChunk> {
    const timing: StreamTiming = { ttftMs: 0, firstDelta: true };
    const finalized = finalizeAccumulator(state, model, this.id, promptTokensEstimate);
    for (const c of finalized.chunks) {
      yield withUsageTiming(c, timing.ttftMs, startMs);
    }
    if (shouldEmitToolCallsFinish(finalized.toolCalls.length, state.finishReason)) {
      yield { type: 'finish', finishReason: 'tool_calls' };
    }
  }

  async healthCheck(): Promise<ProviderHealth> {
    try {
      const res = await this.fetchImpl(`${this.config.baseUrl.replace(/\/$/, '')}/v1/models`, {
        method: 'GET',
      });
      const ok = res.ok;
      return {
        ok,
        latencyMs: 0,
        consecutiveFailures: ok ? 0 : 1,
        circuitState: 'closed',
        ...(ok ? {} : { lastError: `${res.status} ${res.statusText}` }),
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
    if (!res.ok) {
      throw new Error(`embed failed: ${res.status}`);
    }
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
    // J-5 / PROGRESS §81 / §34.4.1 L4.2：OpenAI strict mode 接真。
    //   gpt-4o / gpt-4o-mini / gpt-4-turbo-2024-04-09+ / gpt-3.5-turbo-0125+ 都原生
    //   支持 strict JSON schema。本字段默认 true，老 provider（非 strict 支持模型）
    //   可由 caller 覆盖为 false。
    strictJsonSchema: true,
  };
}

function jsonHeaders(c: ProviderConfig): Record<string, string> {
  const h: Record<string, string> = { 'content-type': 'application/json' };
  if (c.apiKey) h['authorization'] = `Bearer ${c.apiKey}`;
  if (c.headers) Object.assign(h, c.headers);
  return h;
}

/**
 * §sse-accept：chat 流式请求头。
 *
 *   请求体恒为 `stream: true`（见 sse.ts buildOpenAiChatBody），但旧实现只发
 *   content-type + authorization，**没有声明 `accept: text/event-stream`**。
 *   中间层（ALB / CDN / 反向代理）据此可能按「普通 HTTP 响应」处理 —— 缓冲与
 *   超时策略都和事件流不同，属于我方可以主动消除的一个干扰变量。
 *   本仓库 anthropic/provider.ts:314 早已发送该头，此处与之一致。
 *
 *   刻意**不复用** jsonHeaders：后者还被 embed()（非流式 embeddings）共用，
 *   在那里塞 SSE accept 语义错误。listModels / healthCheck 走裸 GET，不涉及。
 *
 *   config.headers 若显式设了 accept，以用户配置为准（spread 在后）。
 */
function chatStreamHeaders(c: ProviderConfig): Record<string, string> {
  return { accept: 'text/event-stream', ...jsonHeaders(c) };
}

function classifyHttpError(status: number): FinishReason {
  if (status === 401 || status === 403) return 'error';
  if (status === 429) return 'error';
  if (status >= 500) return 'error';
  if (status === 400) return 'error';
  return 'error';
}

async function undiciFetch(url: string, init: RequestInit | undefined): Promise<Response> {
  const method = (init?.method as string | undefined) ?? 'GET';
  const res = await request(url, {
    method: method as 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'HEAD' | 'OPTIONS',
    headers: normalizeHeaders(init?.headers),
    ...(init?.body != null ? { body: init.body as string } : {}),
    // §abort-fix：必须把 signal 透传给 undici.request —— 旧实现只取 method/headers/body，
    //   把 init.signal 丢掉，导致「用户点停止 / run 看门狗超时」都无法真正断开上游 SSE 连接，
    //   run 会永远停在 llm_stream，会话输入队列随之永久排队。
    ...(init?.signal ? { signal: init.signal as AbortSignal } : {}),
    // §llm-resilience P0：必须传 dispatcher —— 否则用 undici 默认值（connectTimeout
    //   10s、无 keepAlive 复用），厂商抖一下就 ConnectTimeoutError 直接弄挂 run。
    dispatcher: getSharedAgent(),
  });
  return new Response(res.body, {
    status: res.statusCode,
    headers: res.headers as unknown as Record<string, string>,
  });
}

function normalizeHeaders(h: RequestInit['headers']): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!h) return headers;
  if (h instanceof Headers) {
    for (const [k, v] of h.entries()) headers[k] = v;
    return headers;
  }
  if (Array.isArray(h)) {
    for (const pair of h) mergeHeaderPair(headers, pair);
    return headers;
  }
  Object.assign(headers, h as Record<string, string>);
  return headers;
}

function mergeHeaderPair(headers: Record<string, string>, pair: unknown): void {
  if (!Array.isArray(pair) || pair.length !== 2) return;
  const k: unknown = pair[0];
  if (typeof k === 'string') headers[k] = String(pair[1]);
}
