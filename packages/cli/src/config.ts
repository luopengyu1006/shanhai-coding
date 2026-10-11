// G-1 / ADR-0027 + M5-19：~/.shanhai/config.json 持久化层
//   设计要点：
//   1) 路径约定：默认放 $HOME/.shanhai/config.json；环境变量 SHANHAI_CONFIG_PATH 可覆盖
//   2) 多 profile 支持（activeProfile + profiles 字典），便于切换 provider / 模型
//   3) provider type：openai_compatible（覆盖 OpenAI / LM Studio / Ollama OpenAI compat / 其他 OpenAI 协议端点）/ mock
//   4) env 变量永远覆盖 config：OPENAI_API_KEY / OPENAI_BASE_URL / OPENAI_MODEL / SHANHAI_PROFILE
//      （与 §17.1 "CLI 行为以 SHANHAI_* env 为权威" 思路一致）
//   5) config init 写入时 prompt 用户输入 API key；config show 时脱敏输出
//   6) M5-19：profile 可选 dailyCostUsdCap / monthlyCostUsdCap（§19 M5-19 + §16.2）；
//      env SHANHAI_DAILY_CAP_USD / SHANHAI_MONTHLY_CAP_USD 覆盖优先级与其它 env 同型
//   7) M3 schema 升级留 SERVER-AUTOMATION 通道：把 caps 字段加 ProfileConfig 是 v1.45 → 1

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const CONFIG_VERSION = 1 as const;

export type ProviderKind = 'openai_compatible' | 'mock';

// ─── M5-19：USD cap 字段类型 ─────────────────────────
//   null 表示不限制（不发起 cap 决策）
//   0   表示「立即封禁」（任何 run 都会被拒；调试用）
//   >0  表示真实美元数；Orchestrator 比较 used >= cap 拒 run（§16.2 / §17.2）
type UsdAmount = number | null;

export interface ProfileConfig {
  provider: ProviderKind;
  baseUrl: string;
  apiKey: string | null;
  model: string;
  // 可选：覆盖 dataDir（默认 ~/.shanhai）
  dataDir?: string | null;
  // M5-19（§16.2 / §19 M5-19 全局费用熔断）：profile 级别 USD cap
  dailyCostUsdCap?: UsdAmount;
  monthlyCostUsdCap?: UsdAmount;
}

export interface ShanhaiConfig {
  version: typeof CONFIG_VERSION;
  activeProfile: string;
  profiles: Record<string, ProfileConfig>;
}

export const DEFAULT_PROFILE_NAME = 'default' as const;

export function defaultProfile(): ProfileConfig {
  return {
    provider: 'mock',
    baseUrl: 'https://api.openai.com',
    apiKey: null,
    model: 'gpt-4o-mini',
    dataDir: null,
  };
}

export function defaultConfig(): ShanhaiConfig {
  return {
    version: CONFIG_VERSION,
    activeProfile: DEFAULT_PROFILE_NAME,
    profiles: {
      [DEFAULT_PROFILE_NAME]: defaultProfile(),
    },
  };
}

export function configPath(): string {
  const override = process.env['SHANHAI_CONFIG_PATH'];
  if (override !== undefined && override.length > 0) {
    return isAbsolute(override) ? override : resolve(process.cwd(), override);
  }
  return join(homedir(), '.shanhai', 'config.json');
}

export function loadConfig(): ShanhaiConfig {
  const path = configPath();
  if (!existsSync(path)) return defaultConfig();
  try {
    const raw = readFileSync(path, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<ShanhaiConfig>;
    return normalizeConfig(parsed);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`failed to load config at ${path}: ${msg}`);
  }
}

export function saveConfig(config: ShanhaiConfig): void {
  const path = configPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
}

export function resolveEffectiveProfile(
  config: ShanhaiConfig,
  overrides: { profile?: string | null } = {},
): {
  profileName: string;
  profile: ProfileConfig;
  source: 'env' | 'config-active' | 'config-default';
} {
  const profileName =
    overrides.profile ??
    process.env['SHANHAI_PROFILE'] ??
    config.activeProfile ??
    DEFAULT_PROFILE_NAME;
  const profile = config.profiles[profileName];
  if (profile !== undefined) {
    return {
      profileName,
      profile,
      source: profileName === config.activeProfile ? 'config-active' : 'env',
    };
  }
  // profile 不存在：回落到 default
  const fallback = config.profiles[DEFAULT_PROFILE_NAME];
  if (fallback !== undefined) {
    return { profileName: DEFAULT_PROFILE_NAME, profile: fallback, source: 'config-default' };
  }
  return { profileName, profile: defaultProfile(), source: 'config-default' };
}

// env 永远覆盖 config
export function mergeEnvOverrides(profile: ProfileConfig): ProfileConfig {
  const apiKey = process.env['OPENAI_API_KEY'];
  const baseUrl = process.env['OPENAI_BASE_URL'];
  const model = process.env['OPENAI_MODEL'];
  // M5-19：cap 也走 env 覆盖；`unset` 走 profile，`0 / 正数 / NaN / 字符串`走 normalizeUsdCap
  const dailyEnv = readUsdEnv('SHANHAI_DAILY_CAP_USD');
  const monthlyEnv = readUsdEnv('SHANHAI_MONTHLY_CAP_USD');
  return {
    ...profile,
    ...(apiKey !== undefined && apiKey.length > 0 ? { apiKey } : {}),
    ...(baseUrl !== undefined && baseUrl.length > 0 ? { baseUrl } : {}),
    ...(model !== undefined && model.length > 0 ? { model } : {}),
    ...(dailyEnv !== undefined ? { dailyCostUsdCap: dailyEnv } : {}),
    ...(monthlyEnv !== undefined ? { monthlyCostUsdCap: monthlyEnv } : {}),
  };
}

// M5-19 helper：从 env 读 USD cap
//   * unset → undefined（向 profile 回退）
//   * 空字符串 → undefined（向 profile 回退；与 mergeEnvOverrides 其它字段同型）
//   * 合法非负数（含 0）→ 该数字
//   * 负数 → 0
//   * 非法（"abc" / NaN 等）→ null（不限制；§0.4 兜底语义）
function readUsdEnv(name: string): number | null | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.length === 0) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  if (n < 0) return 0;
  return n;
}

// M5-19 helper：从合并后的 profile 解析出最终 cap 值
//   * 0 → 0（立即封禁，§16.2 调试用）
//   * null / undefined → null（不限制；与 env unset 语义一致）
//   * >0 → 该数字（接给 GlobalCostCap）
export function resolveProfileCostCaps(profile: ProfileConfig): {
  dailyCostUsdCap: number | null;
  monthlyCostUsdCap: number | null;
} {
  return {
    dailyCostUsdCap: profile.dailyCostUsdCap === undefined ? null : profile.dailyCostUsdCap,
    monthlyCostUsdCap: profile.monthlyCostUsdCap === undefined ? null : profile.monthlyCostUsdCap,
  };
}

export function setActiveProfile(config: ShanhaiConfig, name: string): ShanhaiConfig {
  if (!(name in config.profiles)) {
    throw new Error(`profile "${name}" does not exist`);
  }
  return { ...config, activeProfile: name };
}

export function upsertProfile(
  config: ShanhaiConfig,
  name: string,
  profile: ProfileConfig,
): ShanhaiConfig {
  return { ...config, profiles: { ...config.profiles, [name]: profile } };
}

// 简单校验：合并未知字段丢弃，缺字段补默认
function normalizeConfig(input: Partial<ShanhaiConfig>): ShanhaiConfig {
  if (typeof input !== 'object' || input === null) return defaultConfig();
  const profiles: Record<string, ProfileConfig> = {};
  if (typeof input.profiles === 'object' && input.profiles !== null) {
    for (const [name, raw] of Object.entries(input.profiles)) {
      profiles[name] = normalizeProfile(raw);
    }
  }
  if (Object.keys(profiles).length === 0) {
    profiles[DEFAULT_PROFILE_NAME] = defaultProfile();
  }
  const activeProfile =
    typeof input.activeProfile === 'string' && input.activeProfile in profiles
      ? input.activeProfile
      : DEFAULT_PROFILE_NAME;
  return { version: CONFIG_VERSION, activeProfile, profiles };
}

function normalizeProfile(input: unknown): ProfileConfig {
  if (typeof input !== 'object' || input === null) return defaultProfile();
  const obj = input as Partial<ProfileConfig>;
  const provider: ProviderKind = obj.provider === 'mock' ? 'mock' : 'openai_compatible';
  const baseUrl =
    typeof obj.baseUrl === 'string' && obj.baseUrl.length > 0
      ? obj.baseUrl
      : 'https://api.openai.com';
  const apiKey = typeof obj.apiKey === 'string' && obj.apiKey.length > 0 ? obj.apiKey : null;
  const model = typeof obj.model === 'string' && obj.model.length > 0 ? obj.model : 'gpt-4o-mini';
  const dataDir = typeof obj.dataDir === 'string' && obj.dataDir.length > 0 ? obj.dataDir : null;
  // M5-19：cap 字段严格校验（非数字/null → 不限制）；负数视为 0（立即封禁）；
  //   非有限数（NaN/Infinity）按 §0.4 视为无效 → 不限制（与 §16.2 fallback 保守语义）
  const dailyCostUsdCap = normalizeUsdCap(obj.dailyCostUsdCap);
  const monthlyCostUsdCap = normalizeUsdCap(obj.monthlyCostUsdCap);
  return {
    provider,
    baseUrl,
    apiKey,
    model,
    dataDir,
    ...(dailyCostUsdCap === null ? {} : { dailyCostUsdCap }),
    ...(monthlyCostUsdCap === null ? {} : { monthlyCostUsdCap }),
  };
}

// M5-19 helper：接受 JSON 解析后的任意输入，归一为 number | null
//   * undefined / null → null（不限制）
//   * 合法正数（含 0）→ 该数字
//   * 负数 → 0（立即封禁）
//   * 非法（string / NaN / Infinity）→ null（保守 §0.4 兜底）
function normalizeUsdCap(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'number') return null;
  if (!Number.isFinite(raw)) return null;
  if (raw < 0) return 0;
  return raw;
}

// 脱敏输出 API key（保留最后 4 字符）
export function redactApiKey(apiKey: string | null): string {
  if (apiKey === null || apiKey.length === 0) return '(none)';
  if (apiKey.length <= 4) return '****';
  return `****${apiKey.slice(-4)}`;
}
