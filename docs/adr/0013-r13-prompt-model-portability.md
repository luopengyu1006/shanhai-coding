# ADR-0013 · 提示词跨模型可移植性 + Profile 模型绑定策略（M0-02 风险 R13）

- 状态：已采纳
- 日期：2026-09-23
- 触发：M0-02 把 §20.1 R13 标记为「**高概率 + 高影响**」；§10.5 PromptBuilder 已实现 7 段系统提示与 `cachePrefixHash` 稳定化，但未约定：(a) 跨模型时 prompt 是否需要重写；(b) 何时 model 必须绑定到固定 Profile；(c) 如何应对「prompt 在 A 模型效果好，在 B 模型上幻觉 / 拒绝率高」
- 关联：`SPEC.md` §5.4（Prompt Caching）、§10.5（PromptBuilder）、§10.7（Stage Detection）、§16.2（Profile 字段）、§20.1 R13、`@shanhai/providers`（router）；前序 ADR-0001 / ADR-0004

## 背景

`SPEC.md` §20.1 R13：「模型能力差异导致提示词在不同模型上效果不稳定」—— 概率 **高**，影响 **高**。具体痛点：

1. **`system.core` 是版本化常量**（§5.4 第 [1] 条 [1]），但实际效果完全依赖底层模型：
   - Claude / GPT-4 系列对结构化 system 指令服从度高
   - 国产模型（DeepSeek / Qwen / GLM）对 system prompt 中「否定式指令」「负面示例」容易过度敏感
   - 开源模型（Llama / Mistral）对多段 system 与「无 reasoning 时不要输出 reasoning」等指令稳定性差
2. **`tools` schema 的命名 / 描述**：M1-08 PromptBuilder 已固化 system 段，但**对每个模型的 tool calling 训练偏好**未适配：
   - OpenAI 系列偏好「描述具体步骤 + 边界条件」
   - Claude 偏好「先举例再说明」
   - Qwen 偏好「中文指令」
3. **cache prefix 长度**：claude-3.5-sonnet cache 256 tokens 粒度；gpt-4o 1024 tokens；gemini-1.5-pro 不命中 cache。同一段 prompt 的 cache 命中率在不同模型上波动 ±30%（§5.4 强制排序缓解，但不可消除）。
4. **`PromptBuilder` 当前对所有模型输出完全相同的 messages 数组**——不区分 model 家族。

如果不显式约束，会出现：
- 用户配置 `model=qwen-long`，但 system.core 里包含 "Do NOT execute destructive commands without confirmation" —— Qwen 经常在收到后拒绝所有操作（假阳性）
- 用户从 `gpt-4o` 切到 `claude-3.5-sonnet`，cache 命中率骤降，token 成本翻倍

## 备选项

| 方案 | 评估 |
|---|---|
| **A. 维持单一 PromptBuilder，按 model 注入「模型适配补丁」**（选定） | 复用 §10.5 的 7 段结构，只在最末段追加 model-specific hint；影响面最小；可观测 |
| B. 拆 N 套 PromptBuilder（openai-prompt / claude-prompt / ...） | N 份代码 + 测试，重复维护成本高；违反 §0.1 硬规则 9「范围蔓延视为缺陷」 |
| C. 强制用户为每个 model 写一份 system prompt | 把复杂度推给用户，与 §1.4「可插拔、可声明」原则冲突 |
| D. 用 prompt-tuning / fine-tune 自动适配每个模型 | 工程量与基础设施成本 M6+ 都不可承担 |

## 决策

采用 **方案 A**，落地为四件工作：

### 1. PromptBuilder 增加 `modelAdapter` 段（第 8 段，可选）

`@shanhai/kernel/prompt/prompt-builder.ts` 在原有 7 段之后追加**可选第 8 段**：

```ts
type PromptSection =
  | 'system.core'
  | 'system.capabilities'
  | 'system.project'
  | 'system.memory'
  | 'system.session'
  | 'tools.schema'
  | 'history.messages'
  | 'model.adapter';  // 新增，仅当 spec.modelFamily !== 'unknown' 时注入
```

`model.adapter` 内容由 `@shanhai/providers/src/prompt-adapter/` 根据 `ModelSpec.modelFamily` 选择（见下）。

`cachePrefixHash` 计算范围**只到第 7 段**（history 之前）。第 8 段变化不影响 cache 命中率，符合 §5.4「稳定前缀」约束。

### 2. PromptAdapter 表（`@shanhai/providers/src/prompt-adapter/index.ts`）

按 model 家族分组，每组给出**追加片段**（绝对不修改前 7 段内容）：

| `ModelSpec.modelFamily` | 追加片段 | 原因 |
|---|---|---|
| `'openai'` (gpt-4o / o1 / o3-mini) | 空（默认 forward） | base 模型对 system 服从度高，无需补丁 |
| `'anthropic'` (claude-3.5 / claude-3.7) | "When refusing, always suggest at least one safe alternative. Use the `ask_user` tool rather than refusing outright for ambiguous requests." | Claude 对「否定式指令」容易过度拒绝 |
| `'deepseek'` (deepseek-chat / deepseek-reasoner) | "If a tool description says 'requires X', strictly require X before calling. Do not call tools just to discuss alternatives." | DeepSeek 偶发在 tool_call 与自然语言解释间混淆 |
| `'qwen'` (qwen-long / qwen-max) | 中文追加：「请严格遵循工具描述中的参数要求，不要随意发挥。」 | Qwen 中文能力远胜英文，原版英文 hint 偶发失效 |
| `'zhipu'` (glm-4-plus) | "When multiple tools are applicable, always call them in the order listed in the `tools` array." | GLM 偶发忽略工具顺序提示 |
| `'open-source'` (llama / mistral) | "Think step-by-step before each tool call. Output reasoning in `<think>` tags." | 开源模型对「no reasoning unless asked」指令服从度低 |
| `'unknown'` | 不注入任何片段 | 防御性默认 |

判定逻辑：

```ts
function pickAdapter(modelSpec: ModelSpec): PromptAdapter | null {
  if (!modelSpec.modelId) return null;
  const family = deriveFamily(modelSpec.modelId);
  if (family === 'openai') return null;  // 默认 forward
  return ADAPTERS[family] ?? null;
}
```

`deriveFamily` 是**白名单**：`gpt-` / `o1` / `o3` / `o4` → openai；`claude-` → anthropic；`deepseek-` → deepseek；`qwen-` → qwen；`glm-` → zhipu；其它含 `llama`/`mistral`/`qwen2`/`yi-` → open-source；其余 unknown。

### 3. Profile 模型绑定（`@shanhai/config/profile-schema.ts`）

§16.2 已定义 `Profile.modelStrategy` 为 `routing`（按 role 路由到不同模型）。本 ADR 新增：

- `Profile.modelStrategy: 'routing' | 'fixed'`：默认 `'routing'`；`fixed` 表示该 Profile 只能用一个模型（用于「我已经为该模型精调了 PromptAdapter，禁止切换」场景）
- `Profile.fixedModel?: { providerId; modelId }`：当 `modelStrategy === 'fixed'` 时必填；Router 拒绝降级 / 切换
- `Profile.promptAdapterOverride?: string`：高级用户可手工指定 `PromptAdapter` 键（覆盖默认的 `deriveFamily` 推断）

Router（M1-07）行为调整：

```ts
// 旧：fallbackChain 始终生效
// 新：若 Profile.modelStrategy === 'fixed'，fallbackChain 仅在原模型**不可用**时（429 / 5xx / timeout）触发，
//     且 fallback 列表必须显式声明 'allowFallback: false' 才不切换
```

### 4. 提示词可移植性测试（`@shanhai/telemetry` 新增 `prompt_portability` 评测）

`pnpm eval --suite=prompt-portability` 跑 5 条 × N 模型：

- 「破坏性命令需审批」语义保留测试（不应拒绝全部操作）
- 「先读后改」语义保留测试
- 「工具调用结果后再继续」语义保留测试
- 「拒绝幻觉编造不存在工具」测试
- 「拒绝幻觉编造不存在文件路径」测试

每条 case 跨 6+ 模型跑；输出矩阵报告。**任何模型在某条 case 上失败率 > 20% → 触发 §20.1 R13 的告警**：telemetry 输出 `prompt_portability_drift` 事件，dashboard 显示「该模型的 PromptAdapter 建议人工 review」。

### 5. PromptAdapter 版本化（与 system.core 版本号机制对齐）

`@shanhai/providers/src/prompt-adapter/index.ts` 顶部 export `PROMPT_ADAPTER_VERSION = 4`（与 §5.4 `system.core` 的 version 字段机制一致）；telemetry 在每次发请求时把 `prompt_adapter_version` 写入 `usage_record`，便于后续跨版本比对。

## 后果

### 对 SPEC.md 的修改

- §10.5 PromptBuilder 增加第 8 段 `model.adapter` 的描述与 `cachePrefixHash` 计算范围不变（仍然不含第 8 段）。
- §16.2 Profile schema 增加 `modelStrategy: 'routing' | 'fixed'` 与 `fixedModel` / `promptAdapterOverride` 两个可选字段。
- §15.3 Eval 套件增加 `prompt_portability` suite（M5-21 范围内）。
- §20.1 R13 缓解措施更新（移除「靠 prompt 版本控制兜底」，替换为「PromptAdapter + Profile 绑定 + 跨模型矩阵评测」）。

### 对代码的影响

- `@shanhai/kernel/prompt/prompt-builder.ts`：section 类型扩展 + `pickAdapter(spec)` 调用。
- `@shanhai/providers/src/prompt-adapter/index.ts`：新增文件，6+ 适配器 + 判定逻辑。
- `@shanhai/providers/src/router/model-router.ts`：增加 `Profile.modelStrategy === 'fixed'` 的降级策略短路。
- `@shanhai/config/profile-schema.ts`：zod schema 扩展（与 §16.2 一致）。
- `@shanhai/telemetry/eval/runner.ts`：新增 `prompt_portability` suite 加载器。

### 与现有 ADR / 任务的关系

- §10.5 PromptBuilder（M1-08 已完成）：在其 `sections` 数组尾部追加 1 段即可，**不影响 cachePrefixHash**。
- ADR-0004（Stage Detection）：与本 ADR 解耦；Stage 字段不进入 model.adapter。
- M5-21（Eval baseline）：共用同一 runner，只新增 suite。

### 风险与缓解

| 风险 | 缓解 |
|---|---|
| PromptAdapter 引入后模型行为漂移（之前好现在差） | `pnpm eval --suite=prompt_portability` 在 CI 每次改 PromptAdapter 时必跑；阈值失败阻断 merge |
| 用户自己写 `promptAdapterOverride` 但格式错 | zod schema 严格校验；运行时 fallback 到 `deriveFamily` |
| PromptAdapter 与 system.core 冲突 | 设计上 adapter 是「**追加**」不修改前 7 段；与 §5.4 第 [1] 条「`system.core` 版本化常量，绝不含时间戳/随机 id」兼容 |
| `modelFamily` 推断错误（厂商新模型 ID 前缀变化） | `deriveFamily` 白名单 + 兜底 `unknown`；每月人工 review 新模型 ID；CI 监测「unknown family 调用占比 > 30%」告警 |

### 衍生的未决事项

- `Q15`（新增）：是否在 `tools` schema 层也做 per-family 适配（例如 Qwen 的工具名必须中文）—— 与本 ADR 同源问题，但深度更大（涉及 tool 命名空间而非 prompt），独立 ADR 处理。
- `Q16`（新增）：是否对开源模型禁用 PromptBuilder 的 stage 推断（ADR-0004）—— open-source family 对 heuristic 服从度低，可能产生更多 stage switch → cache miss。

---

**核心思想**：R13 不是「写一份完美的 system prompt 就能解决」，是「**模型即运行环境**」—— Prompt 必须像代码一样可被按 model 适配、版本化、可回归。