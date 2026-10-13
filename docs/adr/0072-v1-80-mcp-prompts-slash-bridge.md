# ADR-0072 — §9.5 规则 6 MCP prompts 端到端接线（desktop registerPrompts + CLI `/mcp__…` 前缀解析）（v1.80）

## Status

已采纳（Accepted） · 2026-10-13 · v1.80

## Context

[PROGRESS §89](../PROGRESS.md)（v1.79 / ADR-0071）闭合了 §9.5 规则 4（MCP 工具入 ToolRegistry）与"mock 真用 `req.tools[]`"，但 §89.11 遗留 **2 件代码层缺陷**，均属 §9.5 规则 6 / §9.8（prompts → 斜杠命令）：

1. **`McpBridge.registerPrompts` 生产层从未被调用** —— 桥接层实现完整（[mcp-bridge.ts:359](../packages/plugins/src/mcp-bridge.ts#L359)，遍历 `conn.prompts` 为每个 prompt 注册 `mcp__<serverId>__<name>` 命令 + 注入真调 `getPrompt` 的 handler），且单测覆盖（[mcp-stdio-client.test.ts:508](../packages/plugins/src/mcp-stdio-client.test.ts#L508)），但：
   - desktop 装配层（[main.ts:233-239](../packages/desktop/src/main/main.ts#L233-L239)）已构造 `mcpBridge` 与 `slashRegistry`，`connectAll` + `attachToRegistry` 都调了，**唯独没调 `registerPrompts(slashRegistry)`**；
   - CLI 无 SlashCommandRegistry，更无从调用。
   后果：**MCP server 暴露的 prompts（如 mock-server 的 `review`）永远无法被用户触发**。§9.5 规则 6 "prompts 映射为斜杠命令"只有链路中段、缺两端。

2. **CLI 无 `/mcp__<server>__<promptName>` 前缀解析** —— CLI headless 对以 `mcp__` 开头的行无任何处理，`mcp__` 仅作为**工具名**出现在 mock provider 里。§9.8 规定"斜杠命令解析在 Renderer 完成、语义执行在内核"，但 headless CLI 需要一个等价的"前缀 → prompt 渲染"入口，否则 `shanhai run` 无法复用 MCP prompts。

PROGRESS §89.11 将本卡列为 **(A 高)** 最高 ROI 遗留项；两件缺陷都**沙箱可达 + 可端到端实证**。

## Decision

### 1. desktop 装配补一行接线（§9.5 规则 6）

[main.ts:239](../packages/desktop/src/main/main.ts#L239) 在 `attachToRegistry` 之后补：

```ts
mcpBridge.registerPrompts(slashRegistry);
```

一次 `connectAll` 后，MCP prompts 即被注册为 `mcp__<serverId>__<name>` 斜杠命令；renderer 经既有 `shanhai.slash.invoke` 通道（[ipc-router.ts:408](../packages/desktop/src/ipc/ipc-router.ts#L408)，ADR-0054 已接线）即可真调 `getPrompt`。无需新增 IPC 通道。

### 2. CLI `/mcp__<server>__<promptName>` 前缀解析（[program.ts](../packages/cli/src/program.ts)）

新增纯函数 `resolveMcpPromptPrefix(rawPrompt, bridge, cfg)`：

- 正则 `^\/?mcp__([a-zA-Z0-9_-]+)__([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$` 识别前缀；
- 命中 → `listPrompts(serverId)` 取声明参数 → `parsePromptTokens(argv key=value)`（复用 [mcp-bridge.ts:489](../packages/plugins/src/mcp-bridge.ts#L489)）→ `getPrompt` → 渲染 `description + [role] text` 文本；
- 返回判别联合：
  - `{ kind: 'resolved', text, serverId, promptName }` → caller 用渲染文本作本轮 user prompt；
  - `{ kind: 'not_found', serverId, promptName }` → 命中前缀但 server 未配置 / prompt 不存在（**§0.4 不静默失败**，caller 报错事件）；
  - `null` → 非 MCP 前缀，原样使用。

bridge 与 config 参数均为 **narrow duck-type**（`McpPromptSourceLike` / `{ servers: ReadonlyArray<{ id: string }> }`），便于单测注入 fake，不依赖完整 `McpBridge`。

`executeRun` 内的装配抽为 helper `attachMcpAndResolvePrompt(rt, rawPrompt, printEvent)`（[program.ts](../packages/cli/src/program.ts)），
把 v1.89 的 `connectAll + attachToRegistry` 与 v1.80 的 prompts 解析合并为**一次 connect**，返回 `effectivePrompt`；
`createSession` 仍用原始 `rawPrompt` 作 title，`startRun` 用 `effectivePrompt`。

`executeRun` 抽出该 helper 的第二个原因：直接内联后其认知复杂度达 **18**（biome `noExcessiveCognitiveComplexity` max 15），lint 阻断。

### 3. §0.4 / §9.5 规则 4 守门

- MCP `connectAll` 失败 → `mcpBridge = null`，仅 `mcp:error …` 摘要事件，run 继续（非阻塞）。
- prompts 解析失败（adapter 抛错）→ catch → `mcp.prompt.error { reason: 'render_failed', message }`，run 继续。
- 前缀命中但 prompt 不存在 → `mcp.prompt.error { reason: 'not_found' }`，run 继续用原 prompt。

新增事件种类：`mcp.prompt`（成功）/ `mcp.prompt.error`（失败），均为 observability 流的一部分。

## Consequences

**正面**：
- §9.5 规则 6 端到端闭环：desktop 侧 `registerPrompts` 真调 + CLI 侧 `/mcp__…` 前缀真解析。
- `shanhai run "/mcp__mock-server__review path=src/a.ts focus=perf"` 在沙箱内即可实证 rendered prompt（`mcp.prompt` 事件 `renderedChars`）。
- 复用既有 `parsePromptTokens` / `formatDescribe` / `getPrompt`，零新增 MCP 协议逻辑。

**负面 / 限制**：
- CLI 只解析 `/mcp__<server>__<prompt>` 形态；§14.6 的 16 个 builtin（`/clear` `/compact` …）与 skill 斜杠命令在 CLI 仍无入口 —— **属 §14.6 续卡范围**，非本卡。
- `registerPrompts` 同 `slashName` 重复注册走 `commands.set` 覆盖（非抛错），多次 connect 的 dedup 仍由 caller 自管（ADR-0030 已注明）。
- desktop 侧接线在沙箱不可实跑（无 GPU/窗口），仅靠类型检查 + 现有 `registerPrompts` 单测间接保证。

## Verification

```
pnpm verify                          EXIT 0
biome ci .                           0 errors / 0 warnings (461 files)
typecheck                            15 workspace 0 错
vitest                               157 files / 2314 passed | 20 skipped | 2 todo (2336)
                                     （较 v1.79 净增 6：resolveMcpPromptPrefix 单测）

# 端到端（沙箱，mock MCP stdio server）
$ SHANHAI_MCP_CONFIG_PATH=<tmp>/mcp.json shanhai run "/mcp__mock-server__review path=src/example.ts focus=perf" --yolo --format=ndjson
{"kind":"mcp.boot","data":{"summary":"mcp:1/1 connected, 2 tools attached","attachedTools":2}}
{"kind":"mcp.prompt","data":{"serverId":"mock-server","promptName":"review","renderedChars":111}}
... run.completed ...

# 错误路径（非静默）
$ SHANHAI_MCP_CONFIG_PATH=<tmp>/mcp.json shanhai run "/mcp__mock-server__nonexistent" --yolo --format=ndjson
{"kind":"mcp.prompt.error","data":{"reason":"render_failed","message":"mcp mock-server prompt not found: nonexistent (code=-32602)"}}
{"kind":"run.completed","data":{"status":"completed"}}   # exit 0（不阻塞）
```

## References

- [SPEC.md](../SPEC.md) §9.5 规则 6 / §9.8 / §14.6 / §19 M4-11
- [ADR-0030](0030-h-line-mcp-resources-prompts-and-slash-commands.md)（MCP resources/prompts + slash 命令桥接设计）
- [ADR-0054](0054-m4-11-slash-commands.md)（M4-11 16 builtin handler + IPC 路由）
- [ADR-0062](0062-m4-04-mcp-management-ui.md)（MCP 管理 UI + McpBridge 装配）
- [ADR-0071](0071-v1-89-mcp-attach-and-tools-loop.md)（v1.89 CLI run MCP 工具真接，本卡之前置）
- [PROGRESS §90](../PROGRESS.md)
