// SPEC §9.6 / §19 M4-06 — PluginHost API
//   §9.6 PluginHost 注册表：tool / hook / skill / provider / memory backend
//   §9.6 不可访问：process.env 白名单外、secrets、其他插件实例

import type {
  HookHandler,
  HookPoint,
  IsoTimestamp,
  LlmRequest,
  LlmStreamChunk,
  MemoryBackend,
  PluginHost,
  PluginServices,
  SkillDefinition,
  ToolManifest,
} from '@shanhai/contracts';
import type { HookRegistry } from './hook-registry.ts';

// ─── 1. PluginHost 实现 ────────────────────────────
export interface DefaultPluginHostOptions {
  hookRegistry: HookRegistry;
  services: PluginServices;
  hostVersion: string;
  config?: Record<string, unknown>;
}

export class DefaultPluginHost implements PluginHost {
  private readonly hookRegistry: HookRegistry;
  private readonly services: PluginServices;
  readonly hostVersion: string;
  private readonly config: Record<string, unknown>;
  private readonly registeredTools: Array<{ source: string; tool: unknown }> = [];
  private readonly registeredSkills: Array<{ source: string; skill: SkillDefinition }> = [];
  private readonly registeredProviders: Array<{ source: string; provider: unknown }> = [];
  private readonly registeredBackends: Array<{ source: string; backend: MemoryBackend }> = [];

  constructor(opts: DefaultPluginHostOptions) {
    this.hookRegistry = opts.hookRegistry;
    this.services = opts.services;
    this.hostVersion = opts.hostVersion;
    this.config = opts.config ?? {};
  }

  registerTool(
    tool: ToolManifest & {
      origin: 'plugin';
      execute: (input: unknown, ctx: unknown) => Promise<unknown>;
    },
  ): void {
    this.registeredTools.push({ source: 'plugin', tool });
    this.services.logger.info(`plugin registered tool: ${tool.name}`);
  }

  registerHook<K extends HookPoint>(point: K, fn: HookHandler<K>): void {
    this.hookRegistry.register(point, fn, {
      id: `plugin:${point}:${this.registeredHooks()}`,
      source: 'plugin',
      priority: 0,
    });
  }

  registerSkill(skill: SkillDefinition): void {
    this.registeredSkills.push({ source: skill.origin, skill });
    this.services.logger.info(`plugin registered skill: ${skill.name}`);
  }

  registerProvider(provider: {
    id: string;
    name: string;
    chat(req: LlmRequest): AsyncIterable<LlmStreamChunk>;
  }): void {
    this.registeredProviders.push({ source: 'plugin', provider });
    this.services.logger.info(`plugin registered provider: ${provider.id}`);
  }

  registerMemoryBackend(backend: MemoryBackend): void {
    this.registeredBackends.push({ source: 'plugin', backend });
    this.services.logger.info(`plugin registered memory backend: ${backend.name}`);
  }

  getConfig(): Readonly<Record<string, unknown>> {
    return Object.freeze({ ...this.config });
  }

  getServices(): Readonly<PluginServices> {
    return this.services;
  }

  // 内部 API：列出注册条目
  tools(): readonly unknown[] {
    return this.registeredTools.map((t) => t.tool);
  }

  skills(): readonly SkillDefinition[] {
    return this.registeredSkills.map((s) => s.skill);
  }

  providers(): readonly unknown[] {
    return this.registeredProviders.map((p) => p.provider);
  }

  backends(): readonly MemoryBackend[] {
    return this.registeredBackends.map((b) => b.backend);
  }

  private registeredHooks(): number {
    return this.hookRegistry.list().length;
  }
}

// ─── 2. 进程启动时间记录（用于 hooks）───────────────
export const HOST_STARTED_AT: IsoTimestamp = new Date().toISOString() as IsoTimestamp;

// ─── 3. 工厂 ────────────────────────────────────────
export function createPluginHost(opts: DefaultPluginHostOptions): DefaultPluginHost {
  return new DefaultPluginHost(opts);
}
