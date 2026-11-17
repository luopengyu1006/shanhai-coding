// §19 M4-04 / ADR-0062：CLI 兼容 re-export，原实现迁至 @shanhai/plugins（§3.2 desktop 不能依赖 cli）。

export type { BuildServerInput, McpConfigFile } from '@shanhai/plugins';
export {
  BROWSER_SERVER_ID,
  buildServerConfig,
  defaultMcpConfig,
  describeServer,
  ensureBrowserServer,
  findServer,
  loadMcpConfig,
  MCP_CONFIG_VERSION,
  mcpConfigPath,
  removeServer,
  resolveBrowserHostLaunch,
  saveMcpConfig,
  splitCommand,
  upsertServer,
} from '@shanhai/plugins';
