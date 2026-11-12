// SPEC §19 M5+ / v1.92+ — Models 域 IPC envelope 类型
//   §0.1 硬规则 9：仅作类型 + 入参 / 出参契约；实现放 packages/desktop/src/ipc/
//   §3.2 跨层：renderer 端通过 IpcChannel + envelope 走 IPC，不直连 storage / plugins

import type { IsoTimestamp, SessionId, TokenCount } from './ids.ts';

/** 渲染层可见的模型类型：v1 仅 openai；v2 扩 anthropic / gemini / ollama */
export type ModelType = 'openai' | 'anthropic' | 'gemini' | 'ollama';

/**
 * §Effort：模型思考深度档位。
 *
 *   协议来源（MiniMax / OpenAI 兼容）：请求体顶层 `reasoning_effort: 'max'`，
 *   档位越高思考越充分；**省略时服务端按 max 档位处理**（与本项目「留空 = 不注入」
 *   的默认行为一致 —— 不注入 reasoning_effort，服务端用自身默认档）。
 *
 *   字段名依据（2026-11 实测 api.minimax.cn / MiniMax-M3.1-Flash）：
 *     `reasoning_effort` 被服务端校验（非法档位返 400）且**真实生效**；
 *     `output_config` 被服务端静默忽略（非法档位仍返 200，深度不生效）→ 不可用。
 *
 *   注意：`none` **不是**合法档位 —— 服务端对 `effort: "none"` 与
 *   `thinking: { type: "disabled" }` 一律返回 400（深度思考不支持关闭）。
 *   因此本类型刻意不含 'none'，UI 也不提供「关闭思考」选项。
 */
export type ModelEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** 所有合法 effort 档位（UI 芯片 + 落盘校验共用同一份来源）。 */
export const MODEL_EFFORT_VALUES: readonly ModelEffort[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

/** 类型守卫：不可信输入（IPC params / models.json）→ 合法档位判定。 */
export function isModelEffort(value: unknown): value is ModelEffort {
  return typeof value === 'string' && (MODEL_EFFORT_VALUES as readonly string[]).includes(value);
}

/** 单条模型卡（与 plugins/models-config.ts ModelCatalogEntry 字段一一对应；renderer 端不 brand） */
export interface ModelCardView {
  id: string;
  displayName: string;
  modelType: ModelType;
  /** provider 侧 model 名称（如 'gpt-4o-mini'） */
  model: string;
  /** v1 明文；UI 脱敏展示。v2 接 safeStorage 后此字段仍可能为空（密文只存后端）。 */
  apiKey: string;
  baseUrl: string | null;
  /** 与右栏顶部 contextWindowTokens 关联 —— UI 直接拿此值显示。 */
  maxContext: TokenCount;
  /**
   * §Effort：思考深度档位；null = 未设置（请求体不带 reasoning_effort，
   * 服务端按自身默认档处理 —— 与本项目既有行为完全一致）。
   */
  effort: ModelEffort | null;
  /**
   * §llm-resilience P3：备用模型链（catalog id 列表，按顺序降级）。
   *   空数组 = 不降级（与改造前行为一致）。
   */
  fallbackModelIds: string[];
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

/** shanhai.models.list result */
export interface ModelsListResult {
  models: ModelCardView[];
  /** 新建 session 时的默认模型；null = 无默认。 */
  activeModelId: string | null;
}

/** shanhai.models.add params：Omit id / createdAt / updatedAt */
export interface ModelsAddParams {
  displayName: string;
  modelType?: ModelType;
  model: string;
  apiKey: string;
  baseUrl?: string | null;
  maxContext: TokenCount;
  /** §Effort：思考深度档位；缺省 / null = 不设置（不注入 reasoning_effort）。 */
  effort?: ModelEffort | null;
  /** §llm-resilience P3：备用模型链（catalog id）；缺省 / [] = 不降级。 */
  fallbackModelIds?: string[];
}

/** shanhai.models.add result：完整模型卡（含自动分配的 id） */
export interface ModelsAddResult {
  model: ModelCardView;
}

/** shanhai.models.update params：id 必填，patch 其余字段 */
export interface ModelsUpdateParams {
  id: string;
  displayName?: string;
  modelType?: ModelType;
  model?: string;
  apiKey?: string;
  baseUrl?: string | null;
  maxContext?: TokenCount;
  /** §Effort：思考深度档位；null = 清空（回到「不注入 reasoning_effort」）。 */
  effort?: ModelEffort | null;
  /** §llm-resilience P3：备用模型链；undefined = 保留原值，[] = 清空。 */
  fallbackModelIds?: string[];
}

/** shanhai.models.update result */
export interface ModelsUpdateResult {
  model: ModelCardView;
}

/** shanhai.models.remove params */
export interface ModelsRemoveParams {
  id: string;
}

/** shanhai.models.remove result */
export interface ModelsRemoveResult {
  removedId: string;
  /** 删除前是默认 → 现已置 null（UI 需重新选默认） */
  wasDefault: boolean;
}

/** shanhai.models.setDefault params */
export interface ModelsSetDefaultParams {
  id: string | null; // null = 清空默认
}

/** shanhai.models.setDefault result */
export interface ModelsSetDefaultResult {
  activeModelId: string | null;
}

/** shanhai.session.setActiveModel params */
export interface SessionSetActiveModelParams {
  sessionId: SessionId;
  modelId: string | null; // null = 清空（回退到 models.json.activeModelId 兜底）
}

/** shanhai.session.setActiveModel result */
export interface SessionSetActiveModelResult {
  sessionId: SessionId;
  modelId: string | null;
  /** 该 modelId 对应的完整模型卡（便于 renderer 立即刷新 maxContext / displayName）。
   *  modelId === null 时为 null。 */
  model: ModelCardView | null;
}

/** shanhai.session.getActiveModel params */
export interface SessionGetActiveModelParams {
  sessionId: SessionId;
}

/** shanhai.session.getActiveModel result */
export interface SessionGetActiveModelResult {
  sessionId: SessionId;
  modelId: string | null;
  /** 解析优先级：session.activeModelId → catalog.activeModelId → null。
   *  优先级由 desktop 主进程在 handler 内一次性解析后返给 renderer，避免 renderer
   *  多次拼接 IPC（先 get session，再 get catalog）导致中间态不一致。 */
  model: ModelCardView | null;
  /** 解析路径，用于调试 / 日志。 */
  source: 'session' | 'catalog-default' | 'none';
}

/**
 * shanhai.models.testValidity params：构造一个临时 OpenAI 兼容 provider，
 *   真实地发一次最简 chat 验证（POST /v1/chat/completions，messages=[{role:'user', content:'hi'}]，
 *   maxOutputTokens=1）。不写盘，仅探活。
 *
 *   v1.92+ 新增：用户在「铸·模」表单提交时调用，验证 apiKey / baseUrl / model 三件套。
 *   失败时把 httpStatus / providerMessage 透传回 renderer 用于错误提示。
 */
export interface ModelsTestValidityParams {
  /** 与 add 字段同型；displayName / maxContext 不影响网络可达性，仅用于构造 provider config */
  apiKey: string;
  baseUrl?: string | null;
  model: string;
  modelType?: ModelType;
  /** §Effort：思考深度档位；探活时带上，让探活请求与真实请求体形状一致。 */
  effort?: ModelEffort | null;
  /** 测试 prompt（缺省 'hi'）；用户填写的多 token 文本也用于 stress test。 */
  prompt?: string;
  /** 超时毫秒（缺省 8000）；超时 → ok=false / errorMessage='timeout'。 */
  timeoutMs?: number;
}

/** shanhai.models.testValidity result */
export interface ModelsTestValidityResult {
  ok: boolean;
  /** 总耗时（ms）—— 含发起到首 chunk / finish chunk 到达。 */
  latencyMs: number;
  /** 首段 text_delta 文本（截前 200 字符）—— 用于 UI 显示「模型回声样本」。
   *  成功时透传；失败时缺省。 */
  sampleResponse?: string;
  /** 错误人话。成功时缺省。 */
  errorMessage?: string;
  /** 错误 code：'auth'（401/403）、'rate_limit'（429）、'bad_request'（400）、'server'（5xx）、
   *  'timeout'（超时）、'network'（连接失败 / DNS / etc.）。成功时缺省。 */
  errorCode?: 'auth' | 'rate_limit' | 'bad_request' | 'server' | 'timeout' | 'network';
  /** http 状态码（4xx / 5xx 时透传；timeout / network 时缺省）。 */
  httpStatus?: number;
  /** §models.rescue：provider 端 raw error message（来自 OpenAI `error.message` 字段）。
   *  成功时缺省。 */
  providerMessage?: string;
}
