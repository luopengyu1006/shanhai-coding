import {
  appendToolArgsFragment,
  asToolCallId,
  IMAGE_TOKEN_ESTIMATE,
  type LlmMessagePart,
  type LlmRequest,
  type LlmStreamChunk,
  type LlmToolSchema,
  type ModelEffort,
  ModelToolArgsInvalidError,
  ok,
  type ProviderId,
  type Result,
  type ToolCallId,
} from '@shanhai/contracts';
import { convertToolSchemaForOpenAiStrict, ToolSchemaIncompatibleError } from './strict-schema.ts';
import {
  describeCachedTokens,
  extractUsage,
  validateDeepSeekCacheInvariant,
} from './usage-extractor.ts';

export interface SseToolCallAccumulator {
  id: string | null;
  name: string | null;
  argsBuffer: string;
}

export interface SseAccumulatorState {
  tools: Map<number, SseToolCallAccumulator>;
  finishReason: string | null;
  textBuf: string;
  reasoningBuf: string;
  usageBuf: unknown;
}

export function createSseState(): SseAccumulatorState {
  return {
    tools: new Map<number, SseToolCallAccumulator>(),
    finishReason: null,
    textBuf: '',
    reasoningBuf: '',
    usageBuf: undefined,
  };
}

export interface ParseSseChunkInput {
  rawLine: string;
  state: SseAccumulatorState;
}

export interface ParseSseChunkOutput {
  chunks: LlmStreamChunk[];
}

export function parseSseLine({ rawLine, state }: ParseSseChunkInput): ParseSseChunkOutput {
  const out: LlmStreamChunk[] = [];
  if (rawLine.length === 0) return { chunks: out };

  const payload = stripDataPrefix(rawLine);
  if (payload === '[DONE]') {
    if (state.finishReason == null) state.finishReason = 'stop';
    return { chunks: out };
  }
  const json = tryParseJson(payload);
  if (json === null) return { chunks: out };

  for (const choice of choicesOf(json)) {
    out.push(...parseChoice(choice, state));
  }
  captureUsage(json, state);

  return { chunks: out };
}

function stripDataPrefix(rawLine: string): string {
  if (!rawLine.startsWith('data:')) return rawLine;
  return rawLine.slice(5).trimStart();
}

function tryParseJson(payload: string): Record<string, unknown> | null {
  try {
    return JSON.parse(payload) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function choicesOf(json: Record<string, unknown>): Array<Record<string, unknown>> {
  return (json['choices'] as Array<Record<string, unknown>> | undefined) ?? [];
}

function captureUsage(json: Record<string, unknown>, state: SseAccumulatorState): void {
  const usage = json['usage'];
  if (usage && typeof usage === 'object') state.usageBuf = usage;
}

function parseChoice(
  choice: Record<string, unknown>,
  state: SseAccumulatorState,
): LlmStreamChunk[] {
  const out: LlmStreamChunk[] = [];
  const delta = (choice['delta'] as Record<string, unknown> | undefined) ?? {};
  const message = (choice['message'] as Record<string, unknown> | undefined) ?? {};

  const content =
    (delta['content'] as string | undefined) ?? (message['content'] as string | undefined);
  if (typeof content === 'string' && content.length > 0) {
    state.textBuf += content;
    out.push({ type: 'text_delta', text: content });
  }

  const reasoning = pickReasoning(delta, message);
  if (typeof reasoning === 'string' && reasoning.length > 0) {
    state.reasoningBuf += reasoning;
    out.push({ type: 'reasoning_delta', text: reasoning });
  }

  out.push(...parseToolCalls(delta, state));

  const finishReason = choice['finish_reason'];
  if (typeof finishReason === 'string' && finishReason) state.finishReason = finishReason;

  return out;
}

function pickReasoning(
  delta: Record<string, unknown>,
  message: Record<string, unknown>,
): string | undefined {
  return (
    (delta['reasoning_content'] as string | undefined) ??
    (delta['reasoning'] as string | undefined) ??
    (message['reasoning_content'] as string | undefined)
  );
}

function parseToolCalls(
  delta: Record<string, unknown>,
  state: SseAccumulatorState,
): LlmStreamChunk[] {
  const deltaToolCalls = (delta['tool_calls'] as Array<Record<string, unknown>> | undefined) ?? [];
  return deltaToolCalls.map((tcall) => applyToolCallDelta(tcall, state));
}

function applyToolCallDelta(
  tcall: Record<string, unknown>,
  state: SseAccumulatorState,
): LlmStreamChunk {
  const rawIndex = typeof tcall['index'] === 'number' ? (tcall['index'] as number) : 0;
  const acc = ensureAccumulator(state, rawIndex);
  const emitted = mergeToolCallFields(acc, tcall);
  return {
    type: 'tool_call_delta',
    index: rawIndex,
    ...(acc.id != null ? { id: asToolCallId(acc.id) } : {}),
    ...(acc.name != null ? { name: acc.name } : {}),
    // 契约：argsJsonFragment 是「本片新增」，不是累积快照。消费方（kernel）按增量
    //   拼接；如果这里发累积值，会被二次拼接成嵌套 JSON。
    ...(emitted ? { argsJsonFragment: emitted } : {}),
  };
}

function ensureAccumulator(state: SseAccumulatorState, index: number): SseToolCallAccumulator {
  const existing = state.tools.get(index);
  if (existing) return existing;
  const acc: SseToolCallAccumulator = { id: null, name: null, argsBuffer: '' };
  state.tools.set(index, acc);
  return acc;
}

function mergeToolCallFields(acc: SseToolCallAccumulator, tcall: Record<string, unknown>): string {
  const id = tcall['id'];
  if (typeof id === 'string' && id) acc.id = id;
  const fn = tcall['function'];
  if (typeof fn !== 'object' || fn == null) return '';
  return mergeFunctionFields(acc, fn as Record<string, unknown>);
}

function mergeFunctionFields(acc: SseToolCallAccumulator, fn: Record<string, unknown>): string {
  const name = fn['name'];
  const args = fn['arguments'];
  if (typeof name === 'string' && name) acc.name = name;
  if (typeof args !== 'string' || args.length === 0) return '';
  const step = appendToolArgsFragment(acc.argsBuffer, args);
  acc.argsBuffer = step.next;
  return step.emitted;
}

export function finalizeAccumulator(
  state: SseAccumulatorState,
  modelId: string,
  providerId: ProviderId,
  // §Usage-fallback 配套：请求侧 prompt token 估算（CJK 感知）。
  //   fallback 路径下 emit 0 → 改用这个估算值（精度比 response 端略差但**非 0**）。
  //   真 LLM 走通 stream_options 的路径不走这个参数（usageBuf 已含真实 promptTokens）。
  promptTokensEstimate: number,
): {
  chunks: LlmStreamChunk[];
  toolCalls: Array<{ id: ToolCallId; name: string; args: unknown }>;
  argsErrors: Array<{ index: number; error: Error }>;
} {
  const chunks: LlmStreamChunk[] = [];
  const toolCalls: Array<{ id: ToolCallId; name: string; args: unknown }> = [];
  const argsErrors: Array<{ index: number; error: Error }> = [];

  const indices = [...state.tools.keys()].sort((a, b) => a - b);
  for (const idx of indices) {
    const acc = state.tools.get(idx);
    if (!acc) continue;
    if (!acc.name) {
      argsErrors.push({
        index: idx,
        error: new ModelToolArgsInvalidError({ message: `tool_call[${idx}] missing name` }),
      });
      continue;
    }
    const parsed = safeParseArgs(acc.argsBuffer);
    if (parsed.ok) {
      toolCalls.push({
        id: asToolCallId(acc.id ?? `tool_call_${idx}_${Date.now()}`),
        name: acc.name,
        args: parsed.value,
      });
    } else {
      argsErrors.push({ index: idx, error: parsed.error });
    }
  }

  if (state.usageBuf) {
    // §Usage-multi-source：用 extractUsage 替代硬编码字段读取。
    //   lookup 链自动兼容 DeepSeek / OpenAI / MiniMax / Anthropic / 自建网关的
    //   不同字段布局（详见 usage-extractor.ts）。
    const u = extractUsage(state.usageBuf as Record<string, unknown>);
    // §DeepSeek-validate：DeepSeek 风格 payload 自带 hit + miss == total 不变量。
    //   上游网关层（如自建代理）改了字段或漏字段时，这个不变量会被破坏 —— 报警
    //   让 dev 模式早发现上游契约偏差。仅当 inconsistent 时打 warn。
    const validation = validateDeepSeekCacheInvariant(state.usageBuf as Record<string, unknown>);
    if (validation && !validation.consistent) {
      // eslint-disable-next-line no-console
      console.warn(
        `[shanhai:usage-validate] DeepSeek invariant violated: hit=${validation.hit} + miss=${validation.miss} != total=${validation.total}`,
      );
    }
    // §Cache-diag：SHANHAI_DEBUG_USAGE=1 时打印「原始 usage + 命中的 cached 字段」。
    //   用途：区分「真没命中」（path 存在但 value=0）与「端没返缓存字段」（path=null）。
    //   后者说明"命中率低"是没测到，必须先修字段映射而不是改缓存策略。
    if (process.env['SHANHAI_DEBUG_USAGE'] === '1') {
      const src = describeCachedTokens(state.usageBuf as Record<string, unknown>);
      // eslint-disable-next-line no-console
      console.warn(
        `[shanhai:usage-raw] cached=${src.value} via=${src.path ?? 'NONE'} raw=${JSON.stringify(state.usageBuf)}`,
      );
    }
    chunks.push({
      type: 'usage',
      usage: {
        promptTokens: u.promptTokens,
        completionTokens: u.completionTokens,
        cachedPromptTokens: u.cachedPromptTokens,
        costUsd: u.costUsd,
        modelId,
        providerId,
        latencyMs: 0,
        ttftMs: 0,
        // §Reasoning-fix：透传到 LlmUsage（仅推理模型非 0）。cond ? set : omit 让下游
        //   区分"模型返 0"（真无思维链）和"模型没返"（普通模型）。下游可选项访问。
        ...(u.reasoningTokens > 0 ? { reasoningTokens: u.reasoningTokens } : {}),
      },
    });
  } else {
    // §Usage-fallback：很多 OpenAI 兼容端（自建网关 / 转发代理 / 模型聚合层）不识别
    //   `stream_options: {include_usage: true}` 这个 OpenAI 扩展 —— 流全程不 push usage chunk。
    //   此时 usageBuf 为 undefined；不能传 0 给 orchestrator（→ 右栏 / SQLite usage 表全 0）。
    //   兜底：用累积的 text 估 completionTokens（state.textBuf），用请求侧估算 promptTokens
    //   （chatStream 入口预计算，避免 0）。CJK-aware：中文 1 token/char + 英文 4 chars/token。
    const estimatedCompletion = estimateTokensFromText(state.textBuf);
    if (estimatedCompletion > 0 || promptTokensEstimate > 0) {
      chunks.push({
        type: 'usage',
        usage: {
          promptTokens: promptTokensEstimate,
          completionTokens: estimatedCompletion,
          cachedPromptTokens: 0,
          costUsd: 0,
          modelId,
          providerId,
          latencyMs: 0,
          ttftMs: 0,
        },
      });
    }
  }
  if (state.finishReason) {
    chunks.push({ type: 'finish', finishReason: normalizeFinish(state.finishReason) });
  }

  return { chunks, toolCalls, argsErrors };
}

/**
 * §Usage-fallback：文本长度 → token 数（CJK 感知）。
 *
 *   GPT 系 BPE tokenizer 实测：
 *     - 英文 / 代码 / 数字 / 标点：≈ 1 token / 4 chars
 *     - 中文 / 日文 / 韩文（CJK U+4E00-9FFF / U+3040-30FF / U+AC00-D7AF）：≈ 1 token / 1 char
 *     - emoji / 罕见字符：≈ 1-2 token / char（混入 CJK rate 已包含）
 *
 *   旧实现 `text.length / 4` 对中文场景低估 4 倍。CJK-aware 分桶估计算上略慢一点，
 *   但对中文为主的 MINIMAX-M3 等模型数量级准确（dev / cache 命中率分析都依赖此）。
 *
 *   真 tiktoken / @anthropic-ai/tokenizer 留给后续 §Usage-fallback-v2。
 *
 *   exported for testing。
 */
export function estimateTokensFromText(text: string): number {
  if (text.length === 0) return 0;
  let cjkCount = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // CJK Unified Ideographs + Hiragana + Katakana + Hangul
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjkCount++;
    }
  }
  const nonCjk = text.length - cjkCount;
  return cjkCount + Math.ceil(nonCjk / 4);
}

/**
 * §Usage-fallback 配套：请求侧 prompt token 估算（CJK 感知）。
 *   端点不发 usage chunk 时，SSE 解析里只有 response 文本（state.textBuf），
 *   prompt 端只能从 req.messages 反推。用 CJK-aware estimateTokensFromText。
 */
export function estimatePromptTokensFromRequest(req: LlmRequest): number {
  let total = 0;
  for (const m of req.messages) {
    if (typeof m !== 'object' || m === null) continue;
    // §M4-18-a：多模态消息按 part 估算（图片不能把 base64 当文本折算）。
    const parts = (m as { parts?: LlmMessagePart[] }).parts;
    if (Array.isArray(parts) && parts.length > 0) {
      for (const part of parts) {
        if (part.type === 'image') total += IMAGE_TOKEN_ESTIMATE;
        else if (part.type === 'text') total += estimateTokensFromText(part.text);
      }
      continue;
    }
    if ('content' in m) {
      const c = (m as { content: unknown }).content;
      if (typeof c === 'string') total += estimateTokensFromText(c);
      // tool_calls 暂时不估（数据形态多）；后续按需扩展
    }
  }
  return total;
}

function normalizeFinish(
  s: string,
): 'stop' | 'tool_calls' | 'length' | 'content_filter' | 'abort' | 'error' {
  switch (s) {
    case 'stop':
    case 'tool_calls':
    case 'length':
    case 'content_filter':
    case 'abort':
    case 'error':
      return s;
    default:
      return 'stop';
  }
}

function safeParseArgs(buf: string): Result<unknown> {
  if (buf.trim().length === 0) return ok({});
  try {
    return ok(JSON.parse(buf));
  } catch (e) {
    return {
      ok: false,
      error: new ModelToolArgsInvalidError({
        message: `args JSON parse failed: ${(e as Error).message}`,
        cause: e,
      }),
    };
  }
}

export interface OpenAiChatRequestBody {
  model: string;
  messages: unknown[];
  stream: true;
  /**
   * §Usage-fix：让 OpenAI 在流尾端额外推送一条 chunk 仅含 usage（prompt/completion/cached tokens）。
   *   不设这条 OpenAI 不发 usage → orchestrator.acc* 永远 0 → run.completed.usage 全 0
   *   → 右栏 legacy Dashboard 累加 0+0+0 = 0、SQLite usage 表空、DashboardV2 返空。
   *   OpenAI 官方接口要求（stream_options.include_usage）。多数 OpenAI 兼容端也认。
   */
  stream_options?: { include_usage: true };
  tools?: Array<{
    type: 'function';
    function: { name: string; description?: string; parameters?: unknown; strict?: boolean };
  }>;
  tool_choice?: unknown;
  temperature?: number;
  max_tokens?: number;
  stop?: string[];
  /**
   * §Effort：思考深度档位（请求体顶层 `reasoning_effort`）。
   *   档位越高思考越充分；**省略时服务端按 max 档位处理**。
   *
   *   不注入 = 请求体与既有链路逐字节一致（默认行为不变）。
   *   刻意不带 `thinking: { type: 'disabled' }` —— 深度思考不支持关闭，
   *   服务端对 disabled / effort:'none' 一律返 400。
   *
   *   字段名依据（2026-11 实测 api.minimax.cn / MiniMax-M3.1-Flash）：
   *     - `reasoning_effort` → 服务端**校验**（非法档位返 400，allowed:
   *       low/medium/high/xhigh/max），且**真实生效**（reasoning token 数随
   *       档位变化）；同时是 OpenAI Chat Completions 的标准字段名。
   *     - `output_config` → 服务端**静默忽略**（塞非法档位照样返 200），
   *       思考深度不生效 —— 故不再使用。
   */
  reasoning_effort?: ModelEffort;
}

export function buildOpenAiChatBody(
  req: unknown,
  modelId: string,
  _tools?: LlmToolSchema[],
  /**
   * §Effort：思考深度档位（来自 ProviderConfig.effort）。
   *   undefined → **不注入** reasoning_effort，请求体与既有链路逐字节一致。
   */
  effort?: ModelEffort,
): OpenAiChatRequestBody {
  const r = req as {
    messages: unknown[];
    tools?: LlmToolSchema[];
    toolChoice?: unknown;
    temperature?: number;
    maxOutputTokens?: number;
    stop?: string[];
    cacheControl?: {
      breakpoints?: number[];
      systemPrefixStable?: boolean;
      /** docs/PLAN-multi-session-parallel P9：cache key 扩展点。
       *   kernel 端基于 workspaceRoot + sessionId 算稳定 hash 后传入；
       *   provider 透传到 prompt_cache_key。跨 process / 跨重启时，
       *   同 hash + 同 prefix → server 侧缓存命中。
       *   缺省 → 退化为旧 `shanhai:${modelId}`（向后兼容）。 */
      cacheKey?: string;
    };
  };
  // J-4 / ADR-0033 §2 L2.7：把 cacheControl.breakpoints 映射到 OpenAI 消息
  //   上的 cache_control 字段（Anthropic 风格；OpenAI 用 prompt_cache_key 但
  //   cache_control 是事实标准且大多数 OpenAI 兼容端都接受）。每个 breakpoint
  //   索引的消息会被标注 `cache_control: { type: 'ephemeral' }`，让 LLM
  //   provider 在该位置设置 cache breakpoint。
  //
  //   同步把 LlmMessage 形状的 toolCalls / toolCallId 翻译为 OpenAI 协议
  //   tool_calls / tool_call_id（J-2 契约字段 vs OpenAI 协议字段）。role:'tool'
  //   消息 OpenAI 要求 tool_call_id + 必填 name，本函数都补齐。
  // ADR-0091：normalizeLlmMessageToOpenAI 对 tool+parts(含图) 会返回两条消息
  //   （[tool(纯文本), user(image_url)]），这里必须 flatMap 展开。展开点必在稳定
  //   system 前缀之后的 history 区（system 消息不带图片 parts），cache breakpoint
  //   索引不受影响。
  const normalizedMessages = r.messages.flatMap((m) => {
    const out = normalizeLlmMessageToOpenAI(m);
    return Array.isArray(out) ? out : [out];
  });
  const messages = applyCacheBreakpoints(normalizedMessages, r.cacheControl?.breakpoints);
  const body: OpenAiChatRequestBody = {
    model: modelId,
    messages,
    stream: true,
    // §Usage-fix：OpenAI 流式默认不发 usage；显式开启才会在流尾 push 一条
    //   `data: {...,"usage":{...},"choices":[]}` 的 chunk。多数 OpenAI 兼容端都支持
    //   （vLLM / Ollama / DeepSeek / 自建网关）；遇到不认的直接被服务端忽略。
    stream_options: { include_usage: true },
  };
  if (r.tools && r.tools.length > 0) {
    // J-5 / PROGRESS §81 / §34.4.1 L4.2：OpenAI strict mode 接真 — 可转换的 tools
    //   全量走 strict: true（gpt-4o+ / gpt-4-turbo-2024-04-09+ / gpt-3.5-turbo-0125+
    //   均原生支持）。SPEC §5.5 / OpenAI 官方文档：strict 模式要求 schema
    //   满足 additionalProperties:false + 全 required 字段显式列 + 嵌套
    //   对象/数组递归满足；本项目 tools-builtin schema（fs-tools /
    //   retrieval-search-tool / MCP tools）经 [PROGRESS §81] [ADR-0063] 改造
    //   适配层（convertToolSchemaForOpenAiStrict）后已兼容 strict 模式。
    //
    //   ADR-0093（2026-11-17，真实会话教训）：单工具 schema 不可转换时**不再整体失败**。
    //   根因链：browser_plan / browser_run / browser_task 的 program 参数是
    //   z.unknown()（free-form Program IR，服务端宽容校验——这是有意设计），JSON
    //   Schema 里该节点无 type；strict 模式在协议上就无法表达「任意值」。此前该
    //   情况抛 ToolSchemaIncompatibleError → 整个 run 在 0 token 处 E_INTERNAL
    //   （MiniMax-M3.1-Flash + browser_plan 实测），一个松散工具（含第三方 MCP
    //   server 的外部 schema）打死全部工具，代价不成比例。
    //   现行为：仅该工具按非 strict 下发（strict 字段缺省 = OpenAI 标准函数调用，
    //   兼容端忽略该字段），参数原样透传（缺 parameters 时兜底 {type:'object'}），
    //   打 warn 日志；其余工具保持 strict: true。
    //   与 QQ-0006(b)「不静默降级」的边界：QQ-0006(b) 针对的是输出面
    //   （response_format / JSON schema）—— 那里仍 fail-loud；这里是输入面（tools）
    //   按工具级、带日志的显式降级（ADR-0018 纪律：可见，不静默）。
    const sanitized = r.tools.map((t) => {
      let fn: ReturnType<typeof convertToolSchemaForOpenAiStrict>;
      try {
        fn = convertToolSchemaForOpenAiStrict(t);
      } catch (e) {
        if (!(e instanceof ToolSchemaIncompatibleError)) throw e;
        // eslint-disable-next-line no-console
        console.warn(
          `[shanhai:strict-schema] tool ${t.name} 无法转 OpenAI strict 模式` +
            `（${e.reason}）——按非 strict 下发，参数原样透传（ADR-0093）`,
        );
        const passthroughParams =
          t.parameters !== null && typeof t.parameters === 'object' && !Array.isArray(t.parameters)
            ? t.parameters
            : { type: 'object' };
        return {
          type: 'function' as const,
          function: {
            name: t.name,
            description: t.description,
            parameters: passthroughParams as unknown,
          },
        };
      }
      // re-cast through OpenAiChatRequestBody type — body.tools accepts unknown params
      return {
        type: 'function' as const,
        function: {
          name: fn.function.name,
          description: fn.function.description,
          strict: true as const,
          parameters: fn.function.parameters as unknown,
        },
      };
    });
    body.tools = sanitized;
  }
  if (r.toolChoice !== undefined) body.tool_choice = r.toolChoice;
  if (r.temperature !== undefined) body.temperature = r.temperature;
  if (r.maxOutputTokens !== undefined) body.max_tokens = r.maxOutputTokens;
  if (r.stop !== undefined) body.stop = r.stop;
  // §Effort：仅当显式设了档位才注入 reasoning_effort —— 未设置时服务端按默认档
  //   （max）处理，行为与本项目既有链路完全一致。
  //   刻意不注入 `thinking: { type: 'disabled' }`：深度思考不支持关闭，
  //   服务端对 disabled / effort:'none' 一律返 400。
  if (effort !== undefined) body.reasoning_effort = effort;
  // J-4：cacheControl.cacheKey 优先（kernel 端基于 workspaceRoot + sessionId 算的稳定 hash）；
  //   缺省退化到 `shanhai:${modelId}`（向后兼容）。
  // docs/PLAN-multi-session-parallel P9：跨 process / 跨重启命中靠 cacheKey 包含
  //   workspaceRoot hash + sessionId 段；同 workspace 同 session → 同 key → server 命中。
  if (r.cacheControl?.systemPrefixStable === true) {
    const key = r.cacheControl.cacheKey ?? `shanhai:${modelId}`;
    (body as unknown as Record<string, unknown>)['prompt_cache_key'] = key;
  }
  return body;
}

function applyCacheBreakpoints(messages: unknown[], breakpoints: number[] | undefined): unknown[] {
  if (!breakpoints || breakpoints.length === 0) return messages;
  const set = new Set(breakpoints.filter((i) => i >= 0 && i < messages.length));
  return messages.map((m, i) => {
    if (!set.has(i)) return m;
    if (m === null || typeof m !== 'object') return m;
    const obj = m as Record<string, unknown>;
    return { ...obj, cache_control: { type: 'ephemeral' } };
  });
}

// J-4 / ADR-0033 §2 L2.7（重）：把 LlmMessage 形状的 messages 转 OpenAI 协议形状。
//   - role:'assistant' + toolCalls → tool_calls（OpenAI 字段名）
//   - role:'tool' + toolCallId → tool_call_id（OpenAI 字段名）+ content 透传
//   - role:'tool' 必须含 name（function 名），缺失时用空串占位（OpenAI 不报 400）
//   - 其余字段透传
function normalizeLlmMessageToOpenAI(m: unknown): unknown {
  if (m === null || typeof m !== 'object') return m;
  const obj = m as Record<string, unknown>;
  const role = obj['role'];
  // §M4-18-a：多模态 parts → OpenAI content 数组（text / image_url）。
  //   契约里的 `parts` 不是 OpenAI 字段，必须搬进 `content` 且从消息上移除。
  if (Array.isArray(obj['parts']) && obj['parts'].length > 0) {
    const { parts, ...rest } = obj;
    const mappedParts = parts as LlmMessagePart[];
    const mapped = mappedParts.map((part) =>
      part.type === 'text'
        ? { type: 'text', text: part.text }
        : {
            type: 'image_url',
            image_url: { url: `data:${part.mimeType};base64,${part.data}` },
          },
    );
    // ADR-0091：OpenAI 协议 tool 角色带 image_url 非标准（多数兼容端拒收）。
    //   图片改搭来后的 user 合成消息（短标记，不重复 tool 全文）；tool 本体保持纯文本。
    if (role === 'tool') {
      const images = mapped.filter((p) => p['type'] === 'image_url');
      const toolText =
        typeof obj['content'] === 'string' && obj['content'].length > 0
          ? obj['content']
          : mappedParts
              .filter((p) => p.type === 'text')
              .map((p) => p.text)
              .join('\n');
      if (images.length === 0) {
        // 纯文本 parts：折回 content 字符串，走标准 tool 映射（tool_call_id / name）
        const out: Record<string, unknown> = { role: 'tool', content: toolText };
        if (typeof obj['toolCallId'] === 'string') out['tool_call_id'] = obj['toolCallId'];
        if (typeof obj['name'] === 'string') out['name'] = obj['name'];
        return out;
      }
      const toolMsg: Record<string, unknown> = { role: 'tool', content: toolText };
      if (typeof obj['toolCallId'] === 'string') toolMsg['tool_call_id'] = obj['toolCallId'];
      if (typeof obj['name'] === 'string') toolMsg['name'] = obj['name'];
      return [
        toolMsg,
        {
          role: 'user',
          content: [{ type: 'text', text: '[screenshots from the tool result above]' }, ...images],
        },
      ];
    }
    return {
      ...rest,
      content: mapped,
    };
  }
  if (role === 'assistant' && Array.isArray(obj['toolCalls']) && obj['toolCalls'].length > 0) {
    const toolCalls = (obj['toolCalls'] as Array<Record<string, unknown>>).map((tc) => ({
      id: tc['id'],
      type: 'function',
      function: {
        name: tc['name'],
        arguments: typeof tc['args'] === 'string' ? tc['args'] : JSON.stringify(tc['args'] ?? {}),
      },
    }));
    const out: Record<string, unknown> = {
      role,
      content: obj['content'] ?? '',
      tool_calls: toolCalls,
    };
    return out;
  }
  if (role === 'tool') {
    const out: Record<string, unknown> = {
      role,
      content: obj['content'] ?? '',
    };
    if (typeof obj['toolCallId'] === 'string') out['tool_call_id'] = obj['toolCallId'];
    if (typeof obj['name'] === 'string') out['name'] = obj['name'];
    return out;
  }
  return obj;
}
