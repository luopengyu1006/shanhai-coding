// M5/M6（v1.92+）— 模型设置 IPC handler
//   六个 channel（与 shanhai.memorySettings.* / shanhai.mcp.* 同型）：
//     shanhai.models.list            → 读 <dataDir>/models.json（含 activeModelId + models 列表）
//     shanhai.models.add             → 新增模型到 catalog
//     shanhai.models.update          → 编辑（id + patch）
//     shanhai.models.remove          → 删除（被删若是 default → activeModelId 置 null）
//     shanhai.models.setDefault      → 设 / 清空默认（新建 session 的默认值）
//     shanhai.session.setActiveModel → per-session 模型绑定（写 SQLite session.active_model_id）
//
//   持久化：
//     - catalog: <dataDir>/models.json（与 mcp.json / memory-settings.json 同型）
//     - session 绑定: SQLite session.active_model_id（storage session_repository）
//   命名约定：models.* 走 IPC_ROUTER_SKIPLIST（与 memorySettings 同型）；
//   走通用 ShanhaiApi.invoke 路径，preload 把请求包成 IpcRequestEnvelope，并
//   期望主进程按 IpcResponseEnvelope 格式回包。
//   IpcRouter.attachToIpcMain 已经按这条约定自动包 envelope；直挂的 ipcMain.handle
//   没有这个包装 —— main.ts 用 wrapHandler 包一层。

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  IsoTimestamp,
  LlmRequest,
  ModelCardView,
  ModelsAddParams,
  ModelsAddResult,
  ModelsListResult,
  ModelsRemoveParams,
  ModelsRemoveResult,
  ModelsSetDefaultParams,
  ModelsSetDefaultResult,
  ModelsTestValidityParams,
  ModelsTestValidityResult,
  ModelsUpdateParams,
  ModelsUpdateResult,
  ModelType,
  SessionId,
  SessionSetActiveModelParams,
  SessionSetActiveModelResult,
} from '@shanhai/contracts';
import {
  asIsoTimestamp,
  asProviderId,
  asRunId,
  asTokenCount,
  type ProviderConfig,
} from '@shanhai/contracts';
import {
  buildModelEntry,
  loadModelsConfigAt,
  type ModelCatalogEntry,
  type ModelsConfigFile,
  removeModel as removeModelFromCatalog,
  saveModelsConfigAt,
  setActiveModel as setCatalogActive,
  upsertModel as upsertModelInCatalog,
} from '@shanhai/plugins';
import { OpenAiCompatibleProvider } from '@shanhai/providers';

const SETTINGS_FILENAME = 'models.json';

function readCatalog(dataDir: string): ModelsConfigFile {
  return loadModelsConfigAt(dataDir);
}

function writeCatalog(dataDir: string, cfg: ModelsConfigFile): void {
  const path = join(dataDir, SETTINGS_FILENAME);
  mkdirSync(dirname(path), { recursive: true });
  saveModelsConfigAt(dataDir, cfg);
}

/** §Models-rescue：catalog entry → renderer 视图（脱敏后）。apiKey 在此处
 *  不脱敏 —— 由 UI 层处理（renderer 端 redactApiKey）。这里直接返原文。 */
function catalogToView(e: ModelCatalogEntry): ModelCardView {
  return {
    id: e.id,
    displayName: e.displayName,
    modelType: e.modelType as ModelType,
    model: e.model,
    apiKey: e.apiKey,
    baseUrl: e.baseUrl ?? null,
    maxContext: asTokenCount(e.maxContext),
    // §Effort：未设置 → null（UI 显示「默认」，请求体不带 reasoning_effort）
    effort: e.effort ?? null,
    // §llm-resilience P3：备用链缺省 → []（UI 可展示为空，不降级）
    fallbackModelIds: e.fallbackModelIds ?? [],
    createdAt: asIsoTimestamp(e.createdAt),
    updatedAt: asIsoTimestamp(e.updatedAt),
  };
}

function toProviderConfig(card: ModelCatalogEntry): ProviderConfig {
  // §Models-rescue：从 catalog 条目构出 OpenAI 兼容 provider 配置。
  //   baseUrl 缺省 → https://api.openai.com/v1（与 CLI selectProvider 等价）。
  //   id 沿用 catalog.id（同一 modelId 不会跨不同 provider 复用；v2 改用 providerKind + modelId 复合）。
  const baseUrl = card.baseUrl ?? 'https://api.openai.com/v1';
  const now = new Date().toISOString() as IsoTimestamp;
  return {
    id: asProviderId(`catalog-${card.id}`),
    kind: card.modelType === 'openai' ? 'openai_compatible' : 'openai_compatible',
    baseUrl,
    apiKey: card.apiKey,
    // §Effort：仅当模型卡显式设了档位才带 —— 未设置时请求体不带 reasoning_effort，
    //   与本项目既有行为逐字节一致。
    ...(card.effort !== undefined ? { effort: card.effort } : {}),
    enabled: true,
    createdAt: now,
    updatedAt: now,
  };
}

export interface ModelsSettingsHandlerDeps {
  dataDir: string;
  /**
   * 读 session 绑定的 activeModelId → 用于 session.setActiveModel 返 model 视图。
   * 由 main.ts 注入一个 lambda 调用 SessionRepository.getById(...).activeModelId。
   */
  getSessionActiveModelId: (sessionId: SessionId) => string | null;
}

export function attachModelsSettingsIpc(deps: ModelsSettingsHandlerDeps): {
  list: () => ModelsListResult;
  add: (params: ModelsAddParams) => ModelsAddResult;
  update: (params: ModelsUpdateParams) => ModelsUpdateResult;
  remove: (params: ModelsRemoveParams) => ModelsRemoveResult;
  setDefault: (params: ModelsSetDefaultParams) => ModelsSetDefaultResult;
  /**
   * §19 M5+ / v1.92+ Models-rescue：构造一个临时 OpenAi 兼容 provider，真实发
   *   一次最简 chat（POST /v1/chat/completions，maxOutputTokens=1），验证
   *   apiKey / baseUrl / model 三件套是否可达。
   *
   *   设计要点：
   *   - 不写盘（catalog 与磁盘解耦）—— 用户在「铸·模」表单提交时调用，失败立即
   *     反馈，成功后才落 add / update。
   *   - 用 AbortController + timeout（默认 8s）防止卡死；超时返 ok=false / code='timeout'。
   *   - 抽首段 text_delta 截前 200 字符回传 sampleResponse，UI 显示「模型回声样本」。
   *   - 失败分类：'auth' (401/403) / 'rate_limit' (429) / 'bad_request' (400)
   *     / 'server' (5xx) / 'timeout' / 'network' (连接失败 / DNS / 等)。
   */
  testValidity: (params: ModelsTestValidityParams) => Promise<ModelsTestValidityResult>;
  setSessionActiveModel: (params: SessionSetActiveModelParams) => SessionSetActiveModelResult;
  /**
   * §Models-rescue：helper —— 当前 session 的 active model 解析。
   * 优先级：session.activeModelId → catalog.activeModelId → null
   *  用于 desktop 主进程 boot 阶段给 llm-bridge 喂 provider，以及 mid-run 切换后
   *  给 renderer 即时刷 maxContext。
   */
  resolveModelForSession: (sessionId: SessionId) => ModelCatalogEntry | null;
  /** §Models-rescue：解析 session 当前激活的模型（带 source 字段标识解析路径）。
   *  用途：renderer 端右栏顶部 contextWindow 拉取（避免 renderer 自己拼接多个 IPC）。 */
  getSessionActiveModel: (params: { sessionId: SessionId }) => {
    sessionId: SessionId;
    modelId: string | null;
    model: ModelCardView | null;
    source: 'session' | 'catalog-default' | 'none';
  };
} {
  function catalog(): ModelsConfigFile {
    return readCatalog(deps.dataDir);
  }

  function findInCatalog(id: string): ModelCatalogEntry | null {
    return catalog().models.find((m) => m.id === id) ?? null;
  }

  return {
    list(): ModelsListResult {
      const cfg = catalog();
      return {
        models: cfg.models.map(catalogToView),
        activeModelId: cfg.activeModelId,
      };
    },

    add(params: ModelsAddParams): ModelsAddResult {
      const cfg = catalog();
      // §Bug-fix v1.92+：id 碰撞防御
      //   buildModelEntry 默认生成的 id 是 `m-{ts14}-{randSuffix8}`。
      //   在极小概率下（高并发 / 旧 Math.random 后端）会出现同 ms + 同后缀的碰撞，
      //   导致 upsertModel 把第二条目覆盖到第一条上 → 用户感知"第二个被吞掉"。
      //   这里显式循环 + 重新生成 id，最多 8 次，碰撞概率压到 1/2^64 量级。
      let entry = buildModelEntry({
        displayName: params.displayName,
        modelType: params.modelType ?? 'openai',
        model: params.model,
        apiKey: params.apiKey,
        maxContext: params.maxContext as unknown as number,
        ...(params.baseUrl ? { baseUrl: params.baseUrl } : {}),
        // §Effort：仅落合法档位；缺省 / null = 不设置
        ...(params.effort ? { effort: params.effort } : {}),
        // §llm-resilience P3：备用链（buildModelEntry 内部会去重 / 去自引用）
        ...(params.fallbackModelIds && params.fallbackModelIds.length > 0
          ? { fallbackModelIds: params.fallbackModelIds }
          : {}),
      });
      for (let i = 0; i < 8 && cfg.models.some((m) => m.id === entry.id); i++) {
        entry = buildModelEntry({
          displayName: params.displayName,
          modelType: params.modelType ?? 'openai',
          model: params.model,
          apiKey: params.apiKey,
          maxContext: params.maxContext as unknown as number,
          ...(params.baseUrl ? { baseUrl: params.baseUrl } : {}),
          ...(params.effort ? { effort: params.effort } : {}),
          ...(params.fallbackModelIds && params.fallbackModelIds.length > 0
            ? { fallbackModelIds: params.fallbackModelIds }
            : {}),
        });
      }
      if (cfg.models.some((m) => m.id === entry.id)) {
        // 8 次都没躲开，理论不可能 —— 直接抛错
        throw new Error(`add: failed to generate unique id after 8 attempts`);
      }
      const next = upsertModelInCatalog(cfg, entry);
      writeCatalog(deps.dataDir, next);
      return { model: catalogToView(entry) };
    },

    update(params: ModelsUpdateParams): ModelsUpdateResult {
      const cfg = catalog();
      const existing = findInCatalog(params.id);
      if (!existing) {
        throw new Error(`model not found: ${params.id}`);
      }
      // merge patch → 新 entry；保留 createdAt 不变
      //   baseUrl 特殊处理：null = 清空，string = 覆盖；exactOptionalPropertyTypes
      //   不允许 baseUrl: undefined 显式赋，只能省略键。
      //   effort 同型：null = 清空（回到「不注入 reasoning_effort」），string = 覆盖。
      const now = new Date().toISOString();
      const { baseUrl: existingBaseUrl, effort: existingEffort, ...rest } = existing;
      const updated: ModelCatalogEntry = {
        ...rest,
        ...(params.displayName !== undefined ? { displayName: params.displayName } : {}),
        ...(params.modelType !== undefined ? { modelType: params.modelType } : {}),
        ...(params.model !== undefined ? { model: params.model } : {}),
        ...(params.apiKey !== undefined ? { apiKey: params.apiKey } : {}),
        ...(params.maxContext !== undefined
          ? { maxContext: params.maxContext as unknown as number }
          : {}),
        updatedAt: now,
      };
      if (params.baseUrl !== undefined) {
        if (params.baseUrl === null) {
          // 清空：键省略（不写入 baseUrl 字段）
        } else {
          updated.baseUrl = params.baseUrl;
        }
      } else if (existingBaseUrl !== undefined) {
        // §Bug-fix：patch 未带 baseUrl → 保留原值（普通 patch 语义）。
        //   否则「只改思考深度」（renderer 只传 { id, effort }）会把 baseUrl 抹掉，
        //   导致 provider 侧回落成默认 https://api.openai.com/v1。
        //   注意：rest 里已把 baseUrl 解构掉了，这里显式补回。
        updated.baseUrl = existingBaseUrl;
      }
      if (params.effort !== undefined) {
        if (params.effort === null) {
          // 清空：键省略（请求体不带 reasoning_effort）
        } else {
          updated.effort = params.effort;
        }
      } else if (existingEffort !== undefined) {
        // §Effort：patch 未带 effort → 保留原值（普通 patch 语义）。
        //   注意：rest 里已把 effort 解构掉了，这里显式补回。
        updated.effort = existingEffort;
      }
      // §llm-resilience P3：备用链 patch 语义 —— undefined 保留原值（已在 rest 里），
      //   [] = 清空（删键，models.json 不留空数组），非空 = 覆盖（去重 / 去自引用）。
      if (params.fallbackModelIds !== undefined) {
        const chain = [...new Set(params.fallbackModelIds)].filter(
          (id) => typeof id === 'string' && id.length > 0 && id !== updated.id,
        );
        if (chain.length === 0) {
          delete updated.fallbackModelIds;
        } else {
          updated.fallbackModelIds = chain;
        }
      }
      const next = upsertModelInCatalog(cfg, updated);
      writeCatalog(deps.dataDir, next);
      return { model: catalogToView(updated) };
    },

    remove(params: ModelsRemoveParams): ModelsRemoveResult {
      const cfg = catalog();
      const wasDefault = cfg.activeModelId === params.id;
      const next = removeModelFromCatalog(cfg, params.id);
      writeCatalog(deps.dataDir, next);
      return { removedId: params.id, wasDefault };
    },

    setDefault(params: ModelsSetDefaultParams): ModelsSetDefaultResult {
      const cfg = catalog();
      // §Bug-fix（v1.92+）回归：原 setActiveModel 在 id 不存在时静默置 null
      //   → renderer 看到 activeModelId=null 误以为成功（但 UI 表现"未设默认"），
      //   用户感知为"设默认失败"。现在主动抛错，让 wrapHandler 包装成 E_NOT_FOUND。
      //   注意：id=null 是合法操作（清空默认），只有 id=非 null 且不在 catalog 才报错。
      if (params.id !== null && !cfg.models.some((m) => m.id === params.id)) {
        throw new Error(`setDefault: model not found in catalog: ${params.id}`);
      }
      const next = setCatalogActive(cfg, params.id);
      writeCatalog(deps.dataDir, next);
      return { activeModelId: next.activeModelId };
    },

    setSessionActiveModel(params: SessionSetActiveModelParams): SessionSetActiveModelResult {
      // 真实写 SQLite 的逻辑在 main.ts 的 ipcMain.handle wrapper 里 —— 这里只解析视图。
      // 拆解：handler 拿 (sessionId, modelId) → 查 catalog 拿视图 → 返。
      // main.ts 收到此 envelope 返包前会先调 SessionRepository.setActiveModel。
      const view = params.modelId ? findInCatalog(params.modelId) : null;
      return {
        sessionId: params.sessionId,
        modelId: params.modelId,
        model: view ? catalogToView(view) : null,
      };
    },

    async testValidity(params: ModelsTestValidityParams): Promise<ModelsTestValidityResult> {
      const startMs = Date.now();
      // §Models-rescue：构造一个临时 ProviderConfig（不复用 catalog —— 用户填的
      //   可能是还没保存的新配置）。baseUrl 缺省 → https://api.openai.com/v1。
      const baseUrl =
        typeof params.baseUrl === 'string' && params.baseUrl.trim().length > 0
          ? params.baseUrl.trim()
          : 'https://api.openai.com/v1';
      const now = new Date().toISOString() as IsoTimestamp;
      const cfg: ProviderConfig = {
        id: asProviderId('validity-probe'),
        kind: 'openai_compatible',
        baseUrl,
        apiKey: params.apiKey,
        // §Effort：探活时带上档位 —— 让探活请求体与真实请求体形状一致
        //   （服务端若不支持该档位，探活阶段就能报错，而不是等真发消息时才 400）。
        ...(params.effort ? { effort: params.effort } : {}),
        enabled: true,
        createdAt: now,
        updatedAt: now,
      };
      const provider = new OpenAiCompatibleProvider({ config: cfg, modelId: params.model });

      // §Models-rescue：用 AbortController 实现超时；默认 8s（足够大多数 openai 兼容
      //   provider 完成首 token；超过则视为不可达）。
      const timeoutMs = params.timeoutMs ?? 8000;
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(new Error('validity probe timeout')), timeoutMs);

      // §Models-rescue：构造最简 LlmRequest。meta 必填（orchestrator 端必查），填
      //   占位 sessionId / runId / purpose='validity-probe'；attempt=1。
      //   maxOutputTokens=1：让模型只回一个 token 即可（成本 + 延迟都最小）。
      //   注意：meta.sessionId 必须可被 brand（duck-type cast → as）。
      const probeReq: LlmRequest = {
        role: 'executor',
        messages: [{ role: 'user', content: params.prompt ?? 'hi' }],
        maxOutputTokens: asTokenCount(1),
        temperature: 0,
        ...(ac.signal ? { signal: ac.signal } : {}),
        meta: {
          sessionId: 'validity-probe-session' as SessionId,
          runId: asRunId('validity-probe-run'),
          purpose: 'validity-probe',
          attempt: 1,
        },
      };

      let sampleText = '';
      let finishReason: string | null = null;
      let httpStatus: number | undefined;
      let providerMessage: string | undefined;

      try {
        for await (const chunk of provider.chatStream(probeReq)) {
          if (chunk.type === 'text_delta' && typeof chunk.text === 'string') {
            if (sampleText.length < 200) sampleText += chunk.text;
          } else if (chunk.type === 'finish') {
            finishReason = chunk.finishReason;
            if (typeof chunk.httpStatus === 'number') httpStatus = chunk.httpStatus;
            if (typeof chunk.providerMessage === 'string') providerMessage = chunk.providerMessage;
            // 拿到 finish chunk 就 break —— 不再消费后续 usage chunk（probe 不需要 usage）
            break;
          }
        }
      } catch (e) {
        const msg = (e as Error)?.message ?? String(e);
        const isTimeout = /timeout/i.test(msg) || ac.signal.aborted;
        clearTimeout(timer);
        return {
          ok: false,
          latencyMs: Date.now() - startMs,
          errorCode: isTimeout ? 'timeout' : 'network',
          ...(isTimeout
            ? { errorMessage: '连接超时（8s）' }
            : { errorMessage: `网络错误：${msg}` }),
        };
      }
      clearTimeout(timer);

      // §Models-rescue：finish chunk 内 finishReason = 'error' + httpStatus → 4xx/5xx 失败
      if (finishReason === 'error' && typeof httpStatus === 'number') {
        const code = classifyHttpStatusToErrorCode(httpStatus);
        return {
          ok: false,
          latencyMs: Date.now() - startMs,
          errorCode: code,
          httpStatus,
          ...(providerMessage ? { providerMessage } : {}),
          errorMessage: buildHttpErrorMessage(httpStatus, code, providerMessage),
        };
      }

      // §Models-rescue：成功。sampleResponse 截前 200 字符；finishReason 任意非 error 值
      //   （'stop' / 'length' / 'tool_calls' 等）都算成功 —— 说明 provider 真的调通了
      //   而且 chat 端点接收 + 处理了请求。
      return {
        ok: true,
        latencyMs: Date.now() - startMs,
        sampleResponse: sampleText.slice(0, 200),
      };
    },

    resolveModelForSession(sessionId: SessionId): ModelCatalogEntry | null {
      const cfg = catalog();
      // 优先级：session.activeModelId → catalog.activeModelId → null
      const sessionBound = deps.getSessionActiveModelId(sessionId);
      const targetId = sessionBound ?? cfg.activeModelId;
      if (!targetId) return null;
      return cfg.models.find((m) => m.id === targetId) ?? null;
    },

    getSessionActiveModel(params: { sessionId: SessionId }): {
      sessionId: SessionId;
      modelId: string | null;
      model: ModelCardView | null;
      source: 'session' | 'catalog-default' | 'none';
    } {
      const cfg = catalog();
      const sessionBound = deps.getSessionActiveModelId(params.sessionId);
      if (sessionBound) {
        const card = cfg.models.find((m) => m.id === sessionBound);
        if (card) {
          return {
            sessionId: params.sessionId,
            modelId: sessionBound,
            model: catalogToView(card),
            source: 'session',
          };
        }
      }
      if (cfg.activeModelId) {
        const card = cfg.models.find((m) => m.id === cfg.activeModelId);
        if (card) {
          return {
            sessionId: params.sessionId,
            modelId: cfg.activeModelId,
            model: catalogToView(card),
            source: 'catalog-default',
          };
        }
      }
      return {
        sessionId: params.sessionId,
        modelId: null,
        model: null,
        source: 'none',
      };
    },
  };
}

// re-export：让 desktop/main.ts 用同一份构造（toProviderConfig 给 llm-bridge 用）
export { catalogToView, toProviderConfig };

// ─── testValidity 内部 helper ────────────────────────────────────────────

/**
 * §Models-rescue：把 http 状态码映射成 ModelsTestValidityResult.errorCode。
 *   与 OpenAiCompatibleProvider.classifyHttpError 同型（4xx/5xx 全部映射成 'error'
 *   finishReason），但这里再细化一层，给 UI 区分「鉴权失败 / 速率限制 / 请求错 / 服务端错」。
 */
function classifyHttpStatusToErrorCode(
  status: number,
): 'auth' | 'rate_limit' | 'bad_request' | 'server' {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limit';
  if (status === 400 || status === 404 || status === 422) return 'bad_request';
  return 'server';
}

/**
 * §Models-rescue：根据 http 状态码 + errorCode + providerMessage 拼一段中文错误描述。
 *   - 优先用 providerMessage（来自 OpenAI `error.message`，通常是英文且更精确）
 *   - 否则根据 code 拼中文
 */
function buildHttpErrorMessage(
  status: number,
  code: 'auth' | 'rate_limit' | 'bad_request' | 'server',
  providerMessage?: string,
): string {
  // §Models-rescue：ui 上如果 providerMessage 是英文且过长，截前 200 字符
  const pm =
    providerMessage && providerMessage.length > 200
      ? `${providerMessage.slice(0, 200)}…`
      : providerMessage;
  if (pm) {
    return `[HTTP ${status}] ${pm}`;
  }
  switch (code) {
    case 'auth':
      return `鉴权失败（HTTP ${status}）：apiKey 无效或被拒绝，请检查密钥`;
    case 'rate_limit':
      return `速率超限（HTTP ${status}）：模型端当前流量过大，稍后再试`;
    case 'bad_request':
      return `请求格式错误（HTTP ${status}）：可能是 model 名称拼错，或 baseUrl 不支持该端点`;
    default:
      return `服务端异常（HTTP ${status}）：模型端暂时不可用`;
  }
}
