// SPEC §19 M5+ / v1.92+ — Models 域 IPC envelope 类型
//   §0.1 硬规则 9：仅作类型 + 入参 / 出参契约；实现放 packages/desktop/src/ipc/
//   §3.2 跨层：renderer 端通过 IpcChannel + envelope 走 IPC，不直连 storage / plugins

import type { IsoTimestamp, SessionId, TokenCount } from './ids.ts';

/** 渲染层可见的模型类型：v1 仅 openai；v2 扩 anthropic / gemini / ollama */
export type ModelType = 'openai' | 'anthropic' | 'gemini' | 'ollama';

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
