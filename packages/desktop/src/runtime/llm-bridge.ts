// v1.83 修复 §13 + v1.92+ Models-rescue — desktop 端 chat adapter
//   v1.83：装好真 LLM provider（之前 desktop 没传 → orchestrator.chat 返空流
//     → run 完成时 completionTokens=0，窗口里看不到真回声）。
//   v1.92+：改为按 session 动态选 provider。
//     - 优先级：session.activeModelId → models.json.activeModelId → echo fallback
//     - provider cache 按 modelId 缓存（provider 自身无状态，per-call HTTP 隔离）
//     - 中途切模型：UI 调 shanhai.session.setActiveModel 写盘 → 下一次 session.send
//       由 getProviderForSession 拉到新值。当前正在跑的 run 沿用旧值（避免半路切
//       上下文让 LLM 困惑）。
//     - boot fallback：catalog 没条目 / 都没 apiKey → 走 echo provider（同 v1.83）
//
//   CLI 兼容：~/.shanhai/config.json 仍可作为 boot 期 env-override 兜底
//     （selectDesktopProvider 沿用 v1.83 行为；不破坏 CLI / desktop 共用配置）。

import {
  loadConfig,
  mergeEnvOverrides,
  type ProfileConfig,
  resolveEffectiveProfile,
} from '@shanhai/cli';
import {
  asProviderId,
  type LlmRequest,
  type LlmStreamChunk,
  type ProviderConfig,
  type SessionId,
} from '@shanhai/contracts';
import { loadModelsConfigAt, type ModelCatalogEntry } from '@shanhai/plugins';
import { OpenAiCompatibleProvider } from '@shanhai/providers';

/**
 * v1.92+ Models-rescue：把 catalog 条目转成 OpenAi 兼容 provider 配置。
 * 与 models-settings-handler.ts 的 toProviderConfig 同型；这里 inline 避免
 * desktop 模块反向依赖 models-settings-handler（handler 自身 import 不了
 * main 进程才有的 sessionRepo）。
 */
function catalogEntryToProviderConfig(card: ModelCatalogEntry): ProviderConfig {
  const baseUrl = card.baseUrl ?? 'https://api.openai.com/v1';
  const now = new Date().toISOString() as never;
  return {
    id: asProviderId(`catalog-${card.id}`),
    kind: 'openai_compatible',
    baseUrl,
    apiKey: card.apiKey,
    enabled: true,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * v1.83 兼容：boot 阶段从 ~/.shanhai/config.json + env 选 provider。
 * v1.92+ 优先级：models.json.activeModelId 优先（catalog 真有内容时），
 *   否则 fallback 到 ~/.shanhai/config.json。
 * 返 { provider, source } —— source 给 main.ts console.warn 用。
 */
export function selectDesktopProvider(opts?: { dataDir?: string }): {
  provider: { chatStream(req: LlmRequest): AsyncIterable<LlmStreamChunk> };
  source: string;
} {
  // §Models-rescue：先看 catalog（v1.92+ 优先）
  if (opts?.dataDir) {
    const cfg = loadModelsConfigAt(opts.dataDir);
    const active = cfg.activeModelId ? cfg.models.find((m) => m.id === cfg.activeModelId) : null;
    if (active && active.apiKey) {
      return {
        provider: new OpenAiCompatibleProvider({
          config: catalogEntryToProviderConfig(active),
          modelId: active.model,
        }),
        source: `catalog:${active.id} model=${active.model}`,
      };
    }
  }

  // v1.83 兼容：~/.shanhai/config.json + env
  const config = loadConfig();
  const resolved = resolveEffectiveProfile(config);
  const profile: ProfileConfig = mergeEnvOverrides(resolved.profile);
  const model = profile.model;
  const baseUrl = profile.baseUrl;

  if (profile.provider === 'mock' || !profile.apiKey) {
    // §Models-rescue：catalog 也没条目 → 走 echo fallback（dev 模式有"回声"）
    return {
      provider: createEchoProvider(model),
      source: `desktop-echo (no apiKey — set OPENAI_API_KEY or add a model in Settings → Models)`,
    };
  }

  const cfg: ProviderConfig = {
    id: asProviderId('openai'),
    kind: 'openai_compatible',
    baseUrl,
    apiKey: profile.apiKey,
    enabled: true,
    createdAt: new Date().toISOString() as never,
    updatedAt: new Date().toISOString() as never,
  };
  return {
    provider: new OpenAiCompatibleProvider({ config: cfg, modelId: model }),
    source: `${baseUrl} model=${model}`,
  };
}

/**
 * v1.92+ Models-rescue：构造一个按 session 动态选 provider 的 chat adapter。
 *   - providerCache 按 modelId 缓存 OpenAiCompatibleProvider 实例（同 modelId 多
 *     session 共享是 OK 的；provider 自身无状态，HTTP 请求是 per-call 的）。
 *   - getSessionActiveModelId 注入：返回 session.activeModelId（main.ts 包
 *     SessionRepository.getById(sessionId).activeModelId 的 lambda）。
 *   - getCatalogEntry 注入：返回当前 catalog（main.ts 在 catalog 写盘后调
 *     onCatalogChange 回调；这里仅读时调）。
 *   - 三段 fallback：session.activeModelId → catalog.activeModelId → echo
 *   - 真没 apiKey 时返 echo provider（保持 v1.83 dev 体验）
 */
export interface SessionAwareChatAdapterDeps {
  dataDir: string;
  /** 读 session 绑定的 modelId；session 不存在返 null。 */
  getSessionActiveModelId: (sessionId: SessionId) => string | null;
}

/**
 * P1 压缩治理：按 session 解析当前模型卡的 maxContext（tokens）。
 *   优先级与 provider 解析一致：session.activeModelId → catalog.activeModelId。
 *   缺省 / 非法值返回 undefined，由 kernel 回退 120000。
 */
export function resolveSessionWindowTokens(
  deps: SessionAwareChatAdapterDeps,
  sessionId: SessionId,
): number | undefined {
  try {
    const cfg = loadModelsConfigAt(deps.dataDir);
    const sessionBound = deps.getSessionActiveModelId(sessionId);
    const targetId = sessionBound ?? cfg.activeModelId;
    if (!targetId) return undefined;
    const card = cfg.models.find((m) => m.id === targetId);
    const max = card?.maxContext;
    if (typeof max !== 'number' || !Number.isFinite(max) || max < 1000) return undefined;
    return Math.floor(max);
  } catch {
    return undefined;
  }
}

export function createSessionAwareChatAdapter(
  deps: SessionAwareChatAdapterDeps,
): (req: LlmRequest) => AsyncIterable<LlmStreamChunk> {
  const providerCache = new Map<string, OpenAiCompatibleProvider>();
  const echoProvider = createEchoProvider('echo');

  function resolveProvider(sessionId: SessionId): {
    provider: { chatStream(req: LlmRequest): AsyncIterable<LlmStreamChunk> };
    source: string;
  } {
    const cfg = loadModelsConfigAt(deps.dataDir);
    const sessionBound = deps.getSessionActiveModelId(sessionId);
    const targetId = sessionBound ?? cfg.activeModelId;

    if (targetId) {
      const card = cfg.models.find((m) => m.id === targetId);
      if (card && card.apiKey) {
        let p = providerCache.get(card.id);
        if (!p) {
          p = new OpenAiCompatibleProvider({
            config: catalogEntryToProviderConfig(card),
            modelId: card.model,
          });
          providerCache.set(card.id, p);
        }
        return { provider: p, source: `catalog:${card.id} model=${card.model}` };
      }
    }

    // §Models-rescue：catalog 没条目 / 没 apiKey → 走 echo fallback
    return {
      provider: echoProvider,
      source: 'desktop-echo (no apiKey — add a model in Settings → Models)',
    };
  }

  return async function* chatStreamImpl(req: LlmRequest): AsyncIterable<LlmStreamChunk> {
    const sessionId = req.meta?.sessionId as SessionId | undefined;
    const { provider, source } = sessionId
      ? resolveProvider(sessionId)
      : { provider: echoProvider, source: 'desktop-echo (no sessionId)' };
    const role = req.role;
    const msgs = req.messages?.length ?? 0;
    process.stderr.write(`[shanhai:chatAdapter] role=${role} messages=${msgs} source=${source}\n`);
    let n = 0;
    let bytes = 0;
    let firstKind = '';
    try {
      for await (const chunk of provider.chatStream(req)) {
        n++;
        if (firstKind === '' && chunk.type) firstKind = chunk.type;
        if (chunk.type === 'text_delta' && typeof chunk.text === 'string')
          bytes += chunk.text.length;
        yield chunk;
      }
    } catch (e) {
      process.stderr.write(
        `[shanhai:chatAdapter] provider.chat threw after ${n} chunks: ${
          (e as Error).message ?? String(e)
        }\n`,
      );
      throw e;
    }
    process.stderr.write(
      `[shanhai:chatAdapter] done role=${role} chunks=${n} first=${firstKind} bytes=${bytes}\n`,
    );
  };
}

/** echo provider：单轮把 user 文本原样回声。
 *
 * §Echo-usage-fix：之前 echo provider 只 yield text_delta + finish，没有 usage chunk →
 *   orchestrator.accPrompt/accCompletion/accCost 永远 0 → run.completed.usage 全 0
 *   → 右栏 legacy Dashboard 累加 0+0+0 = 0；同时 SQLite `usage` 表空 →
 *   DashboardV2 byRole/byModel 返空。两者都不刷新。
 *
 * 修法：echo 也发 usage chunk，用启发式按 text.length / 4 估 token 数；
 *   cost 用固定单价（USD/1k tokens）—— 数字不真实但**非 0**，右栏就能动起来。
 *   设了 OPENAI_API_KEY 或 catalog 加模型后，这段代码路径完全不参与（用 OpenAiCompatibleProvider）。
 *
 * §P0-4a：export 供单测直接构造。
 */
export function createEchoProvider(model: string): {
  chatStream(req: LlmRequest): AsyncIterable<LlmStreamChunk>;
} {
  const ECHO_TOKEN_RATE = 4;
  const ECHO_USD_PER_1K = 0.001;
  return {
    chatStream(req: LlmRequest): AsyncIterable<LlmStreamChunk> {
      return (async function* (): AsyncIterable<LlmStreamChunk> {
        const lastUser = [...req.messages].reverse().find((m) => m.role === 'user');
        const userText =
          lastUser && typeof lastUser === 'object' && 'content' in lastUser
            ? String((lastUser as { content: unknown }).content ?? '')
            : '';
        const note =
          `[desktop-echo] model=${model}\n` +
          `当前未配置任何 LLM 模型（OPENAI_API_KEY 未设 / catalog 为空），走 echo fallback。\n` +
          `在 设置 → 模型 里添加一个模型，或设上 OPENAI_API_KEY=sk-... 后重启。\n\n` +
          `你刚说：「${userText}」`;
        yield { type: 'text_delta', text: note };
        const promptChars = req.messages.reduce(
          (acc, m) =>
            acc +
            (typeof m === 'object' && 'content' in m
              ? String((m as { content: unknown }).content ?? '').length
              : 0),
          0,
        );
        const promptTokens = Math.max(1, Math.ceil(promptChars / ECHO_TOKEN_RATE));
        const completionTokens = Math.max(1, Math.ceil(note.length / ECHO_TOKEN_RATE));
        const costUsd = ((promptTokens + completionTokens) / 1000) * ECHO_USD_PER_1K;
        yield {
          type: 'usage',
          usage: {
            promptTokens,
            completionTokens,
            cachedPromptTokens: 0,
            costUsd,
            modelId: model,
            providerId: asProviderId('desktop-echo'),
            latencyMs: 0,
            ttftMs: 0,
          },
        };
        yield { type: 'finish', finishReason: 'stop' };
      })();
    },
  };
}

/**
 * v1.83 兼容：包成 bootstrapRuntime 期待的 chat 适配器（与 cli/program.ts:574 chatAdapter 等价）。
 * v1.92+ 已改用 createSessionAwareChatAdapter；保留旧签名给单测用。
 */
export function chatAdapter(provider: {
  chatStream(req: LlmRequest): AsyncIterable<LlmStreamChunk>;
}): (req: LlmRequest) => AsyncIterable<LlmStreamChunk> {
  return async function* chatStreamImpl(req: LlmRequest): AsyncIterable<LlmStreamChunk> {
    const role = req.role;
    const msgs = req.messages?.length ?? 0;
    process.stderr.write(
      `[shanhai:chatAdapter] role=${role} messages=${msgs} provider=${provider.constructor?.name ?? 'unknown'}\n`,
    );
    let n = 0;
    let bytes = 0;
    let firstKind = '';
    try {
      for await (const chunk of provider.chatStream(req)) {
        n++;
        if (firstKind === '' && chunk.type) firstKind = chunk.type;
        if (chunk.type === 'text_delta' && typeof chunk.text === 'string')
          bytes += chunk.text.length;
        yield chunk;
      }
    } catch (e) {
      process.stderr.write(
        `[shanhai:chatAdapter] provider.chat threw after ${n} chunks: ${
          (e as Error).message ?? String(e)
        }\n`,
      );
      throw e;
    }
    process.stderr.write(
      `[shanhai:chatAdapter] done role=${role} chunks=${n} first=${firstKind} bytes=${bytes}\n`,
    );
  };
}
