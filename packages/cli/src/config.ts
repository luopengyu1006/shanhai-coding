// G-1 / ADR-0027：~/.shanhai/config.json 持久化层
//   设计要点：
//   1) 路径约定：默认放 $HOME/.shanhai/config.json；环境变量 SHANHAI_CONFIG_PATH 可覆盖
//   2) 多 profile 支持（activeProfile + profiles 字典），便于切换 provider / 模型
//   3) provider type：openai_compatible（覆盖 OpenAI / LM Studio / Ollama OpenAI compat / 其他 OpenAI 协议端点）/ mock
//   4) env 变量永远覆盖 config：OPENAI_API_KEY / OPENAI_BASE_URL / OPENAI_MODEL / SHANHAI_PROFILE
//      （与 §17.1 "CLI 行为以 SHANHAI_* env 为权威" 思路一致）
//   5) config init 写入时 prompt 用户输入 API key；config show 时脱敏输出

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const CONFIG_VERSION = 1 as const;

export type ProviderKind = 'openai_compatible' | 'mock';

export interface ProfileConfig {
  provider: ProviderKind;
  baseUrl: string;
  apiKey: string | null;
  model: string;
  // 可选：覆盖 dataDir（默认 ~/.shanhai）
  dataDir?: string | null;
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
  return {
    ...profile,
    ...(apiKey !== undefined && apiKey.length > 0 ? { apiKey } : {}),
    ...(baseUrl !== undefined && baseUrl.length > 0 ? { baseUrl } : {}),
    ...(model !== undefined && model.length > 0 ? { model } : {}),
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
  return { provider, baseUrl, apiKey, model, dataDir };
}

// 脱敏输出 API key（保留最后 4 字符）
export function redactApiKey(apiKey: string | null): string {
  if (apiKey === null || apiKey.length === 0) return '(none)';
  if (apiKey.length <= 4) return '****';
  return `****${apiKey.slice(-4)}`;
}
