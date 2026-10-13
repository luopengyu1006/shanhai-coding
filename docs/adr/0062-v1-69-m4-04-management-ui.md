# ADR-0062 — M4-04 MCP 管理 UI 装配全链（v1.69）

## Status

已采纳（Accepted） · 2026-10-13 · v1.69

## Context

[PROGRESS §79](../PROGRESS.md)（v1.69 / M4-04）首次勾选 §19 M4-04「MCP 管理 UI（增删改、状态、重连、工具列表、启用开关）· renderer · M4-01 · 配置持久化并热生效」。

### 起点空白

[ADR-0028](0028-mcp-bridge-core.md) / [ADR-0029](0029-mcp-resources-prompts-and-slash-commands.md) / [ADR-0030](0030-h-line-mcp-resources-prompts-and-slash-commands.md) 把 McpBridge / 三传输 / resources→prompts→slash 全部接真。但 §19 M4-04 卡片所需的 4 件全部空白：

| 组件 | 状态（v1.67 baseline） |
|---|---|
| `McpConfigFile` 持久化层 | ✓ 在 `packages/cli/src/mcp-config.ts`（CLI 子命令用） |
| `shanhai.mcp.*` IPC 通道（renderer ↔ desktop） | ✗ 0 通道 |
| `IpcRouter` 8 handler + envelope types | ✗ |
| `McpBridge` 单例装配（desktop main.ts）+ `attachToRegistry` | ✗ |
| renderer `McpSettingsPanel` | ✗ |

### §3.2 同层规则问题

`McpConfigFile` 持久化层住在 `packages/cli` 但 desktop 不能依赖 cli（§3.2 ALLOWED_DEPS 列表）。renderer 需要 GUI 读写 mcp.json —— 必须迁移持久化层到 plugins 包。

## Decision

### 1. plugins 包拆 `mcp-config.ts` 持久化层（v1.69a）

`packages/cli/src/mcp-config.ts` 整体（`loadMcpConfig / saveMcpConfig / upsertServer / removeServer / findServer / buildServerConfig / describeServer / splitCommand / MCP_CONFIG_VERSION / McpConfigFile`）迁到 `packages/plugins/src/mcp-config.ts`。cli 包改为 re-export 兼容。

新增 3 个 API（v1 desktop 用）：
- `resolveMcpConfigPath(dataDir)` → `<dataDir>/mcp.json`
- `loadMcpConfigAt(dataDir)` / `saveMcpConfigAt(dataDir, cfg)` — 显式 dataDir 参数

CLI 兼容（环境变量 / `~/.shanhai/mcp.json`）：`loadMcpConfig / saveMcpConfig / mcpConfigPath` 旧行为不变。

**§3.2 守门**：cli 包 `dependencies` 已含 `@shanhai/plugins: workspace:*`（v1.19 ADR-0028 加过）；cli `tsconfig.json` references 加 `../plugins`。

新增 14 单元 case（mcp-config.test.ts）。

### 2. contracts 8 IPC envelope + ipc-router handler（v1.69b）

`IpcChannel` union + `IPC_WHITELIST` 同步加 8 通道：
- `shanhai.mcp.list` / `get` / `add` / `update` / `remove` / `setEnabled` / `reconnect` / `tools`

envelope 类型在 `packages/contracts/src/types/ipc.ts` 新增 section（§19 M4-04 / ADR-0062）：
- `McpServerConfigForUi` / `McpServerStatusEntryForUi` / `McpToolForUi`（与 contracts/plugin.ts:McpServerConfig / McpServerStatusEntry / McpToolInfo 字段一一对应；§3.2 跨层不导 storage / plugins 类型）
- 8 个 Params / Result 配对

`McpToolForUi` 不含 `hints` 字段（McpBridge.discoverTools 把 McpToolInfo 转为 ToolManifest 时丢 hints；`ToolManifest` 没 hints 字段）；v1 简化。

`McpListParams` 用 `Record<string, never>` 而非 `{}`（biome `noBannedTypes` 守门）。

`packages/plugins/src/mcp-bridge.ts` 加 2 个 getter：
- `getConnectionByServerId(serverId)` — IPC handler 用
- `listConfigs()` — IPC handler 用

### 3. desktop ipc-router 8 handler（v1.69b）

`IpcRouter` 加 `RouterOptions.mcpBridge?` 字段（向后兼容；未注入时 8 channel 全 E_NOT_READY）。

`private requireMcpBridge()` helper 返回 discriminated union（`{ready: true, bridge, dataDir, cfgFile} | {ready: false, error}`）；8 handler 调用前 narrow `ready.ready` 后取 `bridge / dataDir`（消除 `this.dataDir!` non-null assertion —— ADR-0025 E-2 守门）。

`needPool` 豁免加 8 channel（直读 `dataDir/mcp.json` + `mcpBridge` 单例）。

handler 互转 helper：
- `configToUi(c)` / `statusToUi(e)` — McpBridge 内部类型 → UI envelope 类型（exactOptionalPropertyTypes 守门，optional 字段 undefined 时不写入）
- `uiToConfig(c)` / `connToStatusEntry(conn)` — 反向

`handleMcpAdd` / `handleMcpUpdate` 抽 `connect(IpcRouter.uiToConfig(config))` + `saveMcpConfigAt(ready.dataDir, mcpUpsertServer(ready.cfgFile, cfg))` 共享路径（消 complexity 18 → ≤ 15）。

集成测试 8 通道 + 未绑定 mcpBridge 时 E_NOT_READY / E_BAD_REQUEST 优先级（serverId 必填的 6 通道先返 E_BAD_REQUEST，与既有 task.* / trace.* 通道行为一致）。

### 4. desktop main.ts 装配（v1.69c）

```ts
const { McpBridge, loadMcpConfigAt } = await import('@shanhai/plugins');
const mcpBridge = new McpBridge();
const mcpConfig = loadMcpConfigAt(opts.dataDir);
const mcpEnabled = mcpConfig.servers.filter((s) => s.enabled);
if (mcpEnabled.length > 0) {
  await mcpBridge.connectAll(mcpEnabled);
  mcpBridge.attachToRegistry(runtime.toolRegistry);
}

const ipc = new IpcRouter({
  runtime,
  ...
  mcpBridge,            // §19 M4-04
  dataDir: opts.dataDir, // §19 M4-04 / §19 M3-02 v2
  ...
});
```

启动时 `connectAll(enabled servers)` 把所有 enabled MCP servers 立刻连接（与 §M4-04「配置持久化 + 热生效」要求一致：runtime 起来就有 MCP tools 可用）；disabled servers 留待用户 UI toggle 启用。

### 5. renderer McpSettingsPanel（v1.69d）

`apps/renderer/src/app/mcp-settings-panel.tsx`（NEW ~340 行）：
- `McpSettingsPanel` 主面板 + `McpSettingsHeader` / `McpSettingsList` 拆 helper 控 complexity ≤ 15
- `McpServerRow` + `McpServerRowMeta` / `McpServerRowActions` / `McpServerRowError` / `McpServerRowCmd` / `McpServerRowTools` 5 子 helper
- `AddServerForm` 新增表单（stdio 最小可用集：id / command / args / timeoutMs）
- `StatusLabel` 5 档映射（connecting / connected / error / disabled / reconnecting）

`AppProps` 加 21 optional 字段（12 数据 + 9 回调）：`mcpServers / mcpBusy / mcpError / mcpShowAdd / mcpAddBusy / mcpAddError / mcpExpandedServerId / mcpToolsByServer / mcpToolsBusyByServer / mcpToolsErrorByServer / onRefreshMcp / onOpenMcpAdd / onCancelMcpAdd / onAddMcpServer / onToggleMcpEnabled / onReconnectMcp / onRemoveMcpServer / onToggleMcpExpand / onLoadMcpTools`。

可见性：`onRefreshMcp !== undefined` 时挂（McpSettingsPanel 自己 if (!visible) return null）。未注入时面板不挂（向后兼容旧 caller）。

测试 12 单元 case（mcp-settings-panel.test.tsx 用 `renderToStaticMarkup`）+ 3 集成 case（main.test.tsx `§19 M4-04` describe）。

## Consequences

### 正面

- §19 M4-04 卡片首次勾选（144 → 145 / 192）
- §3.2 跨包分层守门（desktop ↔ plugins 可依赖，cli ↔ desktop 不可依赖）
- §11.7 配置持久化 + 热生效：runtime 启动自动连 enabled servers；UI toggle / remove / add 立即持久化到 `dataDir/mcp.json`
- §11.1 验收口径「增删改、状态、重连、工具列表、启用开关」全部 8 channel 接通
- 6 个 SSR testid + 3 数据属性（`data-server-id` / `data-status` / `data-action` / `data-expanded`）便于 e2e 选择器

### 限制 / v2 留口

- **不实现的范围**（SPEC §19 M4-04 仅要求管理 UI，未列其它）：
  - MCP prompts 管理 UI（属 M4-03 后续）
  - plugin trust UI（属 M4-08）
  - MCP server 全局热生效（runtime 重启才生效 enabled=false→true 的 server 工具发现，runtime 内 setEnabled 已接但是 runtime 进程级）
  - transport 详细 `McpInputTransportDetail` UI（§M5-22 续）
- `McpToolForUi` 不含 `hints`（McpBridge.discoverTools 把 McpToolInfo 转 ToolManifest 时丢 hints；v2 加 hints 需改 McpBridge + ToolManifest 双侧）
- renderToStaticMarkup 测试不能验证 `onClick` 交互；v2 续卡可加 `@testing-library/react` 模拟点击

### §0.1 硬规则守门

- **§0.1 hard rule 2 不引入 SPEC 外依赖**：未加新依赖
- **§0.1 hard rule 4 禁止解释性注释**：所有改动除 1 处 SVG biome-ignore 给工具的指令外，无人类注释
- **§0.1 hard rule 5 严格类型**：narrow 后类型完整；`Record<string, never>` 替代 `{}`
- **§0.1 hard rule 9 不实现 SPEC 外功能**：helper 是消 `!` 的结构性 cleanup，不引其他功能
- **§0.1 hard rule 10 实证生效**：pnpm verify 全绿（biome 0 + typecheck 14 包 0 错 + test 154 文件 / 2245 passed / 0 failed）
- **§3.2 跨包分层守门**：desktop 不能依赖 cli；mcp-config 迁移到 plugins 包（cli re-export）；McpBridge 与 V1 路径无破坏
- **§0.4 显式失败**：handler 全部 catch 路径返 E_INTERNAL（无静默降级）；setEnabled 内部 spawn 错误转 status='error'（§9.5 规则 4 不阻塞内核）

## Verification

### v1.69a（持久化层）

- `pnpm --filter @shanhai/plugins test src/mcp-config.test.ts` → 14 / 14 passed
- `pnpm --filter @shanhai/cli test` → 144 / 144 passed（向后兼容无回归）
- `pnpm typecheck` → 14 workspace 0 错

### v1.69b（IPC envelope + handler）

- `pnpm --filter @shanhai/plugins test src/mcp-stdio-client.test.ts` → 26 / 26 passed（+1 新 case for getConnectionByServerId + listConfigs）
- `pnpm typecheck` → 14 workspace 0 错（contracts envelope types 与 desktop handler 类型对齐）
- `pnpm exec biome ci .` → exit 0

### v1.69c（desktop 装配）

- `pnpm --filter @shanhai/desktop test src/ipc/ipc-router.test.ts` → 69 / 69 passed（+8 MCP 8 channel 测试 case）
- `pnpm verify` → 153 files / 2230 passed / 0 failed（+8 vs v1.69a baseline 2222）

### v1.69d（renderer UI）

- `pnpm --filter renderer test` → mcp-settings-panel.test.tsx 12 / 12 passed + main.test.tsx 29 / 29 passed（含 3 新 MCP 集成 case）
- `pnpm verify` → 154 files / **2245 passed** / 0 failed（+15 vs v1.69c baseline 2230：mcp-settings-panel.test 12 + main.test 3）

### v1.69e（PROGRESS + SPEC 勾选）

- `git diff --stat` → 13 modified + 2 new（ADR-0062 + mcp-config.ts / mcp-config.test.ts）
- §19 M4-04 卡片 `[ ]` → `[x]`

## Related

- [ADR-0028](0028-mcp-bridge-core.md) — H-1 / McpBridge 主类 + StdioMcpClient 自实现
- [ADR-0029](0029-mcp-resources-prompts-and-slash-commands.md) — H-2 / SDK 适配层 + 三传输
- [ADR-0030](0030-h-line-mcp-resources-prompts-and-slash-commands.md) — H-3 / resources / prompts / slash
- [ADR-0025](0025-e-line-codemod-removal-and-lint-cleanup.md) — E-2 改源码消 warning 纪律
- [PROGRESS §78](../PROGRESS.md) — v1.68 卫生卡（lint drift 修复）
- [PROGRESS §79](../PROGRESS.md) — 本卡正式流水
- SPEC v1.69