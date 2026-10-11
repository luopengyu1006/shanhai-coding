# ADR-0035 · J 线 Phase 3-5 路径细化 + L4.1 Anthropic 启用裁决

- 状态：已采纳
- 日期：2026-10-10
- 取代：ADR-0033 §5.1 第一档原「ADR-0034/0035/0036 候选」——本 ADR 锁定 L4.1 Anthropic 启用裁决 + Gemini / Ollama 不做 + Phase 3-5 路径细化
- 关联：ADR-0033、ADR-0034、`docs/PROGRESS.md` §33 v1.27 + §34 v1.28
- 涉及：`packages/providers/src/anthropic/provider.ts`、`packages/providers/src/router/model-router.ts`、`packages/cli/src/program.ts`、`packages/providers/src/index.ts`

---

## 1. 背景

ADR-0034 Phase 2 完成后，`AnthropicProvider` 实现（commit `5eca832` + 4 个 HTTP-recording E2E）已存在但任何 caller 都未接入；`GeminiProvider` / `OllamaProvider` 全仓**代码侧不存在**。用户 2026-10-10 最新指令：

> **"我目前只考虑 openAI 的链路，Anthropic 的不考虑。像 GeminiProvider 和 OllamaProvider 目前都不做了。看看下面该推进什么了？"**

本 ADR 是该指令的代码侧 + 文档侧落定，并把后续 Phase 3-5 路径从「Anthropic / Gemini / Ollama 多 provider 真接」方向**收窄**为「OpenAI 兼容链深挖 + 真 LLM Eval fixture + desktop 多 session」。

---

## 2. 决策

### 2.1 L4.1 AnthropicProvider 启用裁决

| 项 | 裁决 |
|---|---|
| `AnthropicProvider` 源码 | ✅ **保留** |
| `AnthropicProvider` 接 `ModelRouter` | ❌ **不接** |
| CLI 暴露 `--provider=anthropic` | ❌ **不暴露** |
| 4 个 E2E 用例在主链跑 | ✅ **保留** |
| 路径 | `packages/providers/src/anthropic/` |
| 文档状态 | `@experimental · Adopt pending (ADR-0035) · CLI 未暴露`（provider.ts 顶部已补） |
| 未来启用 | 用户显式回归 + §19 新增卡（如 `M7-01`） |

**理由**：实现已 commit + 验证全绿，维护成本为零（不接入路由即无新回归面）；保留实现让未来启用只需切换一个 flag，不需重写。同时严格避免「半启用」状态污染默认行为。

### 2.2 GeminiProvider / OllamaProvider 不做的代码侧落定

| 项 | 裁决 |
|---|---|
| `GeminiProvider` | ⛔ **不实现** |
| `OllamaProvider` | ⛔ **不实现** |
| 占位 stub 文件 | ⛔ 不写（代码侧无任何形如 `class GeminiProvider implements ModelProvider` 的占位实现） |
| `@shanhai/contracts.ModelProvider` 抽象约束 | ✅ 不强制实现（TS 结构化类型 + 测试用 mock 即可） |

**理由**：用户明确指令 + 不写代码即零维护成本 + 避免 stub 反向被当事实实现（QQ-0006 教训）。

### 2.3 Phase 3-5 路径收窄

ADR-0033 §5 原 4 档（Phase 2 已完成）—— Phase 3-5 重写为：

- **Phase 3 · LLM Eval fixture + 真 OpenAI 路径深挖**（5 卡 / P0-P2 / ~1.5 天）
  - L6.1 真 LLM Eval fixture（@shanhai/eval 项目侧；HTTP-recording 替真 LLM）
  - L4.2 strictJsonSchema 对齐（仅 OpenAI）
  - L3.3 / L3.4 OverflowHealer 强化 + compaction trigger 节流
  - L1.6 activeSkill 来源

- **Phase 4 · desktop 多 session + observability**（8 卡 / P0-P2 / ~3 天）
  - L5.1 writeFileReadTracker WeakRef（隐性能债）
  - L5.2 / L5.3 projectKey 来源 + session.fields 字段契约
  - L5.4 多 RuntimeHandle 并行（M5-08）
  - L2.4 并行 tool_calls 串行化（与 L5.4 一起）
  - L5.5 memory.recall(query) 全链路（依赖 M6-04 ONNX）
  - L6.2 / L6.3 / L6.4 UsageRepo telemetry + reflect + LLM span

- **Phase 5 · 包装 / 发布**（3 卡 / P0 / ~半天）
  - M5-02 快照时机接入
  - M5-13 完整 CLI
  - M6 打包 / 发布

→ ADR-0036 / 0037 在 Phase 3 / Phase 4 各推进时分别新建。
→ Phase 5 卡属 §19 M5 / M6 既有卡，对应 ADR 不需新建（除非卡变更触发新架构决策）。

### 2.4 L4.3「stream chunk 语义差异适配层」取消

原 ADR-0033 §5.1 第一档 L4.3「OpenAI ChatCompletionChunk vs Anthropic MessageDelta vs Gemini ContentBlock 适配层」—— **取消**。理由：

- 用户裁决：仅 OpenAI 一条链
- 适配层抽象成本远大于收益（不复用即不抽象，QQ-0006 / ADR-0018 教训）
- `LlmStreamChunk` 已在 `packages/contracts/src` 定义为 OpenAI-friendly 形态；Anthropic 适配器内部归一化即可

---

## 3. 备选项

| 方案 | 评估 |
|---|---|
| **(a) Anthropic 留作 `@experimental` + Gemini/Ollama 不做 + Phase 3-5 收窄（本 ADR 采）** | ✅ 用户指令一致 + 维护成本最低 + 文档化清晰 |
| (b) Anthropic 一并移出代码库 | ❌ 未来启用需重写（commit `5eca832` 已有 4 个 e2e 用例 + 完整 SSE 解析） |
| (c) Anthropic 全量启用 + CLI 暴露 | ❌ 用户指令否决 |
| (d) L4.3 适配层做完整抽象 | ❌ 用户裁决不需多 provider，且抽象成本大于复用成本 |
| (e) 保留 Gemini / Ollama 占位 stub 等待未来 | ❌ QQ-0006 教训：占位是「静默假实现」温床 |

---

## 4. 后果

### 4.1 正面

- Phase 2 实现完全保留，未来启用 Anthropic 零成本
- 默认 provider 路由只剩 OpenAI 兼容链一条 —— 行为可预测、回归面小
- Phase 3-5 路径清晰：先 Eval fixture 锁验证，再多 session，最后打包
- ADR 文档链清晰：ADR-0035 取代 ADR-0033 §5.1 第一档原列表

### 4.2 负面 / 待办

- 真 LLM 仍需用户提供 baseUrl + key 实证（PROGRESS §33.8.1）
- Phase 3 L6.1 Eval fixture 卡 Phase 4 多 session 卡依赖 §19 M5-08 + M6-04 现有卡
- 用户未来回归需重新走 ADR 流程（不属本卡范围）

### 4.3 SPEC 关系

- **不增 §19 任务卡**（QQ-0003 教训一致）
- ADR-0033 §5.1 第一档**列表替换**为本文 §2.3 列表（原"ADR-0034/0035/0036 候选"列表作废）
- ADR-0034 §2.5 / §2.6 状态保持（与本 ADR 联合锁定）

---

## 5. 反向验证（§0.1 硬规则 10）

| 反例 | 实证 |
|---|---|
| AnthropicProvider 默认启用 | ❌ `grep -r 'new AnthropicProvider' packages/` → 仅 `e2e.test.ts` 一处 |
| CLI `--provider=anthropic` | ❌ `grep "'anthropic'" packages/cli/src/` → 0 命中 |
| `ModelRouter` 路由表含 anthropic | ❌ `grep -r 'anthropic' packages/providers/src/router/` → 0 命中 |
| GeminiProvider / OllamaProvider 占位 | ❌ `grep -r 'GeminiProvider\|OllamaProvider' packages/` → 0 命中 |
| `@experimental` 文档标记 | ✅ `head -3 packages/providers/src/anthropic/provider.ts` 含 `Status: @experimental` |

---

## 6. 验证

| 命令 | 期望 |
|---|---|
| `pnpm verify` | EXIT=0（与 v1.27 一致，本卡无功能性改动） |
| `pnpm --filter @shanhai/providers test:e2e` | 108 passed (5 skipped) · EXIT=0 |
| `grep -r 'AnthropicProvider' packages/providers/src/router/` | 0 |
| `grep -r "'anthropic'" packages/cli/src/` | 0 |
| `head -3 packages/providers/src/anthropic/provider.ts` | 含 `Status: @experimental` |
| `grep -r 'GeminiProvider\|OllamaProvider' packages/` | 0 |

---

## 7. 关联 / 后续

- **ADR-0036**（后续候选）真 LLM Eval fixture（@shanhai/eval 项目侧；Phase 3 L6.1）
- **ADR-0037**（后续候选）desktop 多 RuntimeHandle 并行（M5-08）+ L2.4 / L1.6 真正落地（Phase 4）
- **ADR-0038**（后续候选）telemetry LLM span + usage 真值化（M5-18 / M5-21；Phase 4）

`PROGRESS.md` §34 v1.28 是本 ADR 的对应执行凭证。
