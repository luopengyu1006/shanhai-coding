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

  let payload = rawLine;
  if (payload.startsWith('data:')) payload = payload.slice(5).trimStart();
  if (payload === '[DONE]') {
    if (state.finishReason == null) state.finishReason = 'stop';
    return { chunks: out };
  }
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(payload) as Record<string, unknown>;
  } catch {
    return { chunks: out };
  }

  const choices = (json['choices'] as Array<Record<string, unknown>> | undefined) ?? [];
  for (const choice of choices) {
    const delta = (choice['delta'] as Record<string, unknown> | undefined) ?? {};
    const message = (choice['message'] as Record<string, unknown> | undefined) ?? {};

    const content =
      (delta['content'] as string | undefined) ?? (message['content'] as string | undefined);
    if (typeof content === 'string' && content.length > 0) {
      state.textBuf += content;
      out.push({ type: 'text_delta', text: content });
    }

    const reasoning =
      (delta['reasoning_content'] as string | undefined) ??
      (delta['reasoning'] as string | undefined) ??
      (message['reasoning_content'] as string | undefined);
    if (typeof reasoning === 'string' && reasoning.length > 0) {
      state.reasoningBuf += reasoning;
      out.push({ type: 'reasoning_delta', text: reasoning });
    }

    const deltaToolCalls =
      (delta['tool_calls'] as Array<Record<string, unknown>> | undefined) ?? [];
    for (const tcall of deltaToolCalls) {
      const rawIndex = typeof tcall['index'] === 'number' ? (tcall['index'] as number) : 0;
      let acc = state.tools.get(rawIndex);
      if (!acc) {
        acc = { id: null, name: null, argsBuffer: '' };
        state.tools.set(rawIndex, acc);
      }
      if (typeof tcall['id'] === 'string' && tcall['id']) {
        acc.id = tcall['id'] as string;
      }
      if (typeof tcall['function'] === 'object' && tcall['function'] != null) {
        const fn = tcall['function'] as Record<string, unknown>;
        if (typeof fn['name'] === 'string' && fn['name']) acc.name = fn['name'] as string;
        if (typeof fn['arguments'] === 'string') acc.argsBuffer += fn['arguments'] as string;
      }
      out.push({
        type: 'tool_call_delta',
        index: rawIndex,
        ...(acc.id != null ? { id: asToolCallId(acc.id) } : {}),
        ...(acc.name != null ? { name: acc.name } : {}),
        ...(acc.argsBuffer ? { argsJsonFragment: acc.argsBuffer } : {}),
      });
    }

    if (typeof choice['finish_reason'] === 'string' && choice['finish_reason']) {
      state.finishReason = choice['finish_reason'] as string;
    }
  }

  const usage = json['usage'];
  if (usage && typeof usage === 'object') {
    state.usageBuf = usage;
  }

  return { chunks: out };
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
    function: { name: string; description?: string; parameters?: unknown };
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
  };
  const body: OpenAiChatRequestBody = {
    model: modelId,
    messages: r.messages,
    stream: true,
  };
  if (r.tools && r.tools.length > 0) {
    body.tools = r.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
  }
  if (r.toolChoice !== undefined) body.tool_choice = r.toolChoice;
  if (r.temperature !== undefined) body.temperature = r.temperature;
  if (r.maxOutputTokens !== undefined) body.max_tokens = r.maxOutputTokens;
  if (r.stop !== undefined) body.stop = r.stop;
  return body;
}
