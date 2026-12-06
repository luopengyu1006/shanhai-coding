// bili-radar 插件入口 — activate / deactivate（SPEC §9.6 生命周期）
//
//   activate：解析宿主 config → 建存储 → 建 runtime → 注册 4 个工具 → 挂采集 timer
//   deactivate：停 timer → stop runtime（loader.unload 热重载会调用本入口）
//   数据全部落在 <dataDir>/plugins/data/bili-radar/（由宿主 config 注入 dataDir）。
//
//   运行时依赖边界：只 import node:* 与本包模块；@shanhai/contracts 仅 import type
//   （插件部署目录解析不到 workspace node_modules —— 见 store.ts 头注释）。

import type { PluginHost } from '@shanhai/contracts';
import { type BiliRadarRuntime, createBiliRadarRuntime } from './runtime.ts';
import { createNodeStoreFs } from './store.ts';
import { registerBiliRadarTools } from './tools.ts';
import type { BiliRadarPluginConfig } from './types.ts';

const DATA_SUBDIR = 'plugins/data/bili-radar';

// ESM 严格模式下 default export 对象方法的 this 为 undefined —— 生命周期状态用模块级变量持有
let activeRuntime: BiliRadarRuntime | null = null;
let stopTimer: (() => void) | null = null;

export interface BiliRadarPlugin {
  activate(host: PluginHost): Promise<void>;
  deactivate(): Promise<void>;
}

export default {
  async activate(host: PluginHost): Promise<void> {
    const logger = host.getServices().logger;
    const hostConfig = host.getConfig() as Record<string, unknown>;
    const pluginsConfig = (hostConfig['plugins'] as Record<string, unknown> | undefined) ?? {};
    const cfg = pluginsConfig['bili-radar'] as BiliRadarPluginConfig | undefined;

    const dataDir = cfg?.dataDir ?? (hostConfig['dataDir'] as string | undefined);
    if (!dataDir || typeof dataDir !== 'string') {
      throw new Error(
        'bili-radar: config.dataDir is required (mounted by desktop plugin runtime; check plugins/ config)',
      );
    }

    const rootDir =
      dataDir.endsWith('/') || dataDir.endsWith('\\')
        ? `${dataDir}${DATA_SUBDIR}`
        : `${dataDir}/${DATA_SUBDIR}`;
    const runtime: BiliRadarRuntime = createBiliRadarRuntime({
      rootDir,
      storeFs: createNodeStoreFs(),
      config: cfg ?? { dataDir },
      logger: {
        info: (m) => logger.info(`[bili-radar] ${m}`),
        warn: (m) => logger.warn(`[bili-radar] ${m}`),
        error: (m) => logger.error(`[bili-radar] ${m}`),
      },
    });

    registerBiliRadarTools(host, runtime);
    logger.info(
      `[bili-radar] activated: ${runtime.store.listCreators().length} creators, ` +
        `${runtime.store.contentCount()} contents in store`,
    );

    // 采集 timer（config.syncIntervalMinutes <= 0 → 关闭自动采集；缺省 30 分钟）
    const intervalMinutes = cfg?.syncIntervalMinutes ?? 30;
    if (intervalMinutes > 0) {
      const intervalMs = Math.max(intervalMinutes * 60_000, 60_000);
      const timer = setInterval(() => void runtime.tick(), intervalMs);
      timer.unref?.();
      stopTimer = () => clearInterval(timer);
      logger.info(`[bili-radar] sync timer armed: every ${intervalMinutes} min`);
    } else {
      stopTimer = null;
      logger.info(
        '[bili-radar] auto sync disabled (syncIntervalMinutes<=0), manual bili_sync only',
      );
    }

    activeRuntime = runtime;
  },

  async deactivate(): Promise<void> {
    stopTimer?.();
    stopTimer = null;
    activeRuntime?.stop();
    activeRuntime = null;
  },
} satisfies BiliRadarPlugin;
