# ADR-0093 · openai-compatible strict 工具 schema 按工具级降级，而非整体失败

- 状态：已采纳（Accepted）
- 日期：2026-11-17
- 决策者：Kernel / Providers Team
- 关联：ADR-0018（显式降级不静默）、[PROGRESS §81] / ADR-0063（strict 适配层）、QQ-0006(b)（输出面不静默降级）、ADR-0090~0092（浏览器链路）
- 标签：providers / openai-compatible / tools / strict-mode / mcp

## 1. 背景

openai-compatible 适配器对 tools 全量应用 OpenAI `strict: true`（[PROGRESS §81] / ADR-0063）：`convertToolSchemaForOpenAiStrict` 把仓库内工具 schema 转成 strict 兼容形状，不可转换时抛 `ToolSchemaIncompatibleError`，此前该错误直接把整个请求打死。

真实会话踩雷（2026-11-17）：`browser_plan` / `browser_run` / `browser_task` 的 `program` 参数是 `z.unknown()`（free-form Program IR，**服务端宽容校验是有意设计**——`browser_plan` 的职责就是收草稿、返回 warnings）。该节点在 JSON Schema 中无 `type`，strict 转换抛错 → MiniMax-M3.1-Flash executor 的 run 在 **0 token** 处 `E_INTERNAL`，浏览器任务链路完全不可用。eval（零 LLM）与 kernel 测试（MockProvider）都不经过这条转换路径，所以此前一直没暴露。

## 2. 备选项

| 方案 | 评估 |
|---|---|
| A. 维持整体失败（现状） | 一个松散工具（含用户自配的第三方 MCP server）打死全部工具，代价不成比例；strict 在协议上根本无法表达「任意值」 |
| B. 把 free-form 工具的 schema 改成 JSON 字符串转义 | 可 strict 化，但把 Program IR 序列化成字符串严重损害模型侧 ergonomics，且 browser_guide 工作流文案、既有会话语义全要改 |
| C. 给 program 定义封闭式 strict schema | strict 要求全字段 required + closed object，模型被迫吐全 null 字段、禁止探索性草稿——与「服务端宽容校验」设计冲突 |
| D. **按工具级降级**：仅不可转换的工具以非 strict 下发（参数透传 + warn 日志），其余保持 strict: true | 语义正确（宽容校验类工具本就不需要 strict 保护）、比例恰当、显式可见 |

选 **D**。

## 3. 决策

1. `strict-schema.ts` 保持 fail-loud 契约不变（不可转换仍抛 `ToolSchemaIncompatibleError`）。
2. `sse.ts` 的 `buildOpenAiChatBody` 按工具 catch 该错误：仅该工具按非 strict 下发（`strict` 字段缺省 = OpenAI 标准函数调用；兼容端忽略该字段），参数**原样透传**（缺 `parameters` 时兜底 `{type:'object'}`），打一次性 `[shanhai:strict-schema]` warn 日志（含工具名 + 原因 + ADR 引用）。
3. 其余可转换工具保持 `strict: true`，不做全局降级。
4. **边界（与 QQ-0006(b) 的关系）**：QQ-0006(b)「不静默降级」针对输出面（response_format / JSON schema）——那里仍 fail-loud；本决策只作用于输入面（tools），且是带日志的**显式**降级（ADR-0018 纪律），不是静默。
5. 仓库自有工具的 schema 仍应尽量 strict 兼容（适配层的目标不变）；本决策是防御第三方/有意 free-form schema 的安全网。

## 4. 后果

- 正面：浏览器 plan/run/task 链路对真实 LLM 可用；用户自配 MCP server 的松散 schema 不再打死整个 run；降级可见（warn 日志可追踪）。
- 负面：个别工具失去 strict 模式的参数保证——对这些工具本就没有 strict 可言（协议限制），损失为零；warn 日志在多工具多轮场景可能重复，可接受。
- 约束：透传分支不改写参数（不做「尽量修一下」——那是静默改语义，ADR-0018 禁止）。

> AI生成
