// v1.83 修复 §13 — desktop 端 bootstrapRuntime 之前必须把真 LLM provider
//   装好（CLI 在 packages/cli/src/program.ts:152 已做），否则 orchestrator.chat
//   返空流 → run 完成时 completionTokens=0, llmCalls=0（窗口里看不到真回声）。
//
// 策略：复用 CLI 的 profile + env 合并逻辑（@shanhai/cli/config.ts 的
//   loadConfig / resolveEffectiveProfile / mergeEnvOverrides），同一份
//   ~/.shanhai/config.json + OPENAI_API_KEY / OPENAI_BASE_URL / OPENAI_MODEL
//   env override，让 CLI 与 desktop 共用同一份 LLM 配置。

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
} from '@shanhai/contracts';
import { OpenAiCompatibleProvider } from '@shanhai/providers';

/** 选 provider：与 CLI selectProvider 等价的 desktop 实现 */
export function selectDesktopProvider(): {
  provider: { chatStream(req: LlmRequest): AsyncIterable<LlmStreamChunk> };
  source: string;
} {
  const config = loadConfig();
  const resolved = resolveEffectiveProfile(config);
  const profile: ProfileConfig = mergeEnvOverrides(resolved.profile);
  const model = profile.model;
  const baseUrl = profile.baseUrl;

  if (profile.provider === 'mock' || !profile.apiKey) {
    // 走 mock：让 desktop 在没设 apiKey 时也能有"回声"，而不是空流。
    return {
      provider: createEchoProvider(model),
      source: `desktop-echo (no apiKey — set OPENAI_API_KEY to enable real LLM)`,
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

/** echo provider：单轮把 user 文本原样回声。
 *
 * §Echo-usage-fix：之前 echo provider 只 yield text_delta + finish，没有 usage chunk →
 *   orchestrator.accPrompt/accCompletion/accCost 永远 0 → run.completed.usage 全 0
 *   → 右栏 legacy Dashboard 累加 0+0+0 = 0；同时 SQLite `usage` 表空 →
 *   DashboardV2 byRole/byModel 返空。两者都不刷新。
 *
 * 修法：echo 也发 usage chunk，用启发式按 text.length / 4 估 token 数；
 *   cost 用固定单价（USD/1k tokens）—— 数字不真实但**非 0**，右栏就能动起来。
 *   设了 OPENAI_API_KEY 走真 LLM 后，这段代码路径完全不参与（用 OpenAiCompatibleProvider）。
 *
 * §P0-4a：export 供单测直接构造（当前环境若配了 apiKey，selectDesktopProvider
 *   会返回真 provider，无法经它触达 echo 路径）。
 */
export function createEchoProvider(model: string): {
  chatStream(req: LlmRequest): AsyncIterable<LlmStreamChunk>;
} {
  // §Echo-usage-fix：启发式 token 估算（4 chars / token 是常见近似）。
  //   真实 LLM 不走这条路径；这是给 dev 模式留个能动的数字。
  const ECHO_TOKEN_RATE = 4;
  // §Echo-usage-fix：echo 模式下的虚构单价。$0.001 / 1k tokens 是 gpt-4o-mini 量级；
  //   数字不重要，关键是让右栏有变化。
  const ECHO_USD_PER_1K = 0.001;
  return {
    chatStream(req: LlmRequest): AsyncIterable<LlmStreamChunk> {
      return (async function* (): AsyncIterable<LlmStreamChunk> {
        // §Cache Prefix 改造 P0-4a 配套：dynamic 段（Stage/工作记忆）现在排在
        //   messages 最末（user 之后），不能再假设「最后一条就是用户输入」——
        //   否则 echo 会把「Stage: xxx / 工作记忆」当成用户的话回显。
        //   改为反向查找最后一条 role:'user' 的消息。
        const lastUser = [...req.messages].reverse().find((m) => m.role === 'user');
        const userText =
          lastUser && typeof lastUser === 'object' && 'content' in lastUser
            ? String((lastUser as { content: unknown }).content ?? '')
            : '';
        const note =
          `[desktop-echo] model=${model}\n` +
          `当前未设 OPENAI_API_KEY，走 echo fallback（不会调真 LLM）。\n` +
          `设上 OPENAI_API_KEY=sk-...（或写到 ~/.shanhai/config.json 的 default profile）后重启即可。\n\n` +
          `你刚说：「${userText}」`;
        // §Echo-usage-fix：先 yield 文本；finish 之前 yield usage chunk
        yield { type: 'text_delta', text: note };
        // 估算：prompt = 所有消息文本长度 / 4（echo 不计 cache；估计偏高可接受）
        const promptChars = req.messages.reduce(
          (acc, m) =>
            acc +
            (typeof m === 'object' && 'content' in m
              ? String((m as { content: unknown }).content ?? '').length
              : 0),
          0,
        );
        // §Echo-usage-fix：保底非 0，让 dev 模式右栏能累计；空 messages 也给 1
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
            // §Echo-usage-fix：'desktop-echo' 不是 contracts 里的标准 ProviderId，
            //   用 asProviderId 走品牌类型转换；recordUsageChunk 写入 SQLite 时
            //   此字段可能不匹配 ProviderConfig.id，但 cost/cap 计算只用值不用字符串。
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

/** 包成 bootstrapRuntime 期待的 chat 适配器（与 cli/program.ts:574 chatAdapter 等价） */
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
