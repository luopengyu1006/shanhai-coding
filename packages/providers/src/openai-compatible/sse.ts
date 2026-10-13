import {
  asToolCallId,
  type LlmStreamChunk,
  type LlmToolSchema,
  ModelToolArgsInvalidError,
  ok,
  type ProviderId,
  type Result,
  type ToolCallId,
} from '@shanhai/contracts';
import { convertToolSchemaForOpenAiStrict } from './strict-schema.ts';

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
  mergeToolCallFields(acc, tcall);
  return {
    type: 'tool_call_delta',
    index: rawIndex,
    ...(acc.id != null ? { id: asToolCallId(acc.id) } : {}),
    ...(acc.name != null ? { name: acc.name } : {}),
    ...(acc.argsBuffer ? { argsJsonFragment: acc.argsBuffer } : {}),
  };
}

function ensureAccumulator(state: SseAccumulatorState, index: number): SseToolCallAccumulator {
  const existing = state.tools.get(index);
  if (existing) return existing;
  const acc: SseToolCallAccumulator = { id: null, name: null, argsBuffer: '' };
  state.tools.set(index, acc);
  return acc;
}

function mergeToolCallFields(acc: SseToolCallAccumulator, tcall: Record<string, unknown>): void {
  const id = tcall['id'];
  if (typeof id === 'string' && id) acc.id = id;
  const fn = tcall['function'];
  if (typeof fn !== 'object' || fn == null) return;
  mergeFunctionFields(acc, fn as Record<string, unknown>);
}

function mergeFunctionFields(acc: SseToolCallAccumulator, fn: Record<string, unknown>): void {
  const name = fn['name'];
  const args = fn['arguments'];
  if (typeof name === 'string' && name) acc.name = name;
  if (typeof args === 'string') acc.argsBuffer += args;
}

export function finalizeAccumulator(
  state: SseAccumulatorState,
  modelId: string,
  providerId: ProviderId,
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
    const u = state.usageBuf as Record<string, unknown>;
    const cachedTokens = (u['prompt_tokens_details'] as Record<string, unknown> | undefined)?.[
      'cached_tokens'
    ];
    chunks.push({
      type: 'usage',
      usage: {
        promptTokens: numberOr(u['prompt_tokens'], 0),
        completionTokens: numberOr(u['completion_tokens'], 0),
        cachedPromptTokens: numberOr(u['cached_prompt_tokens'] ?? cachedTokens, 0),
        costUsd: numberOr(u['cost_usd'], 0),
        modelId,
        providerId,
        latencyMs: 0,
        ttftMs: 0,
      },
    });
  }
  if (state.finishReason) {
    chunks.push({ type: 'finish', finishReason: normalizeFinish(state.finishReason) });
  }

  return { chunks, toolCalls, argsErrors };
}

function numberOr(v: unknown, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.length > 0 && !Number.isNaN(Number(v))) return Number(v);
  return fallback;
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
  tools?: Array<{
    type: 'function';
    function: { name: string; description?: string; parameters?: unknown; strict?: boolean };
  }>;
  tool_choice?: unknown;
  temperature?: number;
  max_tokens?: number;
  stop?: string[];
}

export function buildOpenAiChatBody(
  req: unknown,
  modelId: string,
  _tools?: LlmToolSchema[],
): OpenAiChatRequestBody {
  const r = req as {
    messages: unknown[];
    tools?: LlmToolSchema[];
    toolChoice?: unknown;
    temperature?: number;
    maxOutputTokens?: number;
    stop?: string[];
    cacheControl?: { breakpoints?: number[]; systemPrefixStable?: boolean };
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
  const normalizedMessages = r.messages.map(normalizeLlmMessageToOpenAI);
  const messages = applyCacheBreakpoints(normalizedMessages, r.cacheControl?.breakpoints);
  const body: OpenAiChatRequestBody = {
    model: modelId,
    messages,
    stream: true,
  };
  if (r.tools && r.tools.length > 0) {
    // J-5 / PROGRESS §81 / §34.4.1 L4.2：OpenAI strict mode 接真 — tools
    //   全量走 strict: true（gpt-4o+ / gpt-4-turbo-2024-04-09+ / gpt-3.5-turbo-0125+
    //   均原生支持）。SPEC §5.5 / OpenAI 官方文档：strict 模式要求 schema
    //   满足 additionalProperties:false + 全 required 字段显式列 + 嵌套
    //   对象/数组递归满足；本项目所有 tools-builtin schema（fs-tools /
    //   retrieval-search-tool / MCP tools）经 [PROGRESS §81] [ADR-0063] 改造
    //   适配层（convertToolSchemaForOpenAiStrict）后已兼容 strict 模式。
    //   strict: true 失败时不降级（QQ-0006(b) 教训）—— 抛 ToolSchemaIncompatibleError；
    //   caller (Layer @shanhai/providers) 经 §0.4 fail-loud 默认透传。
    const sanitized = r.tools.map((t) => {
      const fn = convertToolSchemaForOpenAiStrict(t);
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
  // J-4：prompt_cache_key 透传（OpenAI 原生语义）；cacheControl.systemPrefixStable
  //   用于派生稳定 cache key（同一前缀同一 key）。Anthropic 不需要。
  if (r.cacheControl?.systemPrefixStable === true) {
    (body as unknown as Record<string, unknown>)['prompt_cache_key'] = `shanhai:${modelId}`;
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
