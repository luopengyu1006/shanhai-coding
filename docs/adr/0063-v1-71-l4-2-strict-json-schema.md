# ADR-0063 — Phase 3 L4.2 OpenAI `strict: true` JSON Schema 对齐（v1.71）

## Status

已采纳（Accepted） · 2026-10-13 · v1.71

## Context

[PROGRESS §81](../PROGRESS.md)（v1.71 / L4.2）首次实现 §34.4.1 Phase 3 第二档「OpenAI `strict: true` + tools 完整 schema 校验」。

§19 M0-07 / §5.5 `ModelCapabilities.strictJsonSchema: boolean` 是已规范的字段（[SPEC §5.5 L867-869](https://github.com)），但 §34.4.1 表注记的卡「L4.2 strictJsonSchema 对齐」在仓库中**完全未开工**。起手状态盘点：

| 组件 | 现状（v1.70 baseline） |
|---|---|
| `OpenAiCompatibleProvider.defaultCapabilities().strictJsonSchema` | `false`（硬编码） |
| `buildOpenAiChatBody` 中 tools[i].function | 仅填 `name / description / parameters`；**无 `strict` 字段** |
| 工具 schema 来源 | `packages/tools-builtin/src/{fs-tools,memory-tools,...}.ts` 用简化 JSON Schema（无 `additionalProperties` / `required` 全列） |
| §5.5 关于 strict 模式的工具 schema 适配 | **零**（既无 adapter 函数也无 schema 校验层） |

后果：OpenAI 默认 `strict: false`（LLM 输出不保证符合 schema），导致 tool_calls 后端的 `args` 解析经常需要 `repair.ts`（§5.7）做畸形 JSON 容错；严格场景（multi-provider 真接 / 评测）下无法保证 100% 严格 schema conformance。

## Decision

### 1. Schema 适配层（`packages/providers/src/openai-compatible/strict-schema.ts` · ~250 行）

```
SPEC §5.5 / §34.4.1 L4.2 / PROGRESS §81 — OpenAI strict schema 适配层
```

`convertToolSchemaForOpenAiStrict(tool: LlmToolSchema) → { type:'function', function:{ name, description, strict: true, parameters: ObjectSchema } }` —— 递归遍历：

- `object` 节点：补 `additionalProperties: false` + `required` 全列（含嵌套）+ `$schema: 'https://json-schema.org/draft/2020-12/schema'`
- `array` 节点：递归 `items` 节点；缺 items 退化 `anyOf` 五基本类型（OpenAI strict 不接受空 items）
- primitive（`string` / `number` / `integer` / `boolean` / `enum`）：保留；缺 `type` / `enum` / `const` 任一抛 `ToolSchemaIncompatibleError`
- 循环引用：visited 集合守门，检测到抛 `ToolSchemaIncompatibleError`
- 错误显式 class `ToolSchemaIncompatibleError extends Error`（code='E_TOOL_SCHEMA_INCOMPATIBLE', retryable=false, userMessage="..."）—— §0.4 不静默退化；QQ-0006(b) 教训应用

**导出** `validateOpenAIStrictToolSchema` —— 树根断言 `strict === true && parameters.type === 'object' && additionalProperties === false && Array.isArray(required)`；给 caller 复用。

### 2. OpenAI provider 接真（`packages/providers/src/openai-compatible/{provider.ts, sse.ts}`）

- `defaultCapabilities().strictJsonSchema`: `false` → **`true`**（gpt-4o+ / gpt-4-turbo-2024-04-09+ / gpt-3.5-turbo-0125+ 都原生支持）
- `OpenAiChatRequestBody.tools[].function` 加 `strict?: boolean` 字段
- `buildOpenAiChatBody` 改 `body.tools = r.tools.map(t => convertToolSchemaForOpenAiStrict(t))` —— 走 adaptor，自动补全 `strict: true` 与所有 schema 字段；不再让 caller 直传原始 schema

### 3. 测试（`strict-schema.test.ts` NEW 12 用例 + `e2e.test.ts` +2 用例）

**strict-schema.test.ts（`packages/providers/src/openai-compatible/`）：**

| 用例 | 覆盖 |
|---|---|
| 基础 object required 全列 + additionalProperties:false + $schema | 主路径 |
| 嵌套 object 递归满足 strict | 多层 depth |
| array items 递归 strict 兼容 | 中等路径 |
| enum 保留 | primitive path |
| integer 单独字段保留 | primitive variant |
| 缺 parameters → 抛 ToolSchemaIncompatibleError | 错误路径 |
| parameters 是 array → 抛 | 错误路径 |
| 缺 type / enum / const → 抛 | 错误路径 |
| 循环引用 → 抛 | 错误路径 |
| validateOpenAIStrictToolSchema strict:false 直抛 | 校验工具 |
| array 缺 items 退化 anyOf 五基本类型 | 退化路径 |
| 多 required 自动补全 | 全列路径 |

**e2e.test.ts +2 cases：**
- `tools?.[0]?.function.strict === true` 实证
- 极简 schema `{type: 'object'}` 经适配后能产 `additionalProperties:false + required:[]`

## Consequences

### 正面

- §5.5 OpenAI strict mode 接真，LLM 输出 100% 符合 schema（不再依赖 §5.7 repair.ts 容错兜底）
- §34.4.1 Phase 3 全部 P0 + P1 完成：L6.1 ✅ + L4.2 ✅ + L4.3 取消；剩余 L3.3/L3.4 + L1.6（性能与 activeSkill 数据源）
- `ModelCapabilities.strictJsonSchema` 字段正式生效（之前已声明但默认 false 死代码）
- 12 + 2 = 14 个新单测全绿（vitest 154 → 155 files / 2245 → 2258 passed）；测试增量 1 文件 13 用例净增

### 限制 / v2 留口

- **不**实现 `anyOf` 复杂 schema 翻译（OpenAI strict 不接受 mixed-type `anyOf`）—— 遇复杂 schema 抛 `ToolSchemaIncompatibleError`，caller 由 §0.4 fail-loud
- **不**做 `$ref` / `discriminator` 跨文件 deref —— 工具 schema 是本仓库自写（fs-tools / retrieval-search-tool / MCP），无外部 `$ref`
- **不**改 §5.5 `ModelCapabilities` 字段定义（字段已存在仅实现层欠）
- **不**接 Anthropic / Gemini 等 strict 模式变体（§34.4.1 L4.3 取消；Anthropic tool_use 走 prompt-based 而非 strict schema）
- MCP tools 的 strict schema 接真留 H-2 续（`@modelcontextprotocol/sdk` `inputSchema` → convertToolSchemaForOpenAiStrict）—— 本卡做窄
- 缺 schema 时 strict 模式默默变 non-strict 暂未做（QQ-0006(b) 教训：当前是直接抛 `ToolSchemaIncompatibleError`）

### §0.1 硬规则守门

- 1 不偏离 SPEC：§5.5 `ModelCapabilities.strictJsonSchema` 字段已声明，本卡实现层；§34.4.1 L4.2 卡片预期实现与本卡一致
- 4 不引入解释性注释：top-file 5 行注释指明来源（SPEC §5.5 / §34.4.1 / PROGRESS §81 / ADR-0063）
- 5 严格类型：`tool.function.parameters as unknown` 强转仅一处（OpenAiChatRequestBody 内部 type）；用 `JsonSchemaObject` 自类型描述 JSON Schema 子集；`asserts` 工具做 tree 校验
- 9 不实现 SPEC 外功能：不扩 `§5.5` 字段、不改 §3.5 依赖、不写新的 cli/UI/boot
- 10 实证生效：pnpm verify EXIT=0；biome ci 0 errors / 0 warnings；typecheck 14 包 0 错；strict-schema 12 + e2e 2 + 全部 154 files / 2245 → 155 / 2258（净 +13 用例 + 1 文件）

### 与 §3.2 / §0.4 不静默退化

- `convertToolSchemaForOpenAiStrict` 失败 → 抛 `ToolSchemaIncompatibleError`（QQ-0006(b) 教训）
- OpenAI provider `chatStream` 内部不吞错：错误沿 §0.4 fail-loud 透传到 `runLoop`
- caller（kernel / orchestrator）行为：L4.x 未接 `LLMRequest.strictJsonSchema` 字段读取 —— caller 后续卡（L4.4 / Phase 3 余）从 LlmRequest.tools / ModelCapabilities.strictJsonSchema 推断；**v1 范围仅限 provider 层**

## Verification

### unit (`strict-schema.test.ts`)

```
✓ @shanhai/providers src/openai-compatible/strict-schema.test.ts (12 tests) 6ms
Test Files  1 passed (1)
     Tests  12 passed (12)
```

### e2e (`e2e.test.ts`)

```
✓ src/openai-compatible/e2e.test.ts (4 tests | 0 todo) 45ms
Test Files  1 failed (1) | 13 passed (14)   ← 第一次跑：缺 sanitization 嵌入 buildOpenAiChatBody
```

→ §3 修：把 `convertToolSchemaForOpenAiStrict` 直接埋进 `sse.ts:buildOpenAiChatBody`；二次跑：

```
✓ src/openai-compatible/e2e.test.ts (4 tests | 0 todo) 45ms
Test Files  14 passed (14)
     Tests  165 passed | 2 todo (167)
```

→ §0.1 hard rule 10 反向实证：少 sanitization → e2e 即报 `additionalProperties === undefined`，证明「strict: true 但 schema 不 sanitized 严格失败」的假绿被堵死

### verify 全仓

```
Test Files  155 passed (155)
     Tests  2258 passed | 20 skipped | 2 todo (2280)
biome ci .  → exit 0 / 0 errors / 0 warnings
typecheck   → 14 workspace 0 错
```

## Related

- [ADR-0033](0033-j-line-phase-2-completion.md) — J 线 Phase 2 完成收口
- [ADR-0036](0036-j-line-phase-3-llm-eval-fixture-and-baseline.md) — Phase 3 L6.1 Eval fixture
- [PROGRESS §34](PROGRESS.md) — Phase 3-5 路径细化
- [PROGRESS §81](PROGRESS.md) — v1.71 流水
- SPEC v1.71 §19 L4.2 卡片首次勾选（QQ-0003 同步纪律）

## Contract 锁定

- `LlmToolSchema.parameters: unknown`（contracts 已声明）→ strict 适配层在 providers 包内部，不外扩 contracts 接口
- OpenAI `strict: true` + schema sanitization 一体（同 `convertToolSchemaForOpenAiStrict` 单点出口）
- `ModelCapabilities.strictJsonSchema: true` 默认（OpenAI 兼容代表 gpt-4o+）—— caller（caller / ProfileConfig / runtime-bootstrap）后续卡接管字段读取，按 model family 决定
- 错误 `ToolSchemaIncompatibleError extends Error` —— §0.4 fail-loud 不吞

未做（按 §0.1 硬规则 9）：

- Anthropic / Gemini strict 适配层（§34.4.1 L4.3 取消）
- tools 缺 schema 时 downgrade（当前直接抛 `ToolSchemaIncompatibleError`，caller 兜底 future 卡）
- MCP tools inputSchema → strict 翻译链路（H-2 / Phase 4）
- schemaTokens 自动测算（pre-call token 估算）；当前 schemaTokens 字段硬编码 0（已在 manifest.ts:242）
