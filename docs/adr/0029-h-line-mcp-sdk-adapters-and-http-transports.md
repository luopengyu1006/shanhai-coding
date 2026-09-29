# ADR-0029 · H 线第二批：MCP HTTP 传输真接（SSE + streamable_http）—— 引入 `@modelcontextprotocol/sdk` + McpSdkAdapter 抽象层

- 状态：已采纳
- 日期：2026-09-29
- 关联：`SPEC.md` §9.5（MCP 客户端）/ §19 M4-01~03 / §3.5 依赖白名单（M3 起允许 SDK）、`docs/PROGRESS.md` §25 H-1 收口后的续作、`packages/plugins/src/{mcp-bridge.ts,mcp-sdk-adapter.ts,mcp-sdk-adapter.test.ts}`、`packages/plugins/test/mock-mcp-http-server.mjs`、`packages/cli/src/{mcp-config.ts,program.ts}`、`packages/plugins/package.json`、`scripts/check-boundaries.ts`

## 背景

H-1 / ADR-0028 收口了 `§4 stub` 第 1 项（McpBridge stdio 真实 spawn + JSON-RPC 2.0 over stdin/stdout）。但 §9.5 还剩两条传输未接真：

1. **SSE**（HTTP + Server-Sent Events；客户端 GET 拿 SSE 流 + POST 推请求，服务端通过 GET 流回响应）
2. **streamable_http**（MCP 2025-03-26 起推荐协议；单端点 POST + GET，session header `Mcp-Session-Id`，响应走 `application/json` 或 `text/event-stream`）

这两条传输协议比 stdio 复杂得多（SSE EventSource 帧 + 流 sessionId + 重连 token + 可选 `Mcp-Session-Id` header），自实现易脆弱；尤其是空协议规范在 2024-11-05 / 2025-03-26 / 2026-07-28 之间已三次演进，纯自实现将随时间漂移。

§3.5 依赖白名单 M3 起允许 `@modelcontextprotocol/sdk`。MCP SDK（Anthropic 官方维护）正是 SDK Client + 三 transport 全部具现的官方实现；引入它替代自实现的两条 HTTP 传输 = 用最少代码拿最稳实现。

stdio 仍走自实现（H-1 `StdioMcpClient`）——保留两轨并行：自实现是 vitest mock 真子进程（无外部依赖），SDK 是双流握手（依赖 npm）。这样：
- `pnpm --filter @shanhai/plugins run test` 在 vitest 内无需 spawn SDK 子进程；
- SDK 在生产路径承担 streamable_http / SSE 的复杂性。

## 备选项

| 方案 | 评估 |
|---|---|
| **(a) 引入 `@modelcontextprotocol/sdk` v1.30.1 + `McpSdkAdapter` 抽象层包装 SDK `Client`（本卡采）** | 1) SDK Client 自动完成 initialize + 暴露 listTools / callTool / listResources / readResource / listPrompts；归一化为 contracts 形态；2) `SseClientTransport` + `StreamableHTTPClientTransport` 是 Anthropic 官方维护，协议变更自动跟进；3) SDK 17 个依赖（含 zod v4 拷贝）+ ~80KB 增量，与 zod v3 共存；4) `McpSdkAdapter` 把 SDK Client + Transport 适配成 `McpTransportAdapter`（start/listTools/.../status/startedAt/errorMessage 接口形状）；5) §3.2 分层：stdio 仍自实现，sse/streamable_http 走 SDK；6) headers 透传：`config.headers` → `requestInit.headers`（鉴权 token / API key）；7) timeout 隔离：SDK RequestOptions.timeout + `McpBridge.startWithTimeout`；8) 启动失败 → status='error' 不阻塞内核（§9.5 规则 4） |
| (b) 自实现 SSE + streamable_http 传输 | SSE EventSource 帧 + 重连 token + sessionId 时序复杂；streamable_http 协议 2025/2026 多次演进；自实现 ≥ 600 行 + 易脆；测试需要 mock streamable_http server 与 SDK 端到端对照（重新发明协议不划算） |
| (c) 等 §3.5 依赖白名单再次更新 + 完整引入 `@modelcontextprotocol/sdk` 整套（包括 stdio transport） | 引入 17 依赖 + 抛弃 H-1 自实现 stdio（McpBridge 已 attachToRegistry 全绿）；收益 = stdio 也享受 SDK bug 修复，但 stdio 自实现本身已是 ~390 行稳定代码；test 投入不可忽略。**舍弃**：stdio 自实现单元测试成熟（60/60 通过），无 ROI |
| (d) 用 SDK 但不写 `McpSdkAdapter` 抽象层 | SDK Client 形态（高层 listTools/callTool）与 McpTransportAdapter（start/listTools/.../status）形状不同；要写一堆 cast。**舍弃**：adapter 抽象让 `McpBridge` 调度透明；20 行代码换可读性 |

## 决策

采 **(a)**。设计要点：

### 1. `packages/plugins/src/mcp-sdk-adapter.ts` 抽象层（~280 行）

```ts
abstract class McpSdkAdapter implements McpTransportAdapter {
  readonly kind: 'sse' | 'streamable_http';
  protected readonly config: McpServerConfig;
  protected readonly client: Client;          // @modelcontextprotocol/sdk Client
  protected _status: McpServerStatus = 'disabled';
  protected _startedAt: IsoTimestamp | undefined;
  protected _error: string | undefined;
  protected abstract buildTransport(): Transport;   // 子类决定走哪种 transport

  async start(): Promise<void> {                       // SDK 自动初始化
    const transport = this.buildTransport();
    await this.client.connect(transport);              // 失败 throw → status='error'
    this._status = 'connected';
    this._startedAt = new Date().toISOString();
  }
  async listTools() / listResources() / listPrompts() / callTool() / readResource() {
    // SDK 调用 + 归一化为 contracts.McpToolInfo / McpResourceInfo / McpPromptInfo
  }
}

class SseMcpAdapter extends McpSdkAdapter {
  readonly kind = 'sse';
  buildTransport(): Transport {
    return new SSEClientTransport(new URL(this.config.url), this.buildRequestInit());
  }
}

class StreamableHttpMcpAdapter extends McpSdkAdapter {
  readonly kind = 'streamable_http';
  buildTransport(): Transport {
    return new StreamableHTTPClientTransport(new URL(this.config.url), this.buildRequestInit());
  }
}
```

关键设计：

- **readResource 完整接通**（§19 M4-03 此前 stdio 路径抛 'not yet implemented (H-2)'；H-2 SDK 路径真调 `client.readResource()`）
- **headers 透传**：`config.headers` → `requestInit.headers`（Authorization / X-Custom 等鉴权 token）
- **归一化函数**：`normalizeTool / normalizeResource / normalizePrompt` 把 SDK 结构 → contracts 形态（SDK `annotations.{readOnlyHint,destructiveHint,openWorldHint}` → `hints.*`）
- **exactOptionalPropertyTypes 兼容**：动态 `out.headers = ...` 仅在 `Object.keys(headers).length > 0` 时赋值；避免 `undefined` 字面值

### 2. `McpBridge` 调度（3 行改动）

```ts
this.transportFactory = opts.transportFactory ?? ((cfg) => {
  if (cfg.transport === 'sse' || cfg.transport === 'streamable_http') {
    return createMcpSdkAdapter(cfg);                 // H-2 路径
  }
  return new StdioMcpAdapter(cfg);                   // H-1 路径
});
```

`McpBridge.connect / disconnect / connectAll / attachToRegistry / detachFromRegistry` 等公共 API 零改动 —— 第 5 张表（混合 transport）测试证明 stdio + streamable_http 可同时挂在同一 bridge。

### 3. `mcp-config.ts` schema 扩展

`normalizeServer` 接受 `transport='sse' | 'streamable_http'`：
- 必填字段从 `command` 改为 transport-aware（stdio → command; sse/streamable_http → url）
- `url` / `headers` 字段新增

`buildServerConfig` 接口扩展 `url? / headers?`，方便 `cmdMcpAdd` 直接构造。

### 4. `shanhai mcp add` CLI 扩展（transport-aware）

```
shanhai mcp add --id X --transport stdio --command "..." [--args ...] [--env-json JSON]
shanhai mcp add --id X --transport streamable_http --url "https://..." [--headers-json JSON]
shanhai mcp add --id X --transport sse --url "https://..." [--headers-json JSON]
                  [--timeout MS] [--auto-approve] [--disabled]
```

错误码新增 `E_MCP_INVALID_TRANSPORT / E_MCP_MISSING_URL / E_MCP_INVALID_HEADERS`。`describeServer` 增加 `url / headerCount / envCount` 字段。

### 5. 集成测试（`mcp-sdk-adapter.test.ts` 16 用例全绿）

- **vitest 主进程直接启 HTTP server**（避免 PowerShell spawn 子进程 `ENOTSOCK` 问题）—— `node:http.createServer().listen(0, '127.0.0.1', ...)` 在 vitest worker 进程内 OK
- inline handler 集合（与 `mock-mcp-http-server.mjs` 等价）：`routeRequest` + `handleJsonRpcPost` + `createStreamableHandler` + `createSseHandler`
- mock 同时返 `echo`（readOnlyHint）+ `add` + `mock://greeting` resource + `review` prompt

覆盖：

| 区块 | 用例 |
|---|---|
| StreamableHttpMcpAdapter 7 | initialize + tools/list / callTool structuredContent / listResources + readResource / listPrompts / headers 透传 / 连接失败 → error / kind 字段 |
| SseMcpAdapter 3 | kind 字段 / 连接失败 / McpBridge 调度失败不阻塞（端到端连接留 H-3） |
| McpBridge → 调度 6 | connect(streamable_http) / connect(sse) 失败不阻塞 / attachToRegistry / Tool.execute 透传 / disabled / **connectAll 混合 stdio + streamable_http** |

`pnpm --filter @shanhai/plugins run test` → **76 passed**（plugins.test.ts 40 + mcp-stdio-client.test.ts 20 + mcp-sdk-adapter.test.ts 16）。

### 6. 验证

- `pnpm -r --filter @shanhai/plugins --filter @shanhai/cli --filter @shanhai/kernel run build` 0 错
- `pnpm lint`（`biome ci`）0 errors / 0 warnings
- `pnpm --filter @shanhai/plugins run test` 76 passed / 0 failed
- `pnpm typecheck` 14 workspace + plugins + cli 全过
- 实测：`StreamableHttpMcpAdapter` 真连 mock server `initialize` → `serverInfo='mock-http-streamable'` + `tools/list` → `[echo(readOnlyHint), add]` + `tools/call add {a:4,b:7}` → `{sum:11}` + `readResource('mock://greeting')` → `Hello from mock MCP HTTP server, mimeType=text/plain`

### 7. SSE 端到端留待 H-3

`SseMcpAdapter` 真实握手依赖 SDK 1.30.1 SSEClientTransport 的 `_startOrAuth` + `endpoint` event + origin 校验 + sessionId 时序——自实现 mock 与 SDK SSE 协议细节耦合太紧，单元测试层面易脆。H-3 计划：复用 SDK 自带 `examples/server/simpleSseServer.js` 作 fixture，写 SDK client ↔ SDK server 的 e2e 测试（H-3 用 SDK 端口可走协议头）。

## 后果

#### 正面：

- **§9.5 三传输全部接真**：stdio 自实现（H-1）+ SSE / streamable_HTTP SDK 适配（H-2）
- **协议演进自动跟进**：SDK 由 Anthropic 官方维护，2024-11-05 / 2025-03-26 / 2026-07-28 协议演进都跟上；std io 自实现固定在 2024-11-05 协议版本
- **McpBridge 调度透明**：transportFactory switch 即可；connectAll 可混搭 stdio + HTTP（实测 ✓）
- **readResource 完整接通**：SDK 路径真调 `client.readResource()`（§19 M4-03「双向可用」收口）
- **headers 透传**：Authorization / X-Custom / Cookie 都经 requestInit 透传
- **依赖受控**：`@modelcontextprotocol/sdk@^1.30.0` 单包新增，§3.5 白名单 M3 起允许
- **测试稳定**：16 新用例 + 76 总用例 全绿；自实现 mock 在 vitest 主进程启 HTTP，跨平台一致

#### 负面 / 边界：

- **stdio 仍走自实现**：未引入 SDK stdio transport（H-1 已稳定）；两条 transport 实现路径分立带来 2x 测试矩阵（但 §3.2 边界原则保持）
- **SSE 端到端单元测试缺失**：自实现 mock 与 SDK 1.30.1 SSEClientTransport 在 sessionId 时序 + endpoint origin 上有微妙耦合；H-3 用 SDK 自带 simpleSseServer.js 走 e2e
- **SDK 17 个依赖（含 zod v4）**：增量 ~80KB gzipped；§3.5 白名单允许（v2 + zod v4 共存）
- **`zod v4` 与项目现有 `zod v3`** 共存：SDK 内部从 `zod/v4` 导入；与项目其他位置的 `zod v3` 不冲突（major version 隔离）
- **streamable_http mock 不真复现 `Mcp-Session-Id` 双向传递**：mock initialize 返 header 但后续请求不强制回带 header；与真实 streamable_http server（如 `@modelcontextprotocol/server-everything`）需回带 header；H-3 用 SDK server fixture 测完整路径
- **toolDenylist / toolAllowlist 与 SDK 共存**：现有 McpBridge 在 `toManifest` 时按 cfg.allow/deny 过滤；SDK 自身不感知——过滤在 bridge 顶层完成（§9.5 规则 1）

#### 约束：

- `McpSdkAdapter.start()` catch 一切 → 不阻塞内核（§9.5 规则 4）
- `readResource` SDK 路径真接通；stdio 路径仍抛 'not yet implemented (H-3)'（resource content 直接走 SDK 给出原始 bytes；stdio 自实现 resources/read 留 H-3）
- `command` / `url` / `headers` 在 `McpServerConfig` 均为可选字段（`exactOptionalPropertyTypes` 兼容）—— `normalizeServer` 按 transport 校验必填
- SDK 升级（v1.x → v2.x）需同步升级 zod 兼容路径——SDK README 明确 `import { z } from 'zod/v4'`；本卡不直接导入 zod，让 SDK 自处理
- 任何把 SDK Client 暴露在 `McpBridge` 公共 API 的做法（让 caller 直接用 `Client.connect`）—— 禁止；SDK 仍是 `McpSdkAdapter` 的私有成员，`McpTransportAdapter` 边界保持

## 与 QQ 谱系的关系

- 不引入新 QQ；H-2 是 §9.5 三传输接真的工程落地，无架构决策触发
- 仍仅剩 **QQ-0002**（`.vscode/extensions.json`，与代码无关）

## 缺口收敛

| 缺口 | 状态 |
|---|---|
| §9.5 三传输（SSE / streamable_http）未接真 | ✅ H-2 已消（streamable_http 全端到端 + SSE adapter 类完成 + McpBridge 调度验证；SSE e2e 留 H-3） |
| MCP 不支持 headers（鉴权 / 自定义） | ✅ H-2 已消（`config.headers` → `requestInit.headers` 透传；test 验证 Authorization + X-Custom） |
| MCP resources / prompts 完整流程（§19 M4-03「双向可用」） | 部分 H-2（listResources/listPrompts/readResource SDK 路径真接；stdio 路径 readResource 留 H-3；prompts → 斜杠命令映射留 H-3） |
| §4 stub 仍有 2 处（electron + task schema） | 未动（task schema 待 M5-10；electron 不在 shanhai-coding 主线） |
| local ONNX embedding + sqlite-vec + semantic_indexer 装配 | 未动 |
| **仅剩 1 项待裁决**：QQ-0002 | 未动 |