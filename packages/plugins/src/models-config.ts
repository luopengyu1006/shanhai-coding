// SPEC §19 M5+（v1.92+）— 模型 catalog 持久化模块
//   设计要点（与 mcp-config.ts 同型）：
//     1) 路径约定：默认放 <userData>/models.json；环境变量 SHANHAI_MODELS_CONFIG_PATH 可覆盖
//     2) 数据形态：{ version, activeModelId, models: ModelCatalogEntry[] }
//     3) 写盘用 atomic 风格：先写 tmp 再 rename —— Windows rename 易 EPERM，简单覆盖（§9.5 规则 4 同型）
//     4) normalize 严格：未知字段丢弃，缺字段补默认；v2 schema 升级留 SERVER-AUTOMATION 通道
//
// 与 shanhai config（~/.shanhai/config.json）的边界：
//   - models.json 存「用户级 LLM 模型卡」（apiKey / maxContext / baseUrl），所有项目共享
//   - ~/.shanhai/config.json 保留作 CLI legacy 兼容 / boot 期 env-override 兜底
//   - session 级 active 模型绑定存 SQLite session.active_model_id（按 session 隔离）
//   - 三者优先级：session.active_model_id > models.json.activeModelId > env OPENAI_API_KEY

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isModelEffort, type ModelEffort } from '@shanhai/contracts';

export const MODELS_CONFIG_VERSION = 1 as const;

/** 当前 v1 支持的 modelType；后续可扩 anthropic / gemini / ollama，UI 同步放开。 */
export type ModelType = 'openai' | 'anthropic' | 'gemini' | 'ollama';

export interface ModelCatalogEntry {
  id: string;
  displayName: string;
  modelType: ModelType;
  /** provider 侧的 model 名称（如 'gpt-4o-mini'）。 */
  model: string;
  /** v1 明文存盘；v2 接 safeStorage 加密。 */
  apiKey: string;
  /** OpenAI 兼容端点 baseUrl。openai 时默认 https://api.openai.com/v1。 */
  baseUrl?: string;
  /** 模型上下文窗口 token 上限 —— 与右栏顶部 contextWindowTokens 直接关联。 */
  maxContext: number;
  /**
   * §Effort：思考深度档位（请求体 `reasoning_effort`）。
   *   缺省 / undefined = 不设置 —— 请求体不带 reasoning_effort，行为与既有链路完全一致。
   */
  effort?: ModelEffort;
  /**
   * §llm-resilience P3：同一次请求内的备用模型链（catalog id 列表，按顺序尝试）。
   *   语义：主卡**建连阶段失败且尚未产出任何内容**时，适配器按此链切到下一张卡；
   *   已经出字后绝不切换（否则用户会看到两段不同的回答。
   *   缺省 / 空数组 = 不降级（与改造前一致）。
   */
  fallbackModelIds?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ModelsConfigFile {
  version: typeof MODELS_CONFIG_VERSION;
  /** 新建 session 时的默认模型；null = 无默认（让 caller 走 env 兜底）。 */
  activeModelId: string | null;
  models: ModelCatalogEntry[];
}

// ─── 路径解析 ─────────────────────────────────────
// CLI 兼容：环境变量优先；否则 ~/.shanhai/models.json
export function modelsConfigPath(): string {
  const fromEnv = process.env['SHANHAI_MODELS_CONFIG_PATH'];
  if (fromEnv !== undefined && fromEnv.length > 0) return resolve(fromEnv);
  return join(homedir(), '.shanhai', 'models.json');
}

// §Models-rescue：显式 dataDir 路径解析（desktop / IPC 调用）。
//   与 mcp-config.ts resolveMcpConfigPath 同型 —— 优先于环境变量，保证多 desktop
//   实例 / headless 都拿到唯一路径（<userData>/models.json）。
export function resolveModelsConfigPath(dataDir: string): string {
  return join(dataDir, 'models.json');
}

// ─── 默认（空）配置 ─────────────────────────────────────
export function defaultModelsConfig(): ModelsConfigFile {
  return { version: MODELS_CONFIG_VERSION, activeModelId: null, models: [] };
}

// ─── 读取：不存在 / 解析失败 → 兜底默认 ─────────────────────
// CLI 兼容：环境变量 / ~/.shanhai/models.json
export function loadModelsConfig(): ModelsConfigFile {
  return loadModelsConfigFromPath(modelsConfigPath());
}

// §Models-rescue：显式 dataDir 读取（desktop / IPC 调用）。
export function loadModelsConfigAt(dataDir: string): ModelsConfigFile {
  const path = resolveModelsConfigPath(dataDir);
  return loadModelsConfigFromPath(path);
}

function loadModelsConfigFromPath(path: string): ModelsConfigFile {
  if (!existsSync(path)) return defaultModelsConfig();
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as unknown;
    return normalizeModelsConfig(raw);
  } catch {
    return defaultModelsConfig();
  }
}

// ─── 写入 ─────────────────────────────────────
// CLI 兼容
export function saveModelsConfig(cfg: ModelsConfigFile): void {
  saveModelsConfigAt(modelsConfigPath(), cfg);
}

// §Models-rescue：显式 dataDir 写入（desktop / IPC 调用）。
export function saveModelsConfigAt(dataDir: string, cfg: ModelsConfigFile): void {
  const path = resolveModelsConfigPath(dataDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(cfg, null, 2)}\n`, 'utf-8');
}

// ─── CRUD 辅助 ─────────────────────────────────────
export function findModel(cfg: ModelsConfigFile, id: string): ModelCatalogEntry | undefined {
  return cfg.models.find((m) => m.id === id);
}

/**
 * 从模型 catalog 解析上下文窗口（tokens）。
 *
 *   优先级与 provider 解析一致：session 绑定模型 → catalog.activeModelId。
 *   读不到 / 非法值 → undefined，由调用方决定回退策略
 *   （kernel 缺省回退 DEFAULT_WINDOW_TOKENS = 120000）。
 *
 *   为什么放在这里：models.json 是「用户级模型卡」的唯一事实源，
 *   desktop 与 headless CLI 都要按同一份卡片决定窗口 —— 放在 plugins 层
 *   避免两份实现漂移（CLI 不反向依赖 desktop）。
 */
export function resolveWindowTokensFromCatalog(
  dataDir: string,
  sessionModelId?: string | null,
): number | undefined {
  try {
    const cfg = loadModelsConfigAt(dataDir);
    const targetId = sessionModelId ?? cfg.activeModelId;
    if (!targetId) return undefined;
    const card = cfg.models.find((m) => m.id === targetId);
    const max = card?.maxContext;
    if (typeof max !== 'number' || !Number.isFinite(max) || max < 1000) return undefined;
    return Math.floor(max);
  } catch {
    return undefined;
  }
}

/**
 * 从模型 catalog 解析「当前生效的模型卡」（provider 选型用）。
 *
 *   与 resolveWindowTokensFromCatalog 同源：session 绑定模型优先，
 *   否则用 catalog.activeModelId。没有可用卡片 → null。
 */
export function resolveActiveCatalogEntry(
  dataDir: string,
  sessionModelId?: string | null,
): ModelCatalogEntry | null {
  try {
    const cfg = loadModelsConfigAt(dataDir);
    const targetId = sessionModelId ?? cfg.activeModelId;
    if (!targetId) return null;
    return cfg.models.find((m) => m.id === targetId) ?? null;
  } catch {
    return null;
  }
}

/**
 * §llm-resilience P3：解析「主卡 + 备用卡」的有序链（provider 降级用）。
 *
 *   语义约定：
 *   - 第一项永远是当前生效卡（session 绑定 → catalog.activeModelId）；
 *   - 后续项 = 主卡的 fallbackModelIds，按声明顺序；
 *   - 只返回 **有 apiKey** 的卡（无 key 的卡发不出请求，拿来做备用只会白等一轮）；
 *   - 去重（主卡重复出现在 fallback 里不会导致自己降级自己）；
 *   - 主卡不存在 / 无 key → 返回空数组，由调用方走 echo / 报错兜底。
 */
export function resolveProviderChain(
  dataDir: string,
  sessionModelId?: string | null,
): ModelCatalogEntry[] {
  try {
    const cfg = loadModelsConfigAt(dataDir);
    const targetId = sessionModelId ?? cfg.activeModelId;
    if (!targetId) return [];
    const primary = cfg.models.find((m) => m.id === targetId);
    if (!primary || primary.apiKey.length === 0) return [];
    const chain: ModelCatalogEntry[] = [primary];
    const seen = new Set<string>([primary.id]);
    for (const id of primary.fallbackModelIds ?? []) {
      if (seen.has(id)) continue;
      const card = cfg.models.find((m) => m.id === id);
      if (!card || card.apiKey.length === 0) continue;
      seen.add(card.id);
      chain.push(card);
    }
    return chain;
  } catch {
    return [];
  }
}

/** upsert：id 已存在则覆盖，不存在则 push 末尾。 */
export function upsertModel(cfg: ModelsConfigFile, entry: ModelCatalogEntry): ModelsConfigFile {
  const idx = cfg.models.findIndex((m) => m.id === entry.id);
  const models = [...cfg.models];
  if (idx >= 0) models[idx] = entry;
  else models.push(entry);
  return { version: MODELS_CONFIG_VERSION, activeModelId: cfg.activeModelId, models };
}

/** 删除模型；若被删的是 activeModelId，activeModelId 置 null。 */
export function removeModel(cfg: ModelsConfigFile, id: string): ModelsConfigFile {
  const models = cfg.models.filter((m) => m.id !== id);
  const activeModelId = cfg.activeModelId === id ? null : cfg.activeModelId;
  return { version: MODELS_CONFIG_VERSION, activeModelId, models };
}

/**
 * §Bug-fix v1.92+：原 setActiveModel 在 id 不存在时静默置 null
 *   → renderer UI 表现"未设默认"被误读为"设默认失败"。
 *   现改为：id=非 null 且不在 catalog → 抛错（caller 应先 upsert 再 setActive）。
 *   id=null（清空默认）始终合法。
 */
export function setActiveModel(cfg: ModelsConfigFile, id: string | null): ModelsConfigFile {
  if (id !== null && !cfg.models.some((m) => m.id === id)) {
    throw new Error(`setActiveModel: model id not in catalog: ${id}`);
  }
  return { version: MODELS_CONFIG_VERSION, activeModelId: id, models: cfg.models };
}

// ─── 输入构造（CLI / UI 友好） ─────────────────────────
export interface BuildModelInput {
  id?: string;
  displayName: string;
  modelType?: ModelType;
  model: string;
  apiKey: string;
  baseUrl?: string;
  maxContext: number;
  /** §Effort：思考深度档位；缺省 = 不设置。 */
  effort?: ModelEffort;
  /** §llm-resilience P3：备用模型链（catalog id）。缺省 = 不降级。 */
  fallbackModelIds?: string[];
}

/** 由 caller 给的字段 + 缺省值生成一条 catalog 条目（自动补 id / createdAt / updatedAt）。 */
export function buildModelEntry(
  input: BuildModelInput,
  opts: { id?: string; now?: () => string } = {},
): ModelCatalogEntry {
  const now = opts.now ? opts.now() : new Date().toISOString();
  const id =
    opts.id ?? input.id ?? `m-${now.replace(/[^0-9]/g, '').slice(0, 14)}-${randomSuffix()}`;
  const out: ModelCatalogEntry = {
    id,
    displayName: input.displayName,
    modelType: input.modelType ?? 'openai',
    model: input.model,
    apiKey: input.apiKey,
    maxContext: input.maxContext,
    createdAt: now,
    updatedAt: now,
  };
  if (input.baseUrl !== undefined && input.baseUrl.length > 0) {
    out.baseUrl = input.baseUrl;
  }
  // §Effort：只写合法档位（非法值视为未设置）—— 避免把 'none' 等非法值写到盘上。
  if (input.effort !== undefined && isModelEffort(input.effort)) {
    out.effort = input.effort;
  }
  // §llm-resilience P3：备用链去重 / 去空 / 去自引用（写盘前就洗干净，读侧不再猜）。
  const chain = sanitizeFallbackIds(input.fallbackModelIds, id);
  if (chain.length > 0) out.fallbackModelIds = chain;
  return out;
}

/** 备用链清洗：只留非空字符串、去重、不包含自己。 */
function sanitizeFallbackIds(raw: unknown, selfId?: string): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v !== 'string') continue;
    const id = v.trim();
    if (id.length === 0 || id === selfId) continue;
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

function randomSuffix(): string {
  // §0.1 hard rule 10：不引入 randomBytes（避免在纯 typecheck 环境抛）——
  //   用 crypto.getRandomValues / Math.random 兜底；catalog id 唯一性由 caller 验证。
  try {
    if (typeof globalThis.crypto?.getRandomValues === 'function') {
      const buf = new Uint8Array(4);
      globalThis.crypto.getRandomValues(buf);
      return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch {
    /* fallback */
  }
  return Math.random().toString(36).slice(2, 10);
}

// ─── 校验 + 标准化（不可信 JSON → 合法 ModelsConfigFile） ────────────
function normalizeModelsConfig(raw: unknown): ModelsConfigFile {
  if (typeof raw !== 'object' || raw === null) return defaultModelsConfig();
  const obj = raw as Partial<ModelsConfigFile>;
  const modelsRaw = Array.isArray(obj.models) ? obj.models : [];
  const models: ModelCatalogEntry[] = [];
  for (const m of modelsRaw) {
    const norm = normalizeModelEntry(m);
    if (norm !== null) models.push(norm);
  }
  const activeModelId =
    typeof obj.activeModelId === 'string' && models.some((m) => m.id === obj.activeModelId)
      ? obj.activeModelId
      : null;
  return { version: MODELS_CONFIG_VERSION, activeModelId, models };
}

function normalizeModelEntry(raw: unknown): ModelCatalogEntry | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Partial<ModelCatalogEntry>;
  if (typeof o.id !== 'string' || o.id.length === 0) return null;
  if (typeof o.displayName !== 'string' || o.displayName.length === 0) return null;
  if (typeof o.model !== 'string' || o.model.length === 0) return null;
  if (typeof o.apiKey !== 'string') return null;
  if (typeof o.maxContext !== 'number' || !Number.isFinite(o.maxContext) || o.maxContext <= 0) {
    return null;
  }
  if (typeof o.createdAt !== 'string' || o.createdAt.length === 0) return null;
  if (typeof o.updatedAt !== 'string' || o.updatedAt.length === 0) return null;
  const modelType: ModelType =
    o.modelType === 'anthropic' || o.modelType === 'gemini' || o.modelType === 'ollama'
      ? o.modelType
      : 'openai';
  const out: ModelCatalogEntry = {
    id: o.id,
    displayName: o.displayName,
    modelType,
    model: o.model,
    apiKey: o.apiKey,
    maxContext: Math.floor(o.maxContext),
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
  };
  if (typeof o.baseUrl === 'string' && o.baseUrl.length > 0) {
    out.baseUrl = o.baseUrl;
  }
  // §Effort：不可信 JSON → 只保留合法档位；非法 / 缺失一律视为「未设置」。
  //   （含 'none' —— 服务端对 effort:'none' 返 400，不该透传到请求体。）
  if (isModelEffort(o.effort)) {
    out.effort = o.effort;
  }
  // §llm-resilience P3：备用链同样按「不可信 JSON」处理。
  const chain = sanitizeFallbackIds(o.fallbackModelIds, o.id);
  if (chain.length > 0) out.fallbackModelIds = chain;
  return out;
}

// 脱敏输出 API key（保留最后 4 字符）—— UI 列表 / 日志用
export function redactApiKey(apiKey: string | undefined | null): string {
  if (apiKey === undefined || apiKey === null || apiKey.length === 0) return '(none)';
  if (apiKey.length <= 4) return '****';
  return `****${apiKey.slice(-4)}`;
}

// re-export 路径检查（CLI 诊断用）
export function describeModelsConfig(cfg: ModelsConfigFile): {
  version: number;
  activeModelId: string | null;
  count: number;
  hasDefault: boolean;
} {
  return {
    version: cfg.version,
    activeModelId: cfg.activeModelId,
    count: cfg.models.length,
    hasDefault: cfg.activeModelId !== null,
  };
}

// §0.1 守门：未使用的导入（Linter 检测）
void isAbsolute; // 保留以便后续走绝对路径校验
