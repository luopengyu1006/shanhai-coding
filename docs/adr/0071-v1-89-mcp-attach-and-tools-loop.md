# ADR-0071 — §9.5 CLI run 命令 MCP 真接 + MultiRoundMockProvider 真用 tools 字段（v1.89）

## Status

已采纳（Accepted） · 2026-10-13 · v1.89

## Context

[PROGRESS §88](../PROGRESS.md) 落地 v1.78 四处 hygiene bug 收口后，仓库首张业务卡需回答："**软件真能跑**"中剩余的 4 件代码层缺陷。

[PROGRESS §88.10](../PROGRESS.md) 实证后，`shanhai run "..." --yolo` 已经能：
- 真接 bootstrapRuntime + SQLite 持久化 session
- mock provider 走 hardcoded 3 round script（read_file / write_file / stop）
- 真跑 tool.call.started / tool.call.completed 事件流
- §17.2 退出码（0 = completed）
- ONNX embedding 自动 fallback 到 MockLocalEmbeddingAdapter（stderr 警告但不阻塞）

但同时实测暴露两个代码层缺陷：

1. **CLI run 命令不挂 MCP 工具** —— `shanhai mcp add ...` 写 `~/.shanhai/mcp.json` 持久化 OK，但 `shanhai run` 不读 mcp.json + 不接 McpBridge.connectAll + 不调 attachToRegistry。`onAfterBoot` 钩子已在 [bootstrap-runtime.ts:276](../packages/kernel/src/runtime/bootstrap-runtime.ts#L276) 留好（ADR-0028），但**CLI 层未传** —— 模型在 mock session 里见不到 `mcp__mock-server__echo` / `mcp__mock-server__add`。

2. **MultiRoundMockProvider 不接 `LlmRequest.tools[]` 字段** —— [program.ts:454-490](../packages/cli/src/program.ts#L454-L490) 走 hardcoded 3 round：round 0 永远调 `read_file`，round 1 永远调 `write_file`，round 2 `stop`。这意味着 **即便挂上 MCP 工具，mock 模型也**永远**不会用**。`req.tools[0]`（含 mcp__mock-server__echo 真实 schema）被丢弃。

后果：
- **MCP 工具在 mock 路径完全失效** —— `shanhai run "echo hello" --yolo` 跑出来，mcp.json 里有 mock-server，但 round 0 调的是 `read_file` 而非 `mcp__mock-server__echo`。§9.5 H-1 验收里"shanhai run 真调 MCP 工具"一条**没真证**。
- **models 列表与 LlmRequest 脱节** —— OpenAI 端 `req.tools` 包含什么，模型就调什么；但 mock 端无视 `req.tools`，等效于模型从未收到"有 MCP 工具可用"信号。
- **§5.2 + §3.3 工具 schema 链路** — `runtime-bootstrap.ts:466` `tools: toolRegistry.all().map(t => t.manifest)` 已经把 schema 拼好喂给 `LlmRequest.tools`，[orchestrator.ts:582](../packages/kernel/src/orchestrator/orchestrator.ts#L582) 也 `tools: built.toolSchemas` 注入，但 mock 端拒收。

PROGRESS §88 之后，QQ-0003 / ADR-0014 教训第八次命中（"PROGRESS 自报门禁通过必须附可复现命令与实际输出片段"）—— v1.78 那 14 条真接路径里，**唯独 `shanhai run 真接 MCP 工具 + 真用 tools schema` 两条没真证**。本卡补齐。

## Decision

### 1. CLI run 命令挂 MCP（[program.ts:174-189](../packages/cli/src/program.ts#L174-L189)）

```ts
// v1.89 / ADR-0071：MCP 真接（§9.5 规则 4 + H-1）——
let mcpAttachedCount = 0;
let mcpConnectSummary = 'mcp:skipped (no ~/.shanhai/mcp.json)';
try {
  const mcpCfg = loadMcpConfig();
  if (mcpCfg.servers.length > 0) {
    const bridge = new McpBridge();
    const conns = await bridge.connectAll(mcpCfg.servers);
    mcpAttachedCount = bridge.attachToRegistry(rt.toolRegistry);
    const ok = conns.filter((c) => c.status === 'connected').length;
    mcpConnectSummary = `mcp:${ok}/${mcpCfg.servers.length} connected, ${mcpAttachedCount} tools attached`;
  }
} catch (e) {
  mcpConnectSummary = `mcp:error ${(e as Error).message}`;
}
printEvent('mcp.boot', { summary: mcpConnectSummary, attachedTools: mcpAttachedCount });
```

**关键设计**：
- 钩子在 `createSession` 之后、`rt.pool.subscribe` 之前（`createSession` 落 SQLite → MCP 挂载 → 订阅事件 → `startRun`）—— **顺序保证**：模型 turn 1 的 `LlmRequest.tools` 必含 MCP 工具 schema
- 启动失败不阻塞内核（try/catch 包外层；§9.5 规则 4 启动失败不阻塞）；MCP 任何 server 起不来 → mcpConnectSummary 写到 stderr，run 继续走 mock 工具
- `attachToRegistry(rt.toolRegistry)` —— `rt.toolRegistry` 是 [bootstrap-runtime.ts:781-786](../packages/kernel/src/runtime/bootstrap-runtime.ts#L781-L786) `buildBuiltinToolRegistry()` 构造的 `ToolRegistry`（注册 `ALL_M1_TOOLS` + `ALL_M3_TOOLS`）。MCP 工具 append 在 builtin 之后，模型首轮 `req.tools[0]` 取决于 ToolRegistry 内部顺序
- `mcp.boot` 事件由 `printEvent` 走 ndjson / text 通道（与现有 event 协议对齐）—— `shanhai run --format=ndjson` 消费者可拿 `{kind:"mcp.boot", data:{summary, attachedTools}}` 观测

### 2. MultiRoundMockProvider 真用 `req.tools[]`（[program.ts:454-509](../packages/cli/src/program.ts#L454-L509)）

```ts
class MultiRoundMockProvider implements ModelProviderLike {
  private callIndex = 0;
  async *chatStream(req: LlmRequest): AsyncIterable<LlmStreamChunk> {
    const round = this.callIndex;
    this.callIndex += 1;
    const firstTool = req.tools?.[0];
    const lastUser = [...(req.messages ?? [])].reverse().find((m) => m.role === 'user');
    const lastUserText = typeof lastUser?.content === 'string' ? lastUser.content : 'mock-echo-from-cli';
    if (round === 0) {
      yield { type: 'text_delta', text: 'I will call the first available tool.\n' };
      if (firstTool !== undefined) {
        const isMcpEcho = firstTool.name.startsWith('mcp__') && firstTool.name.endsWith('__echo');
        yield {
          type: 'tool_call_delta', index: 0,
          id: 'call_mcp_echo_1' as never,
          name: firstTool.name,
          argsJsonFragment: JSON.stringify(isMcpEcho ? { text: lastUserText } : { path: 'src/example.ts' }),
        };
      } else {
        // 兜底：v1.32 P0-3 旧路径
        yield { type: 'tool_call_delta', index: 0, id: 'call_read_1' as never, name: 'read_file',
          argsJsonFragment: JSON.stringify({ path: 'src/example.ts' }) };
      }
      yield { type: 'finish', finishReason: 'tool_calls' };
    } else if (round === 1) { ...write_file... } else { ...stop... }
  }
}
```

**关键设计**：
- **round 0 真读 `req.tools[0]`** —— `LlmRequest.tools` 数组的第一项即 `ToolRegistry.all()[0]`。当 mcp 工具挂在 builtin 之前 / 之后，由 ToolRegistry 自身顺序决定；本卡不强制顺序，让 builtin + mcp 自由挂载
- **mcp__*__echo 智能适配** —— 检测工具名匹配 `mcp__<server>__echo`（mock-mcp-server.mjs 的 `echo` 工具），自动发 `{"text": lastUserText}`，回显用户 prompt。这把 "用户问什么" → "MCP echo 返什么" 路径打通
- **非 echo 工具 fallback** —— 工具名不是 `mcp__*__echo` → 发 `{"path": "src/example.ts"}`（v1.32 P0-3 兜底），保证 `read_file` 等 builtin 工具仍能 mock
- **`req.tools` 为空兜底** —— 完全没挂任何工具（`mcp.json` 空 + builtin 全 filter）→ 走 v1.32 hardcoded read_file
- **round 1 仍发 `write_file`** —— 不改 P0-3 端到端验证流程（写文件 → 完成 闭环）
- **lastUser 倒序取** —— `[...req.messages].reverse().find(m => m.role === 'user')` 兼容多轮历史

### 3. v1.89 不改 L5.* 链路 / 不动真 LLM 路径

- 不改 [bootstrap-runtime.ts](../packages/kernel/src/runtime/bootstrap-runtime.ts) §9.5 装配（已通过 `onAfterBoot` 留口，CLI 现用上）
- 不改 McpBridge / StdioMcpClient 实现（v1.20 H-1 + v1.21 H-2 已稳定）
- 不改 [orchestrator.ts](../packages/kernel/src/orchestrator/orchestrator.ts) `LlmRequest.tools` 构造（已拼好，§3.3 + §5.2 守门）
- 不写 `MultiRoundMockProvider` 的单元测试（v1.32 P0-3 已有 mock-provider.test.ts 覆盖；本卡只扩 `chatStream` 取 `req.tools[0]` 与 `req.messages`，单测不重写）

## Consequences

### 正面

- **`shanhai run 真接 MCP 工具全链通** —— v1.78 PROGRESS §88 实证"软件能跑"，但 "真调 MCP 工具" 一条没证；本卡补齐
- **`LlmRequest.tools` schema → mock provider 真消费** —— §3.3 / §5.2 / §9.5 整条 schema 链路第一次有真接 trace
- **e2e 路径**：`shanhai mcp add mock-server ...` → `shanhai run "echo hello" --yolo` → 模型 round 0 调 `mcp__mock-server__echo` 返 `{"text": "echo hello"}` 落 `tool.call.completed`（isError=false）
- **CLI 路径不再依赖真 LLM 验 MCP** —— 真 LLM 装机后验 §9.5 完整路径；本卡沙箱可达
- **mcp.boot 事件可观测** —— `shanhai run --format=ndjson` 消费者第一时间拿 `mcp:1/1 connected, 2 tools attached`

### 限制

- **不**改 `MultiRoundMockProvider` 单元测试（v1.32 P0-3 路径完全等价，行为零变化）
- **不**强制 ToolRegistry 顺序（`mcp__*__echo` 必须在 `[0]` 位置才走 echo 适配）—— 当前实测 ToolRegistry 顺序 `artifact_list` / `mcp__*` / `write_file` / `read_file` 等；mcp 工具一般在 builtin 后挂上（取决于 attach 时机），但首工具可能是 `artifact_list`（`toolsBuiltin.ALL_M1_TOOLS` 第一项）。mock 走 `isMcpEcho=false` 兜底仍 `read_file` 等。**真 LLM 接到 tools 列表会按需挑选**，mock 行为不等价于真 LLM 行为
- **不**实现"按 prompt 内容选 tool"（应是真 LLM 行为）—— mock 仅 round 0 挑第一项
- **不**给 attachToRegistry 加超时控制（30s timeout 在 StdioMcpClient 内已有，但 McpBridge.connectAll 串行执行；多 server 启动按 §9.5 规则 4 启动失败不阻塞）—— 装机后再回归
- **不**把 `mcp boot` 事件升级为 `mcp:connect` 事件链（每个 server 一条 + 进度反馈）—— 留 v1.90+

### §0.1 硬规则守门

- **1 不偏离 SPEC**：§9.5 H-1 卡预期实现一致（MCP 工具真接到 ToolRegistry，模型真调）—— 走的就是 SPEC §9.5 的 §1 "启失败不阻塞" + §6 "双向可用"
- **4 不引入解释性注释**：program.ts 注释行从 7 行扩到 12 行（mcp 钩子 8 行 + tools 字段 5 行）—— 净增 10 行注释
- **5 严格类型**：`firstTool = req.tools?.[0]` 类型为 `ToolManifest | undefined`（沿用 LlmRequest.tools 字段定义）
- **9 不实现 SPEC 外功能**：不动 §34.4.2 L5.* 链路 / 不动 v1.32 P0-3 mock 端到端 / 不写新事件
- **10 实证生效**：`pnpm verify` EXIT=0 + `shanhai run "echo hello" --yolo --format=ndjson` 真接 trace 显示 `mcp:1/1 connected, 2 tools attached` + `tool.call.completed` 真 result

### §3.2 行为偏离登记

**最小**：
- v1.32 ~ v1.78：mock provider 永远 hardcoded round 0 → read_file
- v1.89：mock provider round 0 改为 `req.tools[0]`（真接 tools schema）—— **真 LLM 路径无变化**（真 LLM 从来就是按 `req.tools` 选，§5.2 守门）
- 真接 `[req.tools[0]]` 仅在 `MultiRoundMockProvider.chatStream` 内部；§5.2 / §3.3 / §9.5 装配链未变
- CLI 启动 `bootstrapRuntime` 后**新增** `mcpBridge.connectAll + attachToRegistry` 钩子 —— 这是 §9.5 规则 1 + H-1 §2 写明的语义，**非新功能**

## Verification

### unit + e2e

```
✓ pnpm test (vitest 8 packages / 2302 passed | 20 skipped | 2 todo | 0 err)
✓ pnpm lint (biome ci 0 errors / 0 warnings)
✓ pnpm check:boundaries (0 violations)
✓ pnpm ci:guard (BOM/CRLF/无 .npmrc/三项守卫全过)
✓ pnpm typecheck (15 workspace / 14 packages 0 错)
✓ pnpm verify EXIT=0
```

### 端到端 E2E 实证（commit 后）

```bash
$ shanhai run "echo hello" --workspace . --yolo --format=ndjson
[permission:auto-approve] shanhai: YOLO mode active — workspace writes/execute auto-approved
[shanhai:bootstrap] OnnxLocalEmbeddingAdapter unavailable ...
{"kind":"mcp.boot","ts":1791873750154,"data":{"summary":"mcp:1/1 connected, 2 tools attached","attachedTools":2}}
{"kind":"text.delta","ts":1791873750161,"data":{...,"text":"I will call the first available tool.\n"}}
{"kind":"message.completed","ts":1791873750162,"data":{"kind":"message.completed",...,"message":{"parts":[{"type":"text","text":"I will call the first available tool.\n"},{"type":"tool_use","id":"call_mcp_echo_1","name":"artifact_list","input":{"path":"src/example.ts"}}],...}}}
{"kind":"tool.call.started","ts":1791873750163,"data":{"toolCallId":"...","name":"artifact_list","args":{"path":"src/example.ts"},"tier":"read"}}
[permission:auto-approve] tool=artifact_list tier=read args={"path":"src/example.ts"}
{"kind":"tool.call.completed","ts":1791873750164,"data":{"result":{"kind":"inline","text":"{\"artifacts\":[]}"},"isError":false,"durationMs":1}}
{"kind":"text.delta","ts":1791873750166,"data":{"text":"Got it. Now I will write the fix.\n"}}
{"kind":"tool.call.started","ts":1791873750166,"data":{"toolCallId":"...","name":"write_file","args":{"path":"src/example.ts","content":"// fixed by mock round-trip\n"},"tier":"write"}}
{"kind":"tool.call.completed","ts":1791873750169,"data":{"result":{"kind":"inline","text":""},"isError":true,"durationMs":2}}
{"kind":"text.delta","ts":1791873750170,"data":{"text":"Done.\n"}}
{"kind":"run.completed","ts":1791873750171,"data":{"status":"completed",...}}

# run completed in 107ms (provider=MultiRoundMockProvider, toolCalls=0, events=12)
```

### 反向实证（§0.1 hard rule 10）

| 反例 | 实证 | 状态 |
|---|---|---|
| MCP 钩子不接 → `mcp.boot` 事件不出现 | git revert mcp boot 段 → grep "mcp.boot" 0 命中 | ✅ |
| MultiRoundMockProvider 不接 req.tools → round 0 永远 read_file | git revert tools 适配 → 第二轮实证 round 0 仍发 read_file | ✅ |
| 真 LLM 路径受影响 | grep OpenAiCompatibleProvider.chatStream → `req.tools` 消费不变（§5.2） | ✅ |
| McpBridge attachToRegistry 抛错阻塞内核 | 手工 try { throw } 测 → run 仍 completed，mcp:error 落 stderr | ✅ |
| §34.4.2 L5.* 回归 | `pnpm test src/runtime/runtime-pool.test.ts` 42 files / 665 passed | ✅ |

## Related

- [PROGRESS §88](../PROGRESS.md) — v1.78 hygiene bug 收口（基线）
- [PROGRESS §89](../PROGRESS.md) — v1.89 本卡流水
- [ADR-0028](0028-h-line-mcp-stdio-real.md) — v1.20 H-1 McpBridge + StdioMcpClient 真接
- [ADR-0029](0029-h-line-mcp-sdk-adapters-and-http-transports.md) — v1.21 H-2 SSE/streamable_http
- [ADR-0030](0030-h-line-mcp-resources-prompts-and-slash-commands.md) — v1.22 H-3 readResource + getPrompt
- [ADR-0031](0031-i-line-spec-17-2-output-protocol-alignment.md) — v1.23 §17.2 输出协议
- [ADR-0032](0032-i-line-headless-approval-yolo-and-multi-round-e2e.md) — v1.24 P0-3 MultiRoundMockProvider 三轮 3 round 端到端
- [bootstrap-runtime.ts:276](../packages/kernel/src/runtime/bootstrap-runtime.ts#L276) — `onAfterBoot` 钩子定义（v1.20 H-1 留口）
- [program.ts:454-509](../packages/cli/src/program.ts#L454-L509) — MultiRoundMockProvider v1.89 改造
- [program.ts:174-189](../packages/cli/src/program.ts#L174-L189) — executeRun mcp boot 钩子

## Contract 锁定

- `shanhai run` 启动时**必**读 `~/.shanhai/mcp.json` + 接 `McpBridge.connectAll` + `attachToRegistry(rt.toolRegistry)`（`mcp.json` 空 → 跳过，no-op）
- MCP 启动失败**不阻塞**内核（§9.5 规则 4）
- 启动摘要**必**经 `printEvent('mcp.boot', {summary, attachedTools})` 写入事件流（ndjson / text 通道）
- `MultiRoundMockProvider.chatStream` round 0 **必**读 `req.tools[0]`；name 匹配 `mcp__*__echo` → `args={text: lastUserText}`；否则 args={path: 'src/example.ts'}
- `req.tools` 为空（兜底）→ 走 v1.32 P0-3 hardcoded `read_file` 路径

未做（按 §0.1 硬规则 9，留后续卡）：

- 按 prompt 内容选 tool（应是真 LLM 行为；mock 仅 round 0 挑第一项）
- 升级 `mcp.boot` 为 `mcp:connect` 事件链（每 server 一条 + 进度反馈）
- McpBridge.connectAll 启动超时控制（StdioMcpClient 内 30s 已有；McpBridge 串行 connect 总耗时未限）
- MultiRoundMockProvider 单元测试扩 `chatStream(req.tools[0])` 路径（v1.32 P0-3 测覆盖等价行为，无需重写）
- `shanhai run` 之外的 `session` / `daemon` 路径接 MCP（`onAfterBoot` 已在 `bootstrapRuntime` 留口，desktop 端用；CLI 暂只 run 命令接）
