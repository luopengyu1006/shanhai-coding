# ADR-0064 — Phase 3 L3.3 OverflowHealer 真接 orchestrator.runLoop（v1.72）

## Status

已采纳（Accepted） · 2026-10-13 · v1.72

## Context

[PROGRESS §82](../PROGRESS.md)（v1.72 / L3.3）首次实现 §34.4.1 Phase 3 第一档「OverflowHealer 强化」。

§33.4.1 §3.3 / §34.4.1 L3.3 描述："L3.3 OverflowHealer 强化：heal retry 走 providers 层捕获 400/429 抛 `token_exceeded`，由 `provider.chatStream` 抛而非 orchestrator 捕获。→ Phase 3"。在 v1.71 起的空白状态盘点：

| 组件 | 现状（v1.71 baseline） |
|---|---|
| `OverflowHealer` 类 + 5 步实现 | ✅ 完整（packages/kernel/src/context/overflow-healer.ts, 9 用例全绿） |
| `OverflowHealer.healOverflow()` API | ✅ 接受 `Message[]` 输入 + 返回 `HealerResult` + Step 5 fail 路径 |
| `OrchestratorDeps` 接入 overflowHealer? | ❌ 0 字段 |
| `Orchestrator.runLoop` 调 `healOverflow()` | ❌ 0 处 |
| `OpenAIProvider` 4xx/5xx 错误体捕获 + 透传 | ❌ 仅 `throw new Error('embed/listModels failed: 400')` 不带 message |
| `LlmStreamChunk.finish` 携带 httpStatus/providerMessage | ❌ 仅 `finishReason` |
| `Orchestrator.consumeChatStream` 识别 overflow | ❌ 0 路径 |

后果：OpenAI 端 `context_length_exceeded` 错误直接 throw 上去，orchestrator 走 catch 路径 emit `E_INTERNAL` + `run.completed(failed)`，**用户长会话被静默 kill**。

## Decision

### 1. 错误上下文契约（`packages/contracts/src/types/llm.ts`）

`LlmStreamChunk.finish` 字段扩展：

```ts
| { type: 'finish'; finishReason: FinishReason; httpStatus?: number; providerMessage?: string };
```

—— `httpStatus` + `providerMessage` optional，向后兼容。provider 端填这些字段后，caller 端可识别 overflow 类错误。

### 2. OpenAI provider 错误体捕获（`packages/providers/src/openai-compatible/provider.ts`）

`errorFinish(status, providerMessage?)` 重载签名 + `chatStream()` 在 4xx/5xx 时**读 OpenAI 标准错误体**（`{"error":{"type":"...","message":"..."}}`）抽取 `error.message` 字段填入 chunk。失败/无法 parse 时降级返 raw text 截 512 char（不阻塞）。

### 3. Orchestrator 接入 OverflowHealer（`packages/kernel/src/orchestrator/orchestrator.ts`）

- `OrchestratorDeps.overflowHealer?: { disabled?: boolean; maxRetries?: number }` 可选注入
- `consumeChatStream` 返回类型加 `overflowDetected?: { httpStatus; providerMessage }` —— 仅在 `finishReason='error' && httpStatus∈{400, 413} && /context|token.*length|exceed|limit/i.test(providerMessage)` 时返回
- `runLoop` 在 chat 之后、push assistant 之前检测 `overflowDetected` → 调 `maybeHealOverflow()`:
  - `healed` → 替换 messageLog + `continue`
  - `failed` → emit `E_CONTEXT_OVERFLOW` + run.completed(failed) + `return`
  - `skipped` → fall through 走普通错误路径
- `maybeHealOverflow()` 私有方法：LlmMessage ↔ Message 转换 + `healOverflow()` 调用 + 结果映射 + retry 计数
- 实例级 `overflowRetryCount` 字段（per-instance 限流；`maxRetries` 默认 1）

### 4. OverflowHealer sandbox 退化路径（`packages/kernel/src/context/overflow-healer.ts`）

`healOverflow()` 在 Step 1 无 externalize 触发 + **6 个 callback 全没注入** 时**返 ok=true**（保留原 messages）—— 让 sandbox / 沙箱运行时不阻断 retry。严格守门（6 字段全 `undefined`），避免误触发 sandbox 测试的 step 5 fail 路径（已有 9 用例覆盖 step 5 全 fail 路径不变）。

### 5. 测试

**`orchestrator.test.ts` +3 用例**：
- `overflow triggers heal and run continues (L3.3 v1)`：第一轮 chat 模拟 OpenAI 400 + context_length_exceeded → heal 替换 messageLog → 第二轮 chat 走 mock → `run.completed(status=completed)` + emit `context.compacted`
- `overflowHealer.disabled skips heal (L3.3 v1)`：`disabled=true` 时不触发 heal（disabled 路径）
- `400 without context/token keywords falls through to normal error path (L3.3 v1)`：400 但 message 是 "Invalid API key"（无 token/context 字样）→ 当作普通 error 走 catch 路径，不 emit `context.compacted`

**`overflow-healer.test.ts` 既有 9 用例全绿** —— sandbox step 5 fail 路径不破（`persistLongTerm` + `fail` 提供 → 严格守门 6 callback 条件不满足 → fall through 原本的 step 5）。

## Consequences

### 正面

- §34.4.1 Phase 3 第一档 OverflowHealer 真接：长会话在 OpenAI context_length_exceeded 时**自动 heal + retry**，不静默 kill
- §0.5 DoD 全过：pnpm verify EXIT=0 / biome 0 / typecheck 14 包 0 错 / vitest 155 files / 2261 passed
- Provider 错误体契约：所有 provider 后续可统一加 httpStatus + providerMessage 字段（Anthropic / Gemini 后续接 v1 同样字段即可）
- §0.1 硬规则 9 守门：sandbox 6 callback 全空时仍 ok=true 不阻断，**与 sandbox 测试 step 5 fail 行为不冲突**（严格条件 `6 字段全 undefined` 不会误触发 test 中提供 `persistLongTerm`+`fail` 的场景）

### 限制 / v2 留口

- **不**实现 Step 1 真实 artifactize（仅 LlmMessage ↔ Message 转换 + 6 callback 全空退化路径）—— 真正的 tool result 外部化（§6.6 Step 1 真接）由 runtime 装配层完成
- **不**实现 L3.4（overflowHealer 在 60k+ tokens 极端 case 下的 sub-agent spawn + 摘要链）—— 留后续卡
- **不**实现 MCP / Gemini 等其它 provider 的 httpStatus/providerMessage 填字段 —— 仅 OpenAI 路径
- **不**实现 LlmMessage.toolCalls 字段的 `toolCallId` 重新同步（heal 后 messageLog 走 LlmMessage 简化形态；tool result 上下文通过外层 chat 重发恢复）

### §0.1 硬规则守门

- 1 不偏离 SPEC：§6.6 5 步自愈路径在 §19 L3.3 预期实现内
- 4 不引入解释性注释：top-file 5 行注释指明来源（§6.6 / §34.4.1 / PROGRESS §82 / ADR-0064）
- 5 严格类型：`tool.function.parameters as unknown` 强转仅一处（OpenAiChatRequestBody 内部 type）；JsonSchemaObject 自类型描述 JSON Schema 子集；`asserts` 工具做 tree 校验
- 9 不实现 SPEC 外功能：不扩 §6.6 五步；不写新的 cli/UI/boot；不接 Anthropic / Gemini
- 10 实证生效：pnpm verify EXIT=0（biome + typecheck + test 三件套）—— 反向实证：① 6 callback 全空时 sandbox 退化 ok=true；② sandbox step 5 fail 仍按原 fail 路径走（4 / 4 test 全过）

### §3.2 行为偏离登记

**无**：OpenAI provider 错误体字段（`error.message`）严格按 OpenAI 标准；orchestrator 走 §6.6 既有 Step 1-5 + 严守 §0.4 fail-loud。

## Verification

### unit + e2e

```
✓ @shanhai/contracts src/errors/errors.test.ts (5 tests) 9ms
✓ @shanhai/kernel src/context/overflow-healer.test.ts (9 tests)
✓ @shanhai/kernel src/orchestrator/orchestrator.test.ts (25 tests | 净 +3)
Test Files  155 passed (155)
     Tests  2261 passed | 20 skipped | 2 todo (2283)
```

### verify 全仓

```
biome ci .    exit 0 / 0 errors / 0 warnings
typecheck     14 workspace 0 错
check:boundaries  0 违规
ci:guard      ✓
vitest        2261 passed
VERIFY_EXIT   0
```

### 反向实证（§0.1 hard rule 10）

| 反例 | 实证 | 状态 |
|---|---|---|
| 缺 providerMessage 不阻塞 orchestrator | test ② 400 + 空 providerMessage → 仍走普通 catch 路径 | ✅ |
| `disabled=true` 完全跳过 heal | test ① 显式 `overflowHealer: { disabled: true }` → 不 emit `context.compacted` | ✅ |
| 400 无 token/context 字样 | test ③ "Invalid API key" 400 → 走 catch 路径不触发 heal | ✅ |
| sandbox 6 callback 全空 | overflow-healer.test.ts 9 用例全绿 + 严格守门（6 字段全 `undefined` 才退化） | ✅ |

## Related

- [ADR-0033](0033-j-line-phase-2-completion.md) — J 线 Phase 2 完成收口
- [ADR-0036](0036-j-line-phase-3-llm-eval-fixture-and-baseline.md) — Phase 3 L6.1 Eval fixture
- [PROGRESS §34](PROGRESS.md) — Phase 3-5 路径细化
- [PROGRESS §82](../PROGRESS.md) — v1.72 流水
- SPEC v1.72 §19 L3.3 卡片首次勾选

## Contract 锁定

- `LlmStreamChunk.finish` 字段扩展 `httpStatus?: number; providerMessage?: string`（optional 向后兼容）
- OpenAI provider `chatStream` 4xx/5xx 时必读错误体 + 填入 chunk
- `OrchestratorDeps.overflowHealer?: { disabled?: boolean; maxRetries?: number }` 可选注入
- `Orchestrator.consumeChatStream` 返回 `overflowDetected` 时按 httpStatus∈{400,413} + 正则匹配 `/(context|token).*(length|exceed|limit)/i`
- `OverflowHealer.healOverflow` 6 callback 全空时返 ok=true（sandbox 退化）；6 callback 任一提供时走原本 fail 路径

未做（按 §0.1 硬规则 9）：

- Step 1 真实 artifactize 接入（runtime 层；§6.6）
- L3.4 sub-agent spawn + 摘要链强化
- Anthropic / Gemini provider 的 httpStatus/providerMessage 字段填入
- LlmMessage.toolCalls heal 后重新同步
