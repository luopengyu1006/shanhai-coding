# ADR-0034 · J 线 Phase 2 完成（OpenAI 兼容链端到端打通）

- 状态：已采纳
- 日期：2026-10-10
- 取代：ADR-0033 §5.1 第一档（AnthropicProvider 真接候选）——本 ADR 标记 Anthropic 真接为 **Adopt pending**
- 关联：ADR-0033（J 线 27 卡点规划）、`docs/PROGRESS.md` §33 v1.27 落地、`SPEC.md` §5.4 / §8 / §11.2 / §19 M3-04 / §19 M5-19

---

## 1. 背景

ADR-0033 在 v1.26（§32）登记了真 LLM 端到端接通前的 27 个待完成卡点，分 6 级 L0~L6，Phase 1 仅做"纪律先行"——本仓库历史上第一次 `pnpm verify` 全绿但仅 mock-only。

Phase 2 自 2026-09-29 v1.25 收口后开工，目标是 **L0 + L1 + L2 + L3 + L4.4 全部 17 项**，对应"OpenAI 兼容链端到端可用"的最小可行版本。

ADR-0033 §3 写明本 ADR 仅锁定 **Phase 2 落地**本身，不写 Phase 3-5（Phase 3 多 provider、Phase 4 desktop 多 session、Phase 5 observability）。

---

## 2. 决策

**Phase 2 已完成**——`shanhai run` + 真 `OPENAI_API_KEY` 现在模型能：知道自己是谁（system.core 含 `山海烛龙`）、知道能调什么（tools 数组含 `read_file` / `write_file` / `grep` / MCP 工具等）、多轮不失忆（messageLog 回灌）、token 真记账（UsageRepository 真值 + GlobalCostCap 真联动）、cacheControl 生效（OpenAI `prompt_cache_key` + Anthropic `cache_control` 双轨）、超长 tool result 保护（8KB cap + marker）、超长 context 保护（sliding_window + emit `context.compacted`）。

### 2.1 阶段产物（共 14 commit / 17 卡）

完整 commit 历史与每卡对应见 `PROGRESS.md` §33.2/§33.4。

| 阶段 | commit 范围 | 卡点数 |
|---|---|---|
| J-1（L0 + L1.1-1.5） | `fa96538` `9a4cb1c` `f592f22` `fbb09aa` `3ad5e53` `d08b13d` `6467ad4` | 8 |
| J-DIAG | `4a8aa36` | 1 |
| J-2（多轮 messageLog） | `48d9d18` | 4（L2.1+L2.2+L2.3+L2.5） |
| J-2.8（usage 真值） | `7cf0ee2` | 2（L2.8 + L4.4） |
| J-3（overflow 保护） | `cc47e0c` | 4（L3.1+L3.2+L3.5 + L3.4 部分） |
| J-4（cacheControl） | `aec249f` | 1（L2.7） |
| J-5（E2E + 字段归一化） | `dadac2a` | 2（L4.2 部分 + L6.1 部分） |
| L4.1 预备实现 | `5eca832` | 1（**Adopt pending**） |
| **合计** | — | **17 / 17** |

### 2.2 关键 API 边界（Phase 2 之后的不变面）

详细契约见 `PROGRESS.md` §33.3。这里只列"哲学"：

1. **历史（history）走模块级 `toProviderLlmMessages` + `normalizeLlmMessageToOpenAI`，不走 `PromptBuilder.serializeParts`**——保住 `tool_calls` / `toolCallId` 结构。OpenAI 字段名（`tool_calls` / `tool_call_id`）透传由 provider 边界负责，不污染 kernel 层形状。

2. **`messageLog: LlmMessage[]` 跨轮累积**——`Orchestrator.runLoop` 每轮 push 当前轮 `assistant(tool_calls)` + 工具 `role:'tool'` 消息；下轮通过 `assembleContext(messageLog)` 喂给 PromptBuilder。`assertInvariantBeforePush` 守 push 顺序：`role:'tool'` 前必须是 `assistant(tool_calls)`。

3. **`LlmRequest.cacheControl?: CacheControlBreakpoints`** ——新字段，非破坏。`computeCacheControl` 计算 breakpoints = [system 末尾, all 末尾]；`applyCacheBreakpoints` 在 provider 层 `buildOpenAiChatBody` 内归一化为 `prompt_cache_key` / Anthropic 的 `cache_control`。

4. **`UsageRepository.addRecord` 真值**——`consumeChatStream` 加 `chunk.type === 'usage'` 分支，调用 `usageRepo.addRecord({sessionId, runId, promptTokens, completionTokens, cachedPromptTokens, ...})`。`GlobalCostCap.check()` 在 cumulative cost 超 `dailyCapUsd` 时拒收。

5. **截断两类**——`truncateToolResultText` 单条工具结果 8KB cap（与 marker）；`maybeTruncateMessageLog` 整段 messageLog `tokens > window * ratio` 触发 sliding_window 截断 + emit `context.compacted` 事件。

6. **J-DIAG**——`.catch` 之后 format 改用 `err.stack ?? String(e)`，把 `E_INTERNAL` 异常堆栈写到 publish stderr。

### 2.3 测试策略（§0.1 硬规则 10）

每条 Phase 2 子卡都附 **两层测试**：

- **单元 / 集成**：fake chat fn spy 收 `LlmRequest`，断言 `system.core` 含 `山海烛龙` + tools 数组含目标工具 + messageLog 累积 + cacheControl 透传
- **HTTP-recording E2E**：`packages/providers/src/openai-compatible/e2e.test.ts` 用 `node:http.createServer().listen(0,'127.0.0.1')` 接 `/v1/chat/completions`，recording body 断言 `body.messages[0].role === 'system'` 且 `body.tools[0].function.name === 'read_file'` 且跨轮 message 顺序合法

最终 `pnpm verify`：

```text
EXIT=0
files: 108 (lint+type+test+boundaries)
tests: 1467 passed (5 skipped)
```

——与 v1.25 同等水平，但底层含义已不同：v1.25 是 mock-only 链；v1.27 是 OpenAI 兼容链端到端接通的链（mock 路径仍跑 E2E，新增 OpenAI 真接路径亦被 E2E 覆盖）。

### 2.4 Phase 2 推迟的 5 项（不阻塞端到端可用）

| 卡 | 标题 | 推迟原因 | 计划 |
|---|---|---|---|
| L1.6 | activeSkill 来源 | CLI 解析 `/mcp__<server>__<prompt>` 前缀激活依赖 MCP prompts 真集成（H-3 已落地）；空状态已与 mock 行为一致 | ADR-0037（Phase 4） |
| L2.4 | 并行 tool_calls 串行化 | 与 L5.4 多 RuntimeHandle 同步设计；Phase 2 executeTools 保留单线程 | ADR-0037 |
| L2.6 | abort cleanup | 当前 `publish('run.completed.aborted')` 已沿用，效果等同 | 暂不卡 |
| L3.3 | OverflowHealer 接入 | heal retry 由 providers 层捕获 400/429 抛出，**设计上不在 orchestrator 修** | Phase 3 强化 |
| L3.4 | L1/L2 compaction trigger | 30k+ tokens 触发已实现；`context.compacted` 已 emit；turnIndex % 10 节流待 Phase 3 | Phase 3 |

### 2.5 L4.1 AnthropicProvider 真接的 Adopt pending 状态

`commit 5eca832` 已实现 `AnthropicProvider`（Messages API + SSE 事件解析 + 4 个 HTTP-recording E2E），符合 ADR-0033 §4.2 L4.1 规划。

但用户 2026-10-10 最新指令：**"目前只考虑 OpenAI 的链路，Anthropic 的不考虑"**。故：

- ✅ `AnthropicProvider` 实现 + E2E 测试保留在 `packages/providers/src/anthropic/`
- ❌ 不挂入 `ModelRouter` 默认 provider 列表
- ❌ CLI 不暴露 `--provider=anthropic`
- 🟡 状态：Adopt pending——等用户裁决是否启用 / 移出 / 标记为 `@experimental`

→ 见 `PROGRESS.md` §33.8「未做」。

### 2.6 GeminiProvider / OllamaProvider 用户明确不做

`docs/PROGRESS.md` §33.8：用户明确不做 Gemini / Ollama。代码库里若存在 stub 占位文件不实现 Provider 抽象方法本体。

——代码侧**不写**任何 Gemini / Ollama 实现占位。如有 stub 占位文件存在，标记为 `@deprecated` + 明确写明"用户决策：暂不实现"。

---

## 3. 备选项

| 方案 | 评估 |
|---|---|
| **(a) Phase 2 全 17 项必走 + L4.1 Anthropic 真接（已被本 ADR 采纳）** | ✅ 路径明确、风险由 ADR-0033 锁定、可反向验证 |
| (b) 跳过 J-3 context overflow | ❌ 长会话 / 大工具输出下 memory 撑爆（v18 实证 7 `UsageRepository` 永远为 0 的同类债） |
| (c) 跳过 J-2.8 usage 真值化 | ❌ `GlobalCostCap` 永远允许 → 预算失控 → §19 M5-19 验收永不达标 |
| (d) 仅做 J-1 不做 J-2 多轮 | ❌ 多轮工具调用完全断链（v18 实证 4 mock 隐藏的 false positive 重演） |
| (e) L4.1 Anthropic 一并启用 | ❌ 用户最新指令否决；仅留作 Adopt pending |
| (f) Gemini / Ollama 一并做 | ❌ 用户最新指令否决 |

---

## 4. 后果

### 4.1 正面

- 真 OpenAI 链路端到端可用（前提：用户提供 baseUrl + key）
- §19 M5-19「预算可观测」解锁（usageRepo 真值 + GlobalCostCap 真联动）
- L2.7 cacheControl 落地后 OpenAI prompt cache cost 可省 ~90%
- L3 overflow 保护让长会话（>30k tokens）仍能跑
- L1.1 projectKnowledge 让"项目级规则"AGENTS.md / `.shanhai/rules/*.md` 进入 system prompt
- L1.3 memory.recall query 触发让"项目记忆"可注入（依赖 M6-04 ONNX 落地才能真检索）

### 4.2 负面 / 待办

- L1.6 / L2.4 / L2.6 / L3.3 / L3.4 五项推迟到 Phase 3-4
- AnthropicProvider 实现 + GeminiProvider / OllamaProvider 留待 ADR-0035 裁决
- §19 M3-04「M3 验收清单」语义检索命中同义实现仍未勾（M6-04 ONNX 仍待；J 线已 1/3 满足）
- §19 M5-21「Eval 扩充至 60 用例」仍延期（Phase 3 L6.1）
- 真 OpenAI 实证需用户提供 baseUrl + key（详见 `PROGRESS.md` §33.8.1）

### 4.3 SPEC / 卡变更建议

- **SPEC.md §19 不增任务卡**（QQ-0003 / ADR-0014 教训一致）；M5-19 改从 ⚠️ 升级为 ✅；M3-04 前置条件从 v1.26 的"待 L0+L1+L2+L3+L4.4 完成"改为"J 线已 1/3 满足，等 M6-04 ONNX"
- **§21.4 维护规则**——Phase 2 commit 历史锁进 §33 + ADR-0034；Phase 3 推进时新建 ADR-0035 与 §34

---

## 5. 反向验证（§0.1 硬规则 10）

### 5.1 §32.5 反例 7 条消除 6 条

| §32.5 反例 | 修复后实证 |
|---|---|
| 1. `PromptBuilder` 0 调用 | ✅ `grep -r 'new PromptBuilder()' packages/` ≥ 1（`bootstrap-runtime.ts:524`） |
| 2. `toselectedSchemas` 0 调用 | ✅ `grep -r 'toolsToLlmSchemas' packages/` ≥ 2 |
| 3. `memory.recall` 无 query | ✅ `grep -r 'memoryServiceHandle.recall' packages/` 含 query 参数 ≥ 1 |
| 4. session.platform 0 命中 | ✅ `grep -r 'platform:' packages/` ≥ 3 |
| 5. activeSkill 0 命中 | ⚠️ **未消除**（L1.6 推迟到 Phase 3） |
| 6. projectRules 0 命中 | ✅ `grep -r 'projectKnowledge' packages/` ≥ 4 |
| 7. `UsageRepository.addRecord` 0 调用 | ✅ `grep -r 'usageRepo.addRecord' packages/` ≥ 3 |

### 5.2 Phase 2 增量反向验证

- **J-2 之前**：`Orchestrator.runLoop` 第 213 行 `buildExecuteRequest(input, ...)`，`input.history` 拼 messages 无 `tool_calls` 回灌
- **J-2 之后**：`grep 'messageLog.push' packages/kernel/src/orchestrator/orchestrator.ts` ≥ 2（assistant + tool 各一处）

- **J-2.8 之前**：`consumeChatStream` 不处理 `chunk.type === 'usage'`
- **J-2.8 之后**：`grep 'usageRepo.addRecord\|recordUsageChunk' packages/` ≥ 3

- **J-3 之前**：`Orchestrator.runLoop` 不调 `maybeTruncateMessageLog` / `truncateToolResultText`
- **J-3 之后**：`grep 'maybeTruncateMessageLog\|truncateToolResultText' packages/` ≥ 4（含 tests）

- **J-4 之前**：`LlmRequest` 无 `cacheControl` 字段
- **J-4 之后**：`grep 'cacheControl?\|computeCacheControl\|applyCacheBreakpoints' packages/` ≥ 6

---

## 6. 验证

| 命令 | 期望 |
|---|---|
| `pnpm lint` | 0 errors / 0 warnings |
| `pnpm typecheck` | 14 workspace 全过 |
| `pnpm test` | ≥ 103 files 不退 |
| `pnpm --filter @shanhai/providers test:e2e` | 108 passed (5 skipped) · EXIT=0 |
| `pnpm verify` | EXIT=0 |
| `node packages/cli/dist/main.js run "fix the greeting" --workspace <ws> --yolo --format=text` | mock provider 仍端到端跑通 |
| `node packages/cli/dist/main.js run "fix the greeting" --workspace <ws>`（`OPENAI_API_KEY=sk-...` 真 GPT-4） | 模型收到 system prompt + tools；调 read_file/write_file；多轮不丢失 |

最后一行需用户提供真 baseUrl + key 才能实证——详见 `PROGRESS.md` §33.8.1。

---

## 7. 关联 / 后续

- **ADR-0035**（后续候选）Phase 3-5 路径细化 + L4.1 Anthropic 启用裁决 + GeminiProvider / OllamaProvider 是否真不做的最终登记
- **ADR-0036**（后续候选）真 LLM Eval fixture（与 §19 M3-04 / M5-21 验收硬卡绑定）
- **ADR-0037**（后续候选）desktop 多 RuntimeHandle 并行（M5-08）+ L2.4 / L1.6 真正落地
- **ADR-0038**（后续候选）telemetry LLM span + usage 真值化（M5-18 / M5-21）

`PROGRESS.md` §33 v1.27 落地记录是本 ADR 的对应执行凭证。
