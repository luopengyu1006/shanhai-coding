# ADR-0030 · H 线第三批：stdio resources/read + MCP prompts → SlashCommand 映射（让 resources/prompts 真可用）

- 状态：已采纳
- 日期：2026-09-29
- 关联：`SPEC.md` §9.5 / §9.8（prompts → slash 映射）/ §19 M4-03（双向可用 收口）/ §20.2 已裁决索引、`docs/PROGRESS.md` §26（H-2）后续作、`packages/plugins/src/{mcp-stdio-client.ts,mcp-bridge.ts,mcp-sdk-adapter.ts,skills-loader.ts}`、`packages/plugins/test/mock-mcp-server.mjs`、`packages/plugins/src/mcp-stdio-client.test.ts`、`packages/contracts/src/types/plugin.ts`、`packages/plugins/src/index.ts`

## 背景

H-1 / ADR-0028 收口了 stdio 传输的 spawn + JSON-RPC，但 StdioMcpClient 没有 `resources/read` 实现（StdioMcpAdapter.readResource 抛 'not yet implemented (H-2)'）。
H-2 / ADR-0029 收口了 SSE / streamable_http 通过 SDK 适配层，`McpSdkAdapter.readResource` 真接通。
H-3 收口剩余两条：

1. **stdio `resources/read` 真接通**（§9.5 规则 6「resources → artifact」）：走 MCP JSON-RPC `resources/read`；与 SDK 路径行为对齐；不再抛 placeholder
2. **MCP `prompts/list` → SlashCommand 映射**（§9.5 规则 6 + §9.8）：把 `mcp__<serverId>__<prompt>` 注册为 SlashCommand，触发 invoke 时真调 `McpBridge.getPrompt(serverId, promptName, args)` → 渲染 messages → 返回文本

这两条收口后：
- §9.5 三传输都通过 `McpTransportAdapter` 接口暴露 `readResource` 与 `getPrompt`
- §19 M4-03「双向可用」完整收口（resources + prompts 都真接通；stdio / SSE / streamable_http 三路径行为一致）
- §9.8 prompts → slash 映射从 placeholder 升级为真渲染

## 备选项

| 方案 | 评估 |
|---|---|
| **(a) stdio 扩 `readResource` + `getPrompt` + SlashCommandRegistry 增 `promptHandlers` 表 + McpBridge 增 `registerPrompts`（本卡采）** | 1) StdioMcpClient 加 `readResource(uri)` 与 `getPrompt(name, args)`，走 `_request('resources/read' | 'prompts/get', ...)`；2) StdioMcpAdapter.readResource/getPrompt 委托给 client；3) McpSdkAdapter 已实现 `getPrompt`（H-2）；4) SlashCommandRegistry 加 `promptHandlers: Map<name, SlashCommandHandler>` 与 `registerFromMcpPromptWithHandler(name, desc, args, handler)`，invoke() 时 `if (cmd.kind === 'prompt')` 优先调 promptHandler；5) McpConnection 加可选 `prompts?: McpPromptInfo[]` 字段；6) McpBridge.connect() 调 `discoverPrompts(adapter)` 缓存；7) McpBridge.registerPrompts(slashRegistry) 遍历所有 connection.prompts → 注册 slash + 注入真调 getPrompt 的 handler |
| (b) 仅做 (a) 的 stdio 部分；prompts → slash 留 H-4 | prompts → slash 映射是 §9.8 spec 定义的核心能力，留 H-4 增加一张未勾选卡；用户能在 CLI 直接 `/mcp__fs__read_file` 这种命令预期走 §9.8 走不通。**舍弃**：少一张卡 |
| (c) prompts → slash 通过 builtinAction 扩展（union literal type 加 'mcp-prompt'） | 改动 contracts + SlashCommandRegistry handler 表 —— 与现有 BuiltinSlashAction 语义混用；handler 路由模型不直接适用于「prompt get 远端渲染」语义。**舍弃**：handler 模型原意是「本地 dispatch」，prompts 是「远端 fetch + 渲染」；两者模型不同 |
| (d) 复用 registerFromMcpPrompt（不扩 handler）；invoke 时 token 转 message 模板字符串 | 真要渲染 messages（user role + 多 content item），template 字符串装不下。**舍弃**：无法表达 role / image content / dynamic args |

## 决策

采 **(a)**。设计要点：

### 1. StdioMcpClient 扩 `readResource` + `getPrompt`

```ts
async readResource(uri: string): Promise<{ content: string; mimeType?: string }> {
  const result = (await this._request('resources/read', { uri })) as McpReadResourceResult;
  const first = result.contents[0];
  if (!first) throw new Error(`mcp readResource returned empty contents for ${uri}`);
  if (typeof first.text === 'string') return { content: first.text, ...(first.mimeType ? { mimeType: first.mimeType } : {}) };
  if (typeof first.blob === 'string') return { content: first.blob, ...(first.mimeType ? { mimeType: first.mimeType } : {}) };
  throw new Error(`mcp readResource contents[0] has neither text nor blob`);
}

async getPrompt(name: string, args: Record<string, unknown> = {}): Promise<McpGetPromptResult> {
  return (await this._request('prompts/get', { name, arguments: args })) as McpGetPromptResult;
}
```

`McpSdkAdapter.getPrompt` 在 H-2 已实现（H-2 缺 StdioMcpAdapter.getPrompt 实现 —— 本卡补齐）。

### 2. `McpTransportAdapter.getPrompt?` 接口加项

```ts
export interface McpTransportAdapter {
  // ...已有
  getPrompt?(name: string, args: Record<string, unknown>): Promise<{
    description?: string;
    messages: Array<{ role: 'user' | 'assistant'; content: unknown }>;
  }>;
}
```

StdioMcpAdapter 实现：`this.client.getPrompt(name, args)`。

### 3. `McpConnection.prompts?` 字段 + `McpBridge.discoverPrompts`

```ts
interface McpConnection {
  // ...已有
  prompts?: McpPromptInfo[];  // H-3：connect() 阶段已缓存（best-effort）
}

private async discoverPrompts(adapter): Promise<McpPromptInfo[]> {
  try { return await adapter.listPrompts(); } catch { return []; }
}
```

`connect()` 在 `discoverTools()` 后调 `discoverPrompts(adapter)`，长度 > 0 时写入 conn.prompts（可选字段，避免 server 不实现 prompts 时塞空数组）。

### 4. SlashCommandRegistry 增 prompt handler 表

```ts
export class SlashCommandRegistry {
  private readonly promptHandlers = new Map<string, SlashCommandHandler>();
  // ...已有
  registerFromMcpPromptWithHandler(name, desc, args, handler): void {
    this.registerFromMcpPrompt(name, desc, args);  // 注册 cmd entry
    this.promptHandlers.set(name, handler);         // 注册渲染 handler
  }
  getPromptHandler(name): SlashCommandHandler | undefined { return this.promptHandlers.get(name); }

  async invoke(line): Promise<...> {
    // ...
    if (cmd.kind === 'prompt') {
      const promptHandler = this.promptHandlers.get(name);
      if (promptHandler) return await promptHandler(cmd, args);  // 优先用真渲染
      if (cmd.template) return { text: cmd.template };           // 旧路径 fallback（向后兼容）
    }
  }
}
```

`registerFromMcpPrompt(name, desc, args)` 旧接口保持（template fallback）；新接口 `registerFromMcpPromptWithHandler` 加 handler。

### 5. McpBridge.registerPrompts(slashRegistry)

```ts
registerPrompts(slashRegistry: SlashCommandRegistryLike): number {
  let count = 0;
  for (const conn of this.connections.values()) {
    for (const p of conn.prompts ?? []) {
      const slashName = `mcp__${conn.serverId}__${p.name}`;
      const promptArgs = (p.arguments ?? []).map((a) => ({
        name: a.name, required: a.required === true, description: a.description ?? '',
      }));
      slashRegistry.registerFromMcpPromptWithHandler(
        slashName,
        p.description ?? `MCP prompt from ${conn.serverId}`,
        promptArgs,
        async (_cmd, tokens) => {
          const args = parsePromptTokens(tokens, promptArgs);
          const result = await this.getPrompt(conn.serverId, p.name, args);
          if (result === null) return { text: `mcp prompt ${conn.serverId}:${p.name} unavailable` };
          const out = formatDescribe({ description: result.description });
          const body = result.messages.map((m) => {
            const c = m.content;
            if (typeof c === 'object' && c !== null && 'text' in c) {
              return `[${m.role}] ${String((c as { text: unknown }).text)}`;
            }
            return `[${m.role}] ${JSON.stringify(c)}`;
          }).join('\n\n');
          return { text: out ? `${out}\n\n${body}` : body };
        },
      );
      count += 1;
    }
  }
  return count;
}
```

辅助函数：
- `parsePromptTokens(tokens, promptArgs)`：argv-style `key=value` 解析，只收集 promptArgs 声明过的命名参数
- `formatDescribe({ description })`：把 prompt 描述渲染成 `description: <text>` 前缀；空描述返回空串
- `SlashCommandRegistryLike`：mcp-bridge 暴露的 duck-type 接口（仅 `registerFromMcpPromptWithHandler` 一个方法）；不依赖 SlashCommandRegistry 具体实现，CLI 层可注入

### 6. H-3 / ADR-0030 与 §19 M4-03 收口

§19 M4-03「双向可用」完整收口：
- resources: listResources + readResource 都真接（stdio / SSE / streamable_http 三路径）
- prompts: listPrompts 在 start() 阶段缓存到 McpConnection.prompts；getPrompt 走 JSON-RPC `prompts/get`
- prompts → slash 映射：McpBridge.registerPrompts(slashRegistry) 把所有 server 的 prompts 注册为 slash command

§9.8 prompts → slash 完整可工作。

### 7. 验证

`packages/plugins/src/mcp-stdio-client.test.ts` H-3 块 5 用例全绿：
- readResource（真接 JSON-RPC resources/read）→ 返 {content, mimeType}
- readResource（不存在 URI）→ 抛错
- McpConnection.prompts 在 connect() 阶段已缓存
- bridge.getPrompt(serverId, name, args) → 渲染 messages
- registerPrompts(slashRegistry) → 把 MCP prompts 注册为 SlashCommand + 真渲染

`pnpm --filter @shanhai/plugins run test` → **81 passed / 0 failed**（plugins.test.ts 40 + mcp-stdio-client.test.ts 25 + mcp-sdk-adapter.test.ts 16）。

实测 stdio 路径：
- 启动 mock server → StdioMcpClient connect() → tools/list 返 echo + add
- bridge.readResource('mock-h3-resource', 'mock://greeting') → 'Hello from mock MCP stdio server' + mimeType=text/plain
- bridge.getPrompt('mock-h3-prompt-get', 'review', {path, focus}) → 返 description + messages[0].role=user + content.text 包含 path 与 focus
- bridge.registerPrompts(fakeRegistry) → 1 个 slash (`mcp__mock-h3-prompts-register__review`) 注册 + handler 真调 getPrompt 渲染

## 后果

#### 正面：

- **§19 M4-03「双向可用」完整收口**：resources + prompts 都在三传输真接；stdio 与 SDK 路径行为对齐
- **§9.8 prompts → slash 完整可工作**：McpBridge.registerPrompts(slashRegistry) 一行 API；slash command invoke 真渲染 messages 文本
- **三层对位**：McpBridge.connect() 缓存 prompts；SlashCommandRegistry 路由 invoke；handler 闭包持 McpBridge 引用 → 真调 getPrompt
- **向后兼容**：registerFromMcpPrompt 旧接口保留（template fallback）；registerFromMcpPromptWithHandler 是扩展
- **测试稳定**：81/81 passed（含 H-1 + H-2 + H-3 全部 5 个 H-3 用例）

#### 负面 / 边界：

- **prompts → slash 渲染是纯文本**：image / audio / resource content 序列化成 JSON；不还原成原始 UI 类型。**可控**：H-3 + §9.8 spec 描述「文本注入」足够；UI 还原留 §14 渲染层
- **token 解析仅 argv-style `k=v`**：复杂参数（JSON / 多行）不支持。**可控**：MCP prompts arg 一般简单（path / focus / selection）；§9.8 spec 默认期望
- **prompt handler 闭包持有 McpBridge 引用**：内存占用低（每个 prompt 一个 handler 闭包）；handler 与 bridge 同生命周期
- **getPrompt 不在 start() 阶段预热**：懒触发；prompts/get 错误时 slash invoke 返 `{text: mcp prompt <serverId>:<name> unavailable}` 而非抛错（slash invoke 容错性）

#### 约束：

- `McpBridge.getPrompt(serverId, name, args)` 在 adapter 未实现 getPrompt 时返 null（与 readResource 同模式）
- `McpConnection.prompts` 字段 optional —— `McpServerConfig.servers` 不强制声明；server 端不实现 prompts 时字段不出现
- `SlashCommandRegistry.invoke()` 对 prompt kind 优先用 promptHandler；fallback 到 template；与 builtinAction 模型正交
- `McpBridge.registerPrompts(slashRegistry)` 一旦调用，对所有 connection 的 prompts 一次性注册；不重复注册（同 slashName 抛错 `slash command already registered` —— caller 自管）
- `parsePromptTokens(tokens, promptArgs)` 只收 promptArgs 声明过的命名参数；未声明的 token 静默忽略；调用方负责校验必填

## 与 QQ 谱系的关系

- 不引入新 QQ；H-3 是 §9.5 / §9.8 接真收口，无架构决策触发
- 仍仅剩 **QQ-0002**（`.vscode/extensions.json`，与代码无关）

## 缺口收敛

| 缺口 | 状态 |
|---|---|
| §9.5 resources → artifact | ✅ H-3 收口（stdio 真接通；SDK 路径 H-2 已调） |
| §9.5 prompts → 斜杠命令 | ✅ H-3 收口（registerPrompts 一次性注册 + invoke 真渲染） |
| §19 M4-03「双向可用」 | ✅ H-3 收口（resources + prompts 三传输都真接） |
| §4 stub 仍有 2 处（electron + task schema） | 未动 |
| local ONNX embedding + sqlite-vec + semantic_indexer 装配 | 未动 |
| **仅剩 1 项待裁决**：QQ-0002 | 未动 |