# ADR-0028 · H 线首批：McpBridge stdio 传输真实实现 + ToolRegistry 接线 + `shanhai mcp` 命令组（让 MCP 工具真可用到 Agent）

- 状态：已采纳
- 日期：2026-09-29
- 关联：`SPEC.md` §9.5（MCP 客户端）/ §19 M4-01~03、`docs/PROGRESS.md` §24（§4 stub 列表第 1 项：McpBridge 占位 → 接真）、`packages/plugins/src/{mcp-bridge.ts,mcp-stdio-client.ts,index.ts}`、`packages/plugins/test/mock-mcp-server.mjs`、`packages/plugins/src/mcp-stdio-client.test.ts`、`packages/cli/src/{mcp-config.ts,program.ts}`、`packages/cli/package.json`、`packages/kernel/src/runtime/bootstrap-runtime.ts`、`scripts/check-boundaries.ts`

## 背景

SPEC §19 M4-01~03 + §9.5 早已定义 McpBridge / McpServerConfig / `McpTransportAdapter` / 工具前缀命名规则 / 权限映射 / `resources → artifact`、`prompts → 斜杠命令` 等完整契约。`@shanhai/plugins` 包内 `McpBridge` 已存在，但其内 `StdioMcpAdapter` 是占位实现（`mcp-bridge.ts` 仅保留接口形状，spawn / JSON-RPC / 工具发现全留空）。结果是 `§4 stub 列表` 第 1 项长期挂着：CLI 没法 spawn MCP server、agent 拿不到 `mcp__<serverId>__<tool>` 工具。

E-1 (codemod 拆除) + F-1 (pnpm build emit JS) + F-2 (bootstrapRuntime 真接) + G-1 (`~/.shanhai/config.json` + `session list/show`) 四批收口让 shanhai 真能跑、真日常用。H-1 是把"`§9.5` 三传输"中第一个 (`stdio`) 真接 — `McpBridge.connect(cfg)` 真 spawn child + JSON-RPC 2.0 over stdio 完成 `initialize → notifications/initialized → tools/list → resources/list → prompts/list` 握手；每个 MCP 工具包成 contracts.Tool 注册到 kernel ToolRegistry；并加 `shanhai mcp {list,add,remove,doctor,call}` CLI 子命令组让用户能日常管理 server 配置。

H-2 / H-4 留待后续 — SSE / streamable_http 传输、resources→artifact 完整接入、MCP 管理 UI。

## 备选项

| 方案 | 评估 |
|---|---|
| **(a) 手写 stdio JSON-RPC 子集 + spawn 子进程（自实现 ≤ 400 行）+ `McpBridge.connectAll/attachToRegistry/detachFromRegistry` + `shanhai mcp` 命令组 + 用 mock 脚本做集成测试（本卡采）** | 1) 不依赖 `@modelcontextprotocol/sdk`：保持「依赖白名单」最小面（§3.5 白名单允许 M3 起引入 SDK；本卡更早，先自实现）；2) NDJSON（newline-delimited JSON）帧同步；3) 串行链 `_chain: Promise<unknown>` 保证单流不发响应交错；4) `tools/list → ToolManifest[]` 经 `toManifest` 加 `mcp__<id>__<tool>` 前缀 + `mapPermissionTier`（readOnlyHint→read；destructiveHint 覆盖 readOnlyHint；openWorldHint→network；override 优先）；5) `attachToRegistry(registry)` 把每个 manifest 包成 Tool（validate 接受 object/null；execute 调 `bridge.callTool(serverId, originalName, args)` 并把 result 包成 ToolResult）；6) 启动失败不阻塞内核（§9.5 规则 4） — connect() 自带 try/catch 转 status='error'；7) `shanhai mcp list/add/remove` 走 `~/.shanhai/mcp.json`；`doctor/call` lazy import `@shanhai/plugins` 真连。 |
| (b) 引入 `@modelcontextprotocol/sdk` 直接用 Client + StdioClientTransport | 增 1 个 npm 依赖 + 暴露 SDK 类型到 plugins 包内部接口；依赖白名单 (`§3.5`) 在 M3 之前不允许。**舍弃**：本卡阶段白名单未开；M5-14 / H-2 时可统一评估。 |
| (c) 只补占位 + 在 SPEC 中明确推迟到 H-2 | 用户无法从这次持续推进获益，§4 stub 第 1 项继续挂。**舍弃**：核心是让软件真能用。 |
| (d) 在 runtime bootstrap 内直接 inline McpBridge 调用 | kernel 包不允许依赖 plugins（§3.2 边界规则）。**舍弃**：破坏分层。 |

## 决策

采 **(a)**。设计要点：

### 1. StdioMcpClient：spawn child + JSON-RPC 2.0（自实现）

`packages/plugins/src/mcp-stdio-client.ts`：

```ts
class StdioMcpClient {
  // 协议：NDJSON over stdin/stdout（MCP "2024-11-05"）
  // 握手：initialize → 等响应 → notifications/initialized → tools/list → resources/list → prompts/list
  // 工具调用：tools/call {name, arguments} → result.structuredContent ?? text joined
  // stderr 转发：[mcp:<id>] <line> → process.stderr
  // 子进程退出：_status='error' + reject 所有 pending
}
```

关键实现要点：

- **`_started` 守门**：start() 顶部 `if (this._started) return; this._started = true;`（区分「未启动」与「启动中」）。原版用 `_status='connecting'` 守门造成首次 start() 直接 short-circuit 漏过 initialize — 已修
- **单流互斥**：`private _chain: Promise<unknown> = Promise.resolve();` + `_enqueue(fn) { this._chain = this._chain.then(fn, fn).catch(() => undefined); }` —— 保证请求不交错
- **行缓冲**：`_stdoutBuf` 累加 chunk，`indexOf('\n')` 切片后 `_dispatchLine` 解析 JSON
- **响应 vs notification 分发**：`'id' in msg && typeof msg.id === 'number'` —— 否则为 notification 忽略
- **超时**：每个 `_request` 用 `setTimeout` 设 per-request timer；response 到达时 `clearTimeout(p.timer)` 并从 `_pending` map 移除；超时后 reject + 清队列
- **可注入 spawn**：`StdioSpawnFn = (cmd, args, env) => ChildProcess` —— 测试可传 fake spawn，但本卡用真 spawn（集成测试更有价值）
- **status 状态机**：`disabled`（初始）→ `connecting`（start 中）→ `connected`（握手成功）/ `error`（任意阶段失败）→ `disabled`（stop）

### 2. McpBridge.connectAll / attachToRegistry / detachFromRegistry

`packages/plugins/src/mcp-bridge.ts` 新增：

```ts
async connectAll(configs: readonly McpServerConfig[]): Promise<McpConnection[]>;
attachToRegistry(registry: { register, unregister }): number;   // 注册 → 返 count
detachFromRegistry(registry: { unregister }): number;           // 反注册 → 返 count
private buildTool(manifest, serverId, originalName): Tool<Record<string, unknown>, unknown>;
```

- `toolIndex: Map<manifestName, {serverId, originalName}>` 在 `toManifest` 时同步写入；execute 时回查
- `attachToRegistry` 走 `register(tool, { replace: true })` —— 重复 attach 不抛
- `validate` 接受 object/null，reject Array 与基本类型（语义："MCP 入参必须是 JSON object"；null 由部分 server 允许转空 object）
- `execute` 调 `bridge.callTool(serverId, originalName, input)` 并把结果包成 `ToolResult<unknown>`（成功 → ok; 异常 → error）
- `connectAll` 顺序执行；一个 server 失败不阻塞其他（connect 已自带 try/catch 转 status='error'）

### 3. kernel bootstrapRuntime 接线（§3.2 分层保持）

`packages/kernel/src/runtime/bootstrap-runtime.ts` 新增：

```ts
interface RuntimeBootstrapOptions {
  // … 已有
  onAfterBoot?: (rt: ToolRegistry) => void | Promise<void>;
}
// bootstrapRuntime 内：
//   state = 'ready';
//   if (opts.onAfterBoot) await opts.onAfterBoot(toolRegistry);  // 异常被吞（§9.5 规则 4）
```

**设计意图**：kernel 不依赖 `@shanhai/plugins`（§3.2 边界规则）。由 CLI / desktop 在拿到 `RuntimeHandle` 后自行 `mcpBridge.attachToRegistry(rt.toolRegistry)`。`onAfterBoot` 是 kernel 给上层留的口子；底层仍零依赖。

### 4. `~/.shanhai/mcp.json` 持久化

`packages/cli/src/mcp-config.ts`：

- 路径：`$HOME/.shanhai/mcp.json`（`SHANHAI_MCP_CONFIG_PATH` env 覆盖）
- schema v1：`{ version: 1, servers: McpServerConfig[] }`
- 校验：未知 / 非法 server 字段（缺 id / 缺 command / 非 stdio 传输）→ 整条丢弃；JSON 解析失败 → 兜底默认
- CRUD：`loadMcpConfig / saveMcpConfig / findServer / upsertServer / removeServer / buildServerConfig / describeServer / splitCommand`（split 双引号保护空格，不做完整 shell 解析）

### 5. `shanhai mcp {list,add,remove,doctor,call}` CLI 子命令组

`packages/cli/src/program.ts`：

```
shanhai mcp list                                              # 读 mcp.json
shanhai mcp add --id X --command "npx -y @foo/bar" [--args ...] [--env-json JSON]
                                                            [--timeout MS] [--auto-approve] [--disabled]
shanhai mcp remove <id> | rm <id>
shanhai mcp doctor <id>                                       # 真连一次 + 列 discovered tools
shanhai mcp call <id> <tool> [--args-json JSON]              # 真连一次 + 调一次
```

- `list/add/remove` 纯读写 mcp.json，不连 server
- `doctor/call` 走 `await import('@shanhai/plugins')` lazy import；只在用户真连时载入
- `add` 命令字符串 splitCmdFlag：双引号保护空格；不做 shell 解析（MCP server 常见 npx/uvx/python）
- 错误码：`E_MCP_MISSING_ID / E_MCP_MISSING_COMMAND / E_MCP_INVALID_ENV / E_MCP_DUPLICATE / E_MCP_NOT_FOUND / E_MCP_DISABLED / E_MCP_MISSING_TOOL / E_MCP_INVALID_ARGS / E_MCP_CONNECT_FAILED`
- `package.json` 新增 `@shanhai/plugins: workspace:*` 依赖
- `scripts/check-boundaries.ts` `cli.allowedDeps` 加 `plugins`

### 6. mock-mcp-server.mjs + 集成测试

`packages/plugins/test/mock-mcp-server.mjs`：纯 ESM Node 脚本，3 个 scenario（`echo` 默认 / `slow` 测超时 / `crash` 测子进程异常退出）。

`packages/plugins/src/mcp-stdio-client.test.ts`：20 个新测试：

```
StdioMcpClient（真实 stdio + JSON-RPC 2.0）:
  - initialize 握手 + tools/list 拿到两个工具
  - tools/call（echo）透传入参
  - tools/call（add）返回 structuredContent.sum
  - timeout：slow 场景 + timeoutMs=50 → 抛 mcp timeout
  - 子进程异常退出（crash 场景）→ status=error + tools=[]

McpBridge（§9.5 接线）:
  - connect + discoverTools：前缀命名 + permission 映射
  - disabled server → status=disabled + 无 tools
  - toolAllowlist 过滤
  - toolDenylist 过滤
  - connect 失败不阻塞：crash 场景 → status='error'
  - callTool 透传
  - status() 列出全部 server 状态

McpBridge → ToolRegistry 接线:
  - attachToRegistry 把每个 manifest 包成 Tool 并 register
  - Tool.execute 透传 callTool → structuredContent
  - validate 拒绝非 object 入参
  - detachFromRegistry 反注册全部 manifest
  - attachToRegistry 重复调用 → replace=true 去重不抛错

McpBridge 单元行为（不连真子进程）:
  - disabled server 的 status() 仍可见
  - 自定义 transportFactory 注入（不需要真 spawn）
  - mapPermissionTier 优先级（readOnlyHint < destructiveHint；默认 unknown → write；override 优先）
```

合计 **60/60 通过**（plugins.test.ts 40 + mcp-stdio-client.test.ts 20）。

## 后果

#### 正面：
- **McpBridge stdio 传输真可用**：`shanhai mcp doctor <id>` 真 spawn MCP server、`shanhai mcp call <id> <tool> --args-json '{}'` 真调一次 —— 不再是占位；用户可本地起 `@modelcontextprotocol/server-filesystem` 等真 server 验证
- **ToolRegistry 接线通**：上层（CLI / desktop）拿到 `RuntimeHandle` 后 `onAfterBoot` 内 `mcpBridge.connectAll(configs).then(b => b.attachToRegistry(rt.toolRegistry))` → MCP 工具对 `ToolRegistry.select()` 立即可见，`orchestrator.tools.get('mcp__fs__read_file')` 直接拿到
- **完整 §9.5 命名 + 权限契约**：manifest.name = `mcp__<id>__<tool>`；permission 经 `mapPermissionTier` 映射（readOnlyHint→read；destructiveHint 覆盖；openWorldHint→network；override 优先）
- **启动失败不阻塞内核**：connect() 自带 try/catch 转 status='error'；onAfterBoot 内异常被吞；MCP server 启动崩溃时 agent 仍可跑
- **20 新测试 + mock server 脚本**：覆盖 handshake / listTools / callTool / timeout / crash / allowlist / denylist / disabled / registry attach+detach+replace；`pnpm verify` 60/60 通过
- **§3.2 分层保持**：kernel 不依赖 plugins（用 onAfterBoot 留口）；cli 显式依赖 plugins（子命令 lazy import）

#### 负面 / 边界：
- **未引入 SDK**：自实现 JSON-RPC 子集；M5-14 / H-2 时若发现 MCP 协议变更频繁 / server 兼容性问题，再统一引入 `@modelcontextprotocol/sdk` 替换
- **MCP 入参 schema 不强校验**：MCP server 端自行 JSON Schema 校验；client 端只做最小面（必须是 object/null）
- **transport=stdio only**：SSE / streamable_http 留 H-2；add 时 transport 固定 stdio；mcp-config normalizeServer 拒绝非 stdio 配置（兜底）
- **`shanhai run` 暂未接 MCP**：本卡只到「用户能 spawn + 调试 + call」；`shanhai run "..."` 真把 MCP 工具暴露给 agent 留待 H-3（attachToRegistry 接线点已就绪 —— 在 `bootstrapRuntime({ onAfterBoot })` 注入即可）
- **`onAfterBoot` 不传 = MCP 工具完全不可见**：默认行为是「MCP opt-in」；文档中说明需要在 `bootstrapRuntime` 处接 McpBridge
- **macOS / win 用户首次用 shanhai mcp doctor / call 需先 `shanhai mcp add --id fs --command "npx -y @modelcontextprotocol/server-filesystem /path"`** —— 无默认值（与 §9.5 规则「无内置默认 server」一致）

#### 约束：
- `Task` 包裹结构 (`Tool<Record<string, unknown>, unknown>`) 与 kernel `ToolRegistry.register` 兼容（duck-type 接受 `{register, unregister}`）
- `attachToRegistry` 用 `replace: true` —— 重复 attach 永远不抛
- MCP server stderr 经 `process.stderr.write(`[mcp:${id}] ${line}\n`)` 转发；不写入 log 系统（避免 plugins 引入 logger 依赖）
- 子进程退出（status='error'）后 `_chain` 已被 corrupt —— 上层必须 `await bridge.disconnect(serverId)` 后才允许再次 `connect`（同一 McpBridge 实例）
- `~/.shanhai/mcp.json` 不入 git（与 config.json 一致；F-2 已加 `/.shanhai/` 入 .gitignore）

## 与 QQ 谱系的关系

- 不引入新 QQ；H-1 是「§9.5 stdio 接真」的工程落地，无架构决策触发
- 仍仅剩 **QQ-0002**（`.vscode/extensions.json`，与代码无关）

## 缺口收敛

| 缺口 | 状态 |
|---|---|
| §4 stub 第 1 项：McpBridge stdio 占位 | ✅ H-1 已消（真实 spawn + JSON-RPC + 工具发现 + callTool 透传 + ToolRegistry 接线） |
| `shanhai mcp` 命令组不存在 | ✅ H-1 已消（`list/add/remove/doctor/call` 五子命令 + 持久化到 `~/.shanhai/mcp.json`） |
| MCP 工具无法注入到 ToolRegistry | ✅ H-1 已消（`attachToRegistry` + `kernel.onAfterBoot` 留口） |
| §4 stub 仍有 3 处 | 收 1：McpBridge 已接真。剩 2：electron + task schema（task schema 待 M5-10；electron 不在 shanhai-coding 主线） |
| local ONNX embedding + sqlite-vec + semantic_indexer 装配 | 未动 |
| **仅剩 1 项待裁决**：QQ-0002 | 未动 |