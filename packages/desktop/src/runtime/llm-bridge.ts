// v1.83 修复 §13 + v1.92+ Models-rescue — desktop 端 chat adapter
//   v1.83：装好真 LLM provider（之前 desktop 没传 → orchestrator.chat 返空流
//     → run 完成时 completionTokens=0，窗口里看不到真回声）。
//   v1.92+：改为按 session 动态选 provider。
//     - 优先级：session.activeModelId → models.json.activeModelId → echo fallback
//     - provider cache 按 modelId 缓存（provider 自身无状态，per-call HTTP 隔离）
//       §Effort-hot-toggle（方案 A）：缓存项带 fingerprint（model/effort/baseUrl/
//       apiKey/modelType）—— 配置一变就重建 provider → **下一次 LLM 请求**
//       （turn 边界）即生效；已发出的请求体不变。新建会话同样生效
//       （resolveChain 每次调用都重新读盘 models.json）。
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
  ShanhaiError,
} from '@shanhai/contracts';
import {
  loadModelsConfigAt,
  type ModelCatalogEntry,
  resolveProviderChain,
  resolveWindowTokensFromCatalog,
} from '@shanhai/plugins';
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
    // §Effort：仅当模型卡显式设了档位才带 —— 未设置时请求体不带 reasoning_effort，
    //   与本项目既有行为逐字节一致（服务端按默认档 max 处理）。
    ...(card.effort !== undefined ? { effort: card.effort } : {}),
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
 *
 *   §M5-13.3：解析逻辑下沉到 @shanhai/plugins 的 resolveWindowTokensFromCatalog，
 *   headless CLI 与 desktop 共用同一份实现，避免两边漂移。
 */
export function resolveSessionWindowTokens(
  deps: SessionAwareChatAdapterDeps,
  sessionId: SessionId,
): number | undefined {
  return resolveWindowTokensFromCatalog(deps.dataDir, deps.getSessionActiveModelId(sessionId));
}

export function createSessionAwareChatAdapter(
  deps: SessionAwareChatAdapterDeps,
): (req: LlmRequest) => AsyncIterable<LlmStreamChunk> {
  /**
   * provider 缓存：key = catalog 卡 id，value = { fingerprint, provider }。
   *
   * §Effort-hot-toggle（方案 A：per-turn 生效）：
   *   之前缓存只存 provider 实例，而 OpenAiCompatibleProvider 在**构造时**把
   *   config（含 effort / baseUrl / apiKey）快照进 this.config
   *   （packages/providers/src/openai-compatible/provider.ts）。用户改「思考深度」
   *   后 models.json 里的 effort 变了，但缓存命中 → 仍用旧档位 → 配置不生效，
   *   且**重启应用 / 新建会话都救不回来**（adapter 与 providerCache 跨会话常驻）。
   *
   *   修法：缓存项带 fingerprint（覆盖所有影响请求体的字段）。fingerprint 变了
   *   → 重建 provider 实例 → 下一次 LLM 请求（即 turn 边界）即生效。
   *   - 已发出的请求体不受影响（请求体在发送那一刻构造，物理上无法中途改）。
   *   - 新建会话同样生效：resolveChain 每次调用都重新读盘 catalog，
   *     拿到的是新 effort；重建 provider 后即生效。
   */
  const providerCache = new Map<
    string,
    { fingerprint: string; provider: OpenAiCompatibleProvider }
  >();
  const echoProvider = createEchoProvider('echo');

  /** 请求体相关字段的指纹 —— 变了就必须重建 provider（否则用旧 config 快照）。 */
  function providerFingerprint(card: ModelCatalogEntry): string {
    return JSON.stringify([
      card.model,
      card.effort ?? null,
      card.baseUrl ?? null,
      card.apiKey,
      card.modelType,
    ]);
  }

  /**
   * 同一个 catalog 卡 + 同一份配置 → 复用 provider 实例（provider 无状态，
   * HTTP 是 per-call 的）。配置变了 → 重建（热更新生效）。
   */
  function providerFor(card: ModelCatalogEntry): OpenAiCompatibleProvider {
    const fingerprint = providerFingerprint(card);
    const cached = providerCache.get(card.id);
    if (cached && cached.fingerprint === fingerprint) return cached.provider;
    const provider = new OpenAiCompatibleProvider({
      config: catalogEntryToProviderConfig(card),
      modelId: card.model,
    });
    providerCache.set(card.id, { fingerprint, provider });
    return provider;
  }

  interface ChainLink {
    provider: { chatStream(req: LlmRequest): AsyncIterable<LlmStreamChunk> };
    source: string;
  }

  /**
   * §llm-resilience P3：主卡 + 备用卡的有序链。
   *   主卡解析优先级不变（session 绑定 → catalog.activeModelId）；仅多出「备用链」。
   *   catalog 没条目 / 没 apiKey → 返回空链，调用方走 echo fallback（与 v1.92 一致）。
   */
  function resolveChain(sessionId: SessionId): ChainLink[] {
    const cards = resolveProviderChain(deps.dataDir, deps.getSessionActiveModelId(sessionId));
    return cards.map((card) => ({
      provider: providerFor(card),
      source: `catalog:${card.id} model=${card.model}`,
    }));
  }

  return async function* chatStreamImpl(req: LlmRequest): AsyncIterable<LlmStreamChunk> {
    const sessionId = req.meta?.sessionId as SessionId | undefined;
    const chain = sessionId ? resolveChain(sessionId) : [];
    const links: ChainLink[] =
      chain.length > 0
        ? chain
        : [
            {
              provider: echoProvider,
              source: sessionId
                ? 'desktop-echo (no apiKey — add a model in Settings → Models)'
                : 'desktop-echo (no sessionId)',
            },
          ];
    const role = req.role;
    const msgs = req.messages?.length ?? 0;

    for (let i = 0; i < links.length; i += 1) {
      const link = links[i] as ChainLink;
      const isLast = i === links.length - 1;
      process.stderr.write(
        `[shanhai:chatAdapter] role=${role} messages=${msgs} source=${link.source}\n`,
      );
      let n = 0;
      let bytes = 0;
      let firstKind = '';
      // §stream-observe：记录流总时长与最大 chunk 间隔。
      //   断流排障的关键缺失数据 —— 旧日志只有「after N chunks」，连流跑了多久、
      //   断前沉默了多久都不知道，无法区分「网关固定时长扳断」与「随机网络抖动」。
      const streamStartMs = Date.now();
      let lastChunkAt = streamStartMs;
      let maxGapMs = 0;
      // §provider-error-diag：error finish 时记录 status / 正文，避免日志只剩
      //   「chunks=1 first=finish bytes=0」——那无法区分 401 / 429 / 5xx / 序列非法。
      let errStatus: number | undefined;
      let errMessage: string | undefined;
      try {
        for await (const chunk of link.provider.chatStream(req)) {
          n++;
          const nowMs = Date.now();
          if (n > 1) {
            const gap = nowMs - lastChunkAt;
            if (gap > maxGapMs) maxGapMs = gap;
          }
          lastChunkAt = nowMs;
          if (firstKind === '' && chunk.type) firstKind = chunk.type;
          if (chunk.type === 'text_delta' && typeof chunk.text === 'string')
            bytes += chunk.text.length;
          if (chunk.type === 'finish' && chunk.finishReason === 'error') {
            if (typeof chunk.httpStatus === 'number') errStatus = chunk.httpStatus;
            if (typeof chunk.providerMessage === 'string') errMessage = chunk.providerMessage;
          }
          yield chunk;
        }
      } catch (e) {
        process.stderr.write(
          `[shanhai:chatAdapter] provider.chat threw after ${n} chunks: ${
            (e as Error).message ?? String(e)
          } | elapsedMs=${Date.now() - streamStartMs} maxGapMs=${maxGapMs}\n`,
        );
        // §llm-resilience P3：只有「尚未产出任何 chunk」才允许降级。
        //   已出内容再切模型 → 用户会看到两段不同回答拼在一起，比直接报错更糟。
        if (n > 0 || isLast || !isFallbackWorthy(e, req.signal)) throw e;
        process.stderr.write(
          `[shanhai:chatAdapter] model fallback: ${link.source} → ${links[i + 1]?.source ?? '?'}\n`,
        );
        continue;
      }
      process.stderr.write(
        `[shanhai:chatAdapter] done role=${role} chunks=${n} first=${firstKind} bytes=${bytes}` +
          ` elapsedMs=${Date.now() - streamStartMs} maxGapMs=${maxGapMs}` +
          (errStatus !== undefined ? ` http=${errStatus}` : '') +
          (errMessage !== undefined ? ` msg=${errMessage.slice(0, 300)}` : '') +
          '\n',
      );
      return;
    }
  };
}

/**
 * §llm-resilience P3：这个异常值不值得换下一个模型。
 *   - 用户主动中止（signal.aborted）→ 不降级（用户想要的就是停）。
 *   - 带 retryable 标记的上游错误（建连超时 / 不可用 / 限流 / 熔断）→ 降级。
 *   - 其他未知错误 → 不猜，原样抛出（不能把自身 bug 洗成「模型不行」。
 */
function isFallbackWorthy(e: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return false;
  if (e instanceof ShanhaiError) return e.retryable;
  return false;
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
