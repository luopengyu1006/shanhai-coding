// L4.1 / ADR-0033 §2 L4.1：AnthropicProvider 真接。
//   端点 POST {baseUrl}/v1/messages，认证 x-api-key + anthropic-version: 2023-06-01。
//   关键差异（与 OpenAI）：
//   - system 是 message 之外的 top-level 字段，不放 messages[0]
//   - messages 只允许 user / assistant 交替
//   - assistant message 由 content blocks 组成（type:'text' | 'tool_use'）
//   - 工具结果作为 user message 的 tool_result blocks
//   - max_tokens 必填（Anthropic 不允许省略）
//   - 消息级 prompt caching 走 messages[].cache_control + system.cache_control
//
//   本实现走 SSE event 流：message_start / content_block_start / delta / stop / message_delta / message_stop。
//   把所有这些事件翻译为 LlmStreamChunk（与 OpenAI 适配器同形）。
//
//   Status: @experimental · Adopt pending (ADR-0035, PROGRESS.md §34) · CLI 未暴露
import type {
  FinishReason,
  LlmRequest,
  LlmStreamChunk,
  ModelCapabilities,
  ModelDescriptor,
  ModelProvider,
  ProviderConfig,
  ProviderHealth,
} from '@shanhai/contracts';
import { asToolCallId } from '@shanhai/contracts';
import { request } from 'undici';

export interface AnthropicProviderOptions {
  config: ProviderConfig;
  modelId?: string;
  fetchImpl?: typeof fetch;
}

const ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_MODEL = 'claude-sonnet-4-5';
const DEFAULT_MAX_TOKENS = 8192;
const ANTHROPIC_PATH = '/v1/messages';
const STOP_REASON_MAP: Record<string, FinishReason> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  max_tokens: 'length',
  tool_use: 'tool_calls',
  refusal: 'stop',
};

export class AnthropicProvider implements ModelProvider {
  readonly id: ProviderConfig['id'];
  readonly kind = 'anthropic' as const;
  private readonly config: ProviderConfig;
  private readonly modelId: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: AnthropicProviderOptions) {
    this.id = opts.config.id;
    this.config = opts.config;
    this.modelId = opts.modelId ?? '';
    this.fetchImpl = opts.fetchImpl ?? ((u, init) => undiciFetch(String(u), init));
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [
      {
        id: this.modelId.length > 0 ? this.modelId : DEFAULT_MODEL,
        providerId: this.id,
        displayName: 'Anthropic Model',
        capabilities: defaultCapabilities(),
        pricing: { promptUsdPer1k: 0, completionUsdPer1k: 0, cachedPromptUsdPer1k: 0 },
        roles: ['executor'],
        latencyHintMs: 0,
        enabled: true,
      },
    ];
  }

  async probeCapabilities(_modelId: string): Promise<ModelCapabilities> {
    return defaultCapabilities();
  }

  async *chatStream(req: LlmRequest): AsyncIterable<LlmStreamChunk> {
    const url = `${this.config.baseUrl.replace(/\/$/, '')}${ANTHROPIC_PATH}`;
    const body = buildAnthropicMessagesBody(req, this.modelId);
    const startMs = Date.now();

    const res = await this.fetchImpl(
      url,
      buildAnthropicMessagesInit(this.config, body, req.signal),
    );
    if (!res.ok || res.body == null) {
      yield { type: 'finish', finishReason: 'error' };
      return;
    }

    yield* streamAnthropicEvents(res.body, startMs, this.id);
  }

  async healthCheck(): Promise<ProviderHealth> {
    try {
      const res = await this.fetchImpl(`${this.config.baseUrl.replace(/\/$/, '')}/v1/models`, {
        method: 'GET',
        headers: anthropicHeaders(this.config),
      });
      const lastError = res.ok ? undefined : `HTTP ${res.status}`;
      return {
        ok: res.ok,
        latencyMs: 0,
        consecutiveFailures: res.ok ? 0 : 1,
        circuitState: 'closed' as const,
        ...(lastError ? { lastError } : {}),
      };
    } catch (e) {
      return {
        ok: false,
        latencyMs: 0,
        consecutiveFailures: 1,
        circuitState: 'closed' as const,
        lastError: (e as Error).message,
      };
    }
  }
}

// ─── 请求体（Anthropic /v1/messages）─────────────────────
// J-4 / ADR-0033 §2 L2.7：把 cacheControl.breakpoints 翻译为 Anthropic 的
//   cache_control 字段。Anthropic cache_control 只支持 ephemeral 一种，
//   且 system 顶层字段也支持（与 messages 内部同形）。
function buildAnthropicMessagesBody(req: LlmRequest, modelId: string): AnthropicMessagesBody {
  const r = req as {
    messages: unknown[];
    tools?: LlmToolSchema[];
    cacheControl?: {
      breakpoints?: number[];
      systemPrefixStable?: boolean;
      toolsStable?: boolean;
    };
  };

  // 拆分 system messages 与对话 messages（Anthropic system 顶层）。
  const normalizedAll = r.messages.map(normalizeLlmMessageToAnthropic);
  const systemMessages: Array<Record<string, unknown>> = [];
  const conversationMessages: Array<Record<string, unknown>> = [];
  for (const m of normalizedAll) {
    if (m['role'] === 'system') {
      systemMessages.push(m);
    } else {
      conversationMessages.push(m);
    }
  }

  // 配 cache_control（按 breakpoints）
  const breakpoints = new Set(r.cacheControl?.breakpoints ?? []);
  const system = applyAnthropicCacheControl(systemMessages, breakpoints);
  const messages = applyAnthropicCacheControl(conversationMessages, breakpoints);

  const body: AnthropicMessagesBody = {
    model: modelId.length > 0 ? modelId : DEFAULT_MODEL,
    messages,
    max_tokens: req.maxOutputTokens ?? DEFAULT_MAX_TOKENS,
    stream: true,
  };
  if (system.length > 0) body.system = system;
  if (r.tools && r.tools.length > 0) {
    body.tools = r.tools.map((t) => {
      const out: { name: string; description?: string; input_schema: unknown } = {
        name: t.name,
        input_schema: t.parameters ?? {},
      };
      if (t.description !== undefined) out.description = t.description;
      return out;
    });
  }
  return body;
}

interface AnthropicMessagesBody {
  model: string;
  messages: Array<Record<string, unknown>>;
  system?: Array<Record<string, unknown>>;
  max_tokens: number;
  stream: true;
  tools?: Array<{ name: string; description?: string; input_schema: unknown }>;
}

interface LlmToolSchema {
  name: string;
  description?: string;
  parameters?: unknown;
}

// J-2 + J-4：把 LlmMessage 形状的 messages 转 Anthropic 协议形状。
//   - role:'system'（system prompt）会被外层 buildAnthropicMessagesBody 抽离到 top-level system
//   - role:'user' → content 字符串透传
//   - role:'assistant' → text content + tool_use blocks
//   - role:'tool'（OpenAI 形状）→ 转 user message 含 tool_result block
//   - Anthropic 协议要求 user / assistant 交替
function normalizeLlmMessageToAnthropic(m: unknown): Record<string, unknown> {
  if (m === null || typeof m !== 'object') return m as Record<string, unknown>;
  const obj = m as Record<string, unknown>;
  switch (obj['role']) {
    case 'system':
      return buildAnthropicSystemBlock(obj);
    case 'assistant':
      return buildAnthropicAssistantMessage(obj);
    case 'tool':
      return buildAnthropicToolResultMessage(obj);
    case 'user':
      return buildAnthropicUserMessage(obj);
    default:
      return obj;
  }
}

function buildAnthropicSystemBlock(obj: Record<string, unknown>): Record<string, unknown> {
  return { role: 'system', type: 'text', text: obj['content'] ?? '' };
}

function buildAnthropicAssistantMessage(obj: Record<string, unknown>): Record<string, unknown> {
  const blocks: Array<Record<string, unknown>> = [];
  const content = obj['content'];
  if (typeof content === 'string' && content.length > 0) {
    blocks.push({ type: 'text', text: content });
  }
  if (Array.isArray(obj['toolCalls']) && obj['toolCalls'].length > 0) {
    for (const tc of obj['toolCalls'] as Array<Record<string, unknown>>) {
      blocks.push({
        type: 'tool_use',
        id: tc['id'],
        name: tc['name'],
        input: tc['args'] ?? {},
      });
    }
  }
  return { role: 'assistant', content: blocks };
}

// ADR-0091：LlmMessagePart[] → Anthropic content blocks（text / image）。
//   Anthropic image block：{ type:'image', source:{ type:'base64', media_type, data } }。
function anthropicContentBlocks(parts: unknown): Array<Record<string, unknown>> | null {
  if (!Array.isArray(parts) || parts.length === 0) return null;
  return parts.map((raw) => {
    const part = raw as { type?: string; text?: string; mimeType?: string; data?: string };
    if (part?.type === 'image' && typeof part.data === 'string') {
      return {
        type: 'image',
        source: {
          type: 'base64',
          media_type: typeof part.mimeType === 'string' ? part.mimeType : 'image/png',
          data: part.data,
        },
      };
    }
    return { type: 'text', text: typeof part?.text === 'string' ? part.text : '' };
  });
}

function buildAnthropicToolResultMessage(obj: Record<string, unknown>): Record<string, unknown> {
  // OpenAI tool 消息 → Anthropic user message（含 tool_result block）
  // ADR-0091：tool_result.content 数组原生支持 image block —— 工具结果截图直接内嵌。
  const blocks = anthropicContentBlocks(obj['parts']);
  if (blocks !== null) {
    return {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: obj['toolCallId'] ?? '',
          content: blocks,
        },
      ],
    };
  }
  return {
    role: 'user',
    content: [
      {
        type: 'tool_result',
        tool_use_id: obj['toolCallId'] ?? '',
        content: typeof obj['content'] === 'string' ? obj['content'] : '',
      },
    ],
  };
}

function buildAnthropicUserMessage(obj: Record<string, unknown>): Record<string, unknown> {
  // §M4-18-a / ADR-0091：parts 优先 → content blocks（text / image）。
  const blocks = anthropicContentBlocks(obj['parts']);
  if (blocks !== null) {
    return { role: 'user', content: blocks };
  }
  return {
    role: 'user',
    content: typeof obj['content'] === 'string' ? obj['content'] : '',
  };
}

function applyAnthropicCacheControl(
  blocks: Array<Record<string, unknown>>,
  breakpoints: Set<number>,
  baseOffset = 0,
): Array<Record<string, unknown>> {
  return blocks.map((block, i) => {
    if (!breakpoints.has(i + baseOffset)) return block;
    if (block['role'] === 'user' && Array.isArray(block['content'])) {
      // tool_result blocks can't have cache_control — wrap a sibling text block.
      return { ...block };
    }
    return { ...block, cache_control: { type: 'ephemeral' } };
  });
}

function anthropicHeaders(config: ProviderConfig): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'anthropic-version': ANTHROPIC_VERSION,
    accept: 'text/event-stream',
    ...(config.headers ?? {}),
  };
  if (config.apiKey) headers['x-api-key'] = config.apiKey;
  return headers;
}

function buildAnthropicMessagesInit(
  config: ProviderConfig,
  body: AnthropicMessagesBody,
  signal: AbortSignal | undefined,
): RequestInit {
  return {
    method: 'POST',
    headers: anthropicHeaders(config),
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  };
}

// ─── SSE 事件流解析 ─────────────────────────────────────
//
// Anthropic SSE 事件类型：
//   message_start       { message: { id, model, role, content, usage } }
//   content_block_start { index, content_block: { type, ... } }
//   content_block_delta { index, delta: { type:'text_delta', text } }
//                          或 type:'input_json_delta', partial_json
//   content_block_stop  { index }
//   message_delta       { delta: { stop_reason } }
//   message_stop        {}
//   ping                {}  — 跳过
//   error               { error: { type, message } }
//
// 翻译为 LlmStreamChunk：
//   - text_delta          → text
//   - tool_use start     → 触发 tool_call_delta（含 id / name）
//   - tool_use delta     → text（input_json_delta 是 partial JSON，逐片合并）
//   - tool_use stop      → 不再产 chunk（在 message_stop 时算 stop_reason='tool_use'）
//   - message_delta.stop_reason='tool_use' → emit finish='tool_calls'
//   - message_stop       → emit finish（按 stop_reason）
async function* streamAnthropicEvents(
  body: ReadableStream<Uint8Array>,
  startMs: number,
  providerId: ProviderConfig['id'],
): AsyncGenerator<LlmStreamChunk, void, unknown> {
  const state = createAnthropicStreamState(providerId, startMs);
  yield* drainAnthropicStream(body, state);
  yield* flushAnthropicToolCalls(state);
  yield* emitAnthropicFinishAndUsage(state, startMs, providerId);
}

async function* drainAnthropicStream(
  body: ReadableStream<Uint8Array>,
  state: AnthropicStreamState,
): AsyncGenerator<LlmStreamChunk, void, unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = splitAnthropicSseLines(buffer);
    if (lines.completed.length > 0) buffer = lines.rest;
    for (const line of lines.completed) {
      yield* handleAnthropicEventLine(line, state);
    }
  }
  if (buffer.length > 0) yield* handleAnthropicEventLine(buffer, state);
}

interface SplitResult {
  completed: string[];
  rest: string;
}

function splitAnthropicSseLines(buffer: string): SplitResult {
  const completed: string[] = [];
  let idx = buffer.indexOf('\n');
  let cursor = 0;
  while (idx !== -1) {
    completed.push(buffer.slice(cursor, idx).replace(/\r$/, ''));
    cursor = idx + 1;
    idx = buffer.indexOf('\n', cursor);
  }
  return { completed, rest: buffer.slice(cursor) };
}

function* flushAnthropicToolCalls(
  state: AnthropicStreamState,
): Generator<LlmStreamChunk, void, unknown> {
  for (const block of state.blocks) {
    if (block.type === 'tool_use' && block.tool_id !== null) {
      yield {
        type: 'tool_call_delta',
        index: block.index,
        ...(block.tool_id ? { id: asToolCallId(block.tool_id) } : {}),
        ...(block.tool_name ? { name: block.tool_name } : {}),
        argsJsonFragment: block.inputJsonBuf,
      };
    }
  }
}

function* emitAnthropicFinishAndUsage(
  state: AnthropicStreamState,
  startMs: number,
  providerId: ProviderConfig['id'],
): Generator<LlmStreamChunk, void, unknown> {
  if (state.stopReason) {
    yield { type: 'finish', finishReason: STOP_REASON_MAP[state.stopReason] ?? 'stop' };
  }
  if (state.usage) {
    yield {
      type: 'usage',
      usage: {
        promptTokens: state.usage.inputTokens,
        completionTokens: state.usage.outputTokens,
        cachedPromptTokens: state.usage.cacheReadTokens,
        costUsd: 0,
        modelId: state.modelId,
        providerId,
        latencyMs: Date.now() - startMs,
        ttftMs: state.ttftMs,
      },
    };
  }
}

interface AnthropicStreamState {
  providerId: ProviderConfig['id'];
  startMs: number;
  ttftMs: number;
  modelId: string;
  stopReason: string | null;
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number } | null;
  blocks: AnthropicBlockState[];
}

interface AnthropicBlockState {
  index: number;
  type: 'text' | 'tool_use' | 'thinking';
  tool_id: string | null;
  tool_name: string | null;
  inputJsonBuf: string;
}

function createAnthropicStreamState(
  providerId: ProviderConfig['id'],
  startMs: number,
): AnthropicStreamState {
  return {
    providerId,
    startMs,
    ttftMs: 0,
    modelId: 'unknown',
    stopReason: null,
    usage: null,
    blocks: [],
  };
}

function* handleAnthropicEventLine(
  line: string,
  state: AnthropicStreamState,
): Generator<LlmStreamChunk, void, unknown> {
  const evt = parseAnthropicEventLine(line);
  if (evt === null) return;
  const now = Date.now();
  switch (evt['type']) {
    case 'message_start':
      applyMessageStart(state, evt);
      return;
    case 'content_block_start':
      applyContentBlockStart(state, evt);
      return;
    case 'content_block_delta':
      yield* applyContentBlockDelta(state, evt, now);
      return;
    case 'message_delta':
      applyMessageDelta(state, evt);
      return;
    default:
      return;
  }
}

function parseAnthropicEventLine(line: string): Record<string, unknown> | null {
  if (!line.startsWith('data:')) return null;
  const payload = line.slice(5).trim();
  if (payload.length === 0) return null;
  try {
    return JSON.parse(payload) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function applyMessageStart(state: AnthropicStreamState, evt: Record<string, unknown>): void {
  const msg = evt['message'] as Record<string, unknown> | undefined;
  if (msg && typeof msg['model'] === 'string') state.modelId = msg['model'];
  const usage = msg?.['usage'] as Record<string, unknown> | undefined;
  if (usage) {
    state.usage = {
      inputTokens: numberOr(usage['input_tokens'], 0),
      outputTokens: numberOr(usage['output_tokens'], 0),
      cacheReadTokens: numberOr((usage['cache_read_input_tokens'] as number | undefined) ?? 0, 0),
    };
  }
}

function applyContentBlockStart(state: AnthropicStreamState, evt: Record<string, unknown>): void {
  const index = numberOr(evt['index'], 0);
  const block = (evt['content_block'] as Record<string, unknown> | undefined) ?? {};
  const blockType = block['type'];
  const entry: AnthropicBlockState = {
    index,
    type: blockType === 'tool_use' ? 'tool_use' : blockType === 'thinking' ? 'thinking' : 'text',
    tool_id: typeof block['id'] === 'string' ? (block['id'] as string) : null,
    tool_name: typeof block['name'] === 'string' ? (block['name'] as string) : null,
    inputJsonBuf: '',
  };
  state.blocks[index] = entry;
}

function* applyContentBlockDelta(
  state: AnthropicStreamState,
  evt: Record<string, unknown>,
  now: number,
): Generator<LlmStreamChunk, void, unknown> {
  const index = numberOr(evt['index'], 0);
  const block = state.blocks[index];
  if (!block) return;
  const delta = (evt['delta'] as Record<string, unknown> | undefined) ?? {};
  if (delta['type'] === 'text_delta' && typeof delta['text'] === 'string') {
    if (state.ttftMs === 0) state.ttftMs = now - state.startMs;
    yield { type: 'text_delta', text: delta['text'] };
  } else if (delta['type'] === 'input_json_delta' && typeof delta['partial_json'] === 'string') {
    block.inputJsonBuf += delta['partial_json'];
  } else if (delta['type'] === 'thinking_delta' && typeof delta['thinking'] === 'string') {
    // §Reasoning-UI：扩展思考（extended thinking）同样作为思维链暴露给上层，
    //   不再静默丢弃 —— kernel 会转成 reasoning.delta 并在结束后折叠展示。
    if (state.ttftMs === 0) state.ttftMs = now - state.startMs;
    yield { type: 'reasoning_delta', text: delta['thinking'] };
  }
}

function applyMessageDelta(state: AnthropicStreamState, evt: Record<string, unknown>): void {
  const delta = (evt['delta'] as Record<string, unknown> | undefined) ?? {};
  if (typeof delta['stop_reason'] === 'string') state.stopReason = delta['stop_reason'];
  const usage = evt['usage'] as Record<string, unknown> | undefined;
  if (usage && state.usage) {
    state.usage.outputTokens = numberOr(usage['output_tokens'], state.usage.outputTokens);
    state.usage.cacheReadTokens = numberOr(
      usage['cache_read_input_tokens'] ?? state.usage.cacheReadTokens,
      state.usage.cacheReadTokens,
    );
  }
}

function numberOr(v: unknown, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return fallback;
}

// ─── undici fetch 兜底（与 openai-compatible 同形）────────
async function undiciFetch(url: string, init: RequestInit | undefined): Promise<Response> {
  const res = await request(url, init as Parameters<typeof request>[1]);
  const body = res.body;
  const nodeStreamToWeb = new ReadableStream<Uint8Array>({
    start(controller) {
      body.on('data', (c: Buffer) => controller.enqueue(new Uint8Array(c)));
      body.on('end', () => controller.close());
      body.on('error', (e: Error) => controller.error(e));
    },
    cancel() {
      body.destroy();
    },
  });
  return new Response(nodeStreamToWeb, {
    status: res.statusCode,
    headers: res.headers as Record<string, string>,
  });
}

// ─── Provider 默认 capability ──────────────────────────
function defaultCapabilities(): ModelCapabilities {
  return {
    streaming: true,
    toolCalling: 'native' as const,
    parallelToolCalls: true,
    vision: false,
    audio: false,
    reasoning: true,
    promptCaching: 'anthropic_explicit' as const,
    contextWindow: 200_000 as never,
    maxOutputTokens: 8192 as never,
    supportsSystemRole: true,
    strictJsonSchema: false,
  };
}

// 暴露给单测使用（HTTP-recording E2E 用 buildAnthropicMessagesBody 验证
//   请求体形状；不上 ModelProvider 接口）
export const _internals = {
  buildAnthropicMessagesBody,
  normalizeLlmMessageToAnthropic,
  anthropicHeaders,
  ANTHROPIC_VERSION,
  DEFAULT_MODEL,
  STOP_REASON_MAP,
};
