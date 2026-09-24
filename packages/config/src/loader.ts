import { existsSync, readFileSync } from 'node:fs';
import {
  type AppConfig,
  ConfigInvalidError,
  DEFAULT_CONFIG,
  err,
  ok,
  type Result,
} from '@shanhai/contracts';
import { AppConfigSchema } from './schema.ts';

export type ConfigLayer = 'builtin' | 'global' | 'project' | 'session';

export interface LoadedLayer<T> {
  layer: ConfigLayer;
  exists: boolean;
  config: Partial<T>;
  source: string | null;
}

function deepMerge<T>(base: T, override: Partial<T>): T {
  if (override === null || typeof override !== 'object')
    return override === undefined ? base : (override as T);
  if (Array.isArray(base) || Array.isArray(override)) return override as T;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(override as Record<string, unknown>)) {
    if (v === undefined) continue;
    const existing = out[k];
    if (
      existing &&
      typeof existing === 'object' &&
      !Array.isArray(existing) &&
      typeof v === 'object' &&
      v !== null &&
      !Array.isArray(v)
    ) {
      out[k] = deepMerge(existing as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out as T;
}

export function parseLayer(filePath: string): Partial<AppConfig> | null {
  if (!existsSync(filePath)) return null;
  const raw = readFileSync(filePath, 'utf-8');
  if (raw.trim().length === 0) return {};
  try {
    return JSON.parse(raw) as Partial<AppConfig>;
  } catch (e) {
    throw new ConfigInvalidError({
      message: `invalid JSON in ${filePath}`,
      userMessage: '配置文件 JSON 解析失败',
      details: { filePath },
      cause: e,
    });
  }
}

export interface LayerSources {
  builtin?: AppConfig;
  global?: string;
  project?: string;
  session?: string;
}

export function mergeLayers(sources: LayerSources): AppConfig {
  const built = sources.builtin ?? DEFAULT_CONFIG;
  let acc: AppConfig = built;

  if (sources.global) {
    const g = parseLayer(sources.global);
    if (g) acc = deepMerge(acc, g);
  }
  if (sources.project) {
    const p = parseLayer(sources.project);
    if (p) acc = deepMerge(acc, p);
  }
  if (sources.session) {
    const s = parseLayer(sources.session);
    if (s) acc = deepMerge(acc, s);
  }
  return acc;
}

export function validate(input: AppConfigInput): Result<AppConfig> {
  const parsed = AppConfigSchema.safeParse(input);
  if (!parsed.success) {
    return err(
      new ConfigInvalidError({
        message: 'config validation failed',
        userMessage: '配置校验失败',
        details: { issues: parsed.error.issues },
      }),
    );
  }
  return ok(parsed.data as AppConfig);
}

export function loadConfig(sources: LayerSources): Result<AppConfig> {
  const merged = mergeLayers(sources);
  return validate(merged);
}

export type { AppConfig };
export { DEFAULT_CONFIG };
