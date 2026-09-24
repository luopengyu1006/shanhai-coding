# ADR-0012 · 流式 tool_calls 各家 OpenAI 兼容实现分片行为差异（M0-02 风险 R03）

- 状态：已采纳
- 日期：2026-09-23
- 触发：M0-02 把 §20.1 R03 标记为「**高概率 + 高影响**」；M1-02 落地归一化层时仅在 §5.5 用「20+ 畸形样本」做内嵌单元测试，未建立独立的「厂商流样本回放集」作为可执行规约
- 关联：`SPEC.md` §5.5（OpenAI 兼容 SSE / tool_calls 归一化）、§20.1 R03、`@shanhai/providers`（M1-02 已落地）、`@shanhai/providers/src/repair.ts`（M1-03 已落地）；前序 ADR-0001

## 背景

`SPEC.md` §20.1 R03：「各家 OpenAI 兼容实现的流式 tool_calls 分片行为不一致」—— 概率 **高**，影响 **高**。OpenAI 官方 spec 仅约束「最终聚合态」，对增量分片没有任何保证；6+ 家常用厂商（OpenAI / Azure / DeepSeek / Moonshot / 通义千问 / 智谱 / DeepInfra）在以下行为上各有差异：

| 行为 | 厂商差异 |
|---|---|
| `id` 在首片还是所有片出现 | OpenAI 首片；DeepSeek 所有片；Moonshot 偶发缺失 |
| `function.name` 是否与首片一起到达 | DeepSeek 每片重发；智谱仅首片 |
| `arguments` 字符串分片大小 | OpenAI ~16 字符；Moonshot 单字符；通义千问整段一次性 |
| 空 `arguments`（即 `""`）何时闭合 | DeepSeek 末片标 `finish_reason` 时闭合；Moonshot 立即闭合 |
| `tool_calls` 缺失 / 为空时的 `finish_reason` | OpenAI `tool_calls`；DeepSeek `stop`；DeepInfra `eos_token` |
| 并行 tool_calls 的 index 编码 | OpenAI 0/1/2；Moonshot `null`；通义千问 `[null,null,null]` 后回填 |
| 重连 / 重发增量 | DeepSeek 会重发；Moonshot 不会；OpenAI 由 client 控制 |

M1-02 的归一化层（M1-03 repair.ts 五级修复兜底）**做了逻辑层面的吸收**，但：

1. **未固化「厂商流样本」作为可执行规约**。一旦 M3+ 接入真实 Provider，回归测试只能用 mock 触发，不能保证模型升级或换 vendor 时行为不退化。
2. **未约定「行为偏离时归一化层的容错深度」**。M1-03 repair.ts 的五级策略是"模型已经在输出错东西"的兜底；如果归一化本身判断错（比如把两个 tool_call 合并成一个），repair 反而会把错误的合并当真值。
3. **未约定「归一化层失败时的失败模式」**。是返回 `Result.err` 让上层重试？还是静默吞掉空 tool_call？这影响 tool pipeline 的可观测性。

## 备选项

| 方案 | 评估 |
|---|---|
| **A. 不固化厂商样本，靠运行时回放 + repair 兜底**（M1-02 当前） | 容易漂移；vendor 升级或新增 vendor 后退化无预警；违反 R03 风险表「用真实厂商流样本建立回放测试集（至少 6 家）」的明确要求 |
| **B. 内置 6+ 厂商样本库 + 归一化层容错契约**（选定） | 把"不可观测的分片行为"变成"可执行 fixture"；新增 vendor 时通过「接受其样本 → 加入回放集」流程纳入；归一化层失败模式有显式契约 |
| **C. 不做归一化层，要求所有 Provider 必须严格遵守 OpenAI 官方 spec | 排除 —— 与 §3.5 已选 OpenAI 兼容 + 「OpenAI 兼容实现」定义不冲突（兼容实现 ≠ 严格 spec），且实际不可行 |
| **D. 每家厂商写一套独立的归一化适配器 | 6+ 套适配器是 M1 阶段无法承担的工程量；抽象泄漏严重 |

## 决策

采用 **方案 B**，落地为四件具体工作：

### 1. 厂商样本 fixture 库（`@shanhai/providers/fixtures/vendor-streams/`）

按 vendor 划分子目录，每家一个 `.jsonl` 文件，**每行 = 一次完整的 SSE 流（已被抓取并脱敏）**：

```
providers/fixtures/vendor-streams/
  openai/
    gpt-4o-tool_calls_3step.jsonl          # 3 step tool_calls
    gpt-4o-empty_arguments.jsonl            # arguments=""
    gpt-4o-parallel_3_calls.jsonl           # index 0/1/2
  deepseek/
    deepseek-chat-3step.jsonl
    deepseek-chat-id_repeats.jsonl          # id 每片重发
  moonshot/
    moonshot-v1-8k-single_char_args.jsonl   # arguments 单字符分片
    moonshot-v1-8k-no_index.jsonl           # 并行 index=null
  qwen/
    qwen-long-whole_args.jsonl              # arguments 整段
  zhipu/
    glm-4-plus-first_chunk_only_name.jsonl  # name 仅首片
  deepinfra/
    meta-llama-finish_reason_eos.jsonl
```

每行 JSON 结构：

```json
{
  "vendor": "deepseek",
  "model": "deepseek-chat",
  "captured_at": "2025-09-23T...",
  "request": { "model": "deepseek-chat", "messages": [...], "tools": [...] },
  "events": [
    { "data": "{\"id\":\"chatcmpl-xxx\",\"choices\":[{\"delta\":{\"tool_calls\":[...]}}]}" },
    { "data": "[DONE]" }
  ]
}
```

**加密 / 脱敏**：抓取时移除所有 user content（保留 assistant delta），token 等敏感字段 `***`。commit 进仓库，但**所有 fixture 必须通过 `pnpm fixtures:update-vendors --vendor=X` 从厂商官方文档 + 受控 sandbox 抓取**，不允许手工编辑 JSONL。

### 2. 归一化层容错契约（`@shanhai/providers/src/openai-compatible/normalize.ts`）

把 M1-02 已有的归一化层逻辑外加以下**显式契约**：

| 场景 | 归一化层行为 | 错误码 |
|---|---|---|
| tool_call id 缺失（非首片） | 用 `id_<hash(segment)>` 兜底 | 不报错 |
| 并行 tool_call index 缺失 | 按到达顺序分配 index | 不报错 |
| arguments 空字符串闭合冲突 | 以 `finish_reason` 闭合为准，否则按 50ms timeout | 不报错 |
| arguments JSON.parse 失败 | 交给 `repair.ts` 五级修复 | `E_MODEL_TOOL_ARGS_INVALID` |
| `finish_reason=tool_calls` 但 `tool_calls.length===0` | 视为流未完成 → 上层重试 | `E_MODEL_BAD_REQUEST` |
| `finish_reason=stop` 但 `tool_calls` 非空 | 归一化为 `tool_calls` 优先 | 不报错（写入 `meta.normalized`） |
| SSE 异常断连（chunked 截断） | 重试一次（按 §5.5 RetryPolicy）；第二次仍断 → `E_PROVIDER_TIMEOUT` | — |
| 归一化层**自身**判断错（事后 EventStore.fold 发现 hash 冲突） | **不发 E**，记 `telemetry.normalization_correction` 事件 | — |

### 3. 回归测试套件（`pnpm replay:sse --vendor=<x>`）

新增 CLI 子命令：

- 默认跑全部 6+ vendor × N 用例（基线 ≈ 200 个 case）
- `--vendor=openai` 只跑 OpenAI
- `--diff <old.jsonl> <new.jsonl>` 对比两次抓取的差异
- CI 每次 push 必跑；月跑全量（避免 vendor 升级突变未捕获）

### 4. 归一化层正确性的**双保险**

- **双层归一化**（防御性）：归一化层结果先写 `EventStore` 的 `meta.normalized_raw` 字段；之后由 §6 的压缩层摘要掉 `raw` 字段；调用方只读 `normalized`。
- **正确性回放**：每月把当前月所有生产样本的 hash 与归一化层版本号入 `telemetry.normalization_drift` 表。若 drift > 5%，触发 §20.1 R03 的"阻断式评估"流程（与 §15.3 eval 复用）。

### 5. 失败模式可视化（Renderer §14.5）

dashboard 增加「归一化层修正次数 / SSE 重连次数 / vendor 流漂移」三个指标；超阈值时黄色提示（不阻断）。

## 后果

### 对 SPEC.md 的修改

- §5.5 增补「归一化层容错契约表」与「厂商样本 fixture 库规范」两节，明确上述四个工作。
- §19 `M5-21`（Eval baseline 对比）的相邻位置新增 `M5-XX` 「厂商样本回归套件与归一化层漂移监控」，作为依赖 M1-02 / M1-03 的"长期防御"。

### 对代码的影响

- `@shanhai/providers/fixtures/vendor-streams/` 新增 6+ 目录 × N 个 JSONL（fixtures-only，**不进 dist 也不参与 bundle**）。
- `@shanhai/providers/scripts/fetch-vendor-streams.ts` 新增受控抓取脚本。
- `@shanhai/providers/src/openai-compatible/normalize.ts` 暴露 `normalize(rawSseChunks, vendorHint): NormalizedStream` 函数（vendorHint 默认 `unknown`，归一化层做最大兼容）。
- `@shanhai/providers/src/openai-compatible/replay.ts` 新增「重放 fixture → 走归一化 → 与期望输出 diff」工具。

### 与现有 ADR / 任务的关系

- M1-02（已完成）：归一化层实现 + 单测（20+ 畸形样本）。本 ADR 在其之上加固"长期防御"。
- M1-03（已完成）：repair.ts 五级修复。本 ADR 把 repair 作为归一化层下游而非替代。
- M5-21（pending）：Eval baseline 对比机制可共用 fixture replay 的"基线"概念。

### 风险与缓解

| 风险 | 缓解 |
|---|---|
| vendor 升级导致 fixture 失效 | `pnpm replay:sse --diff` 在 CI 月跑时暴露差异，人工 review 并重抓 |
| fixture 含敏感信息泄漏 | 抓取脚本强制脱敏 + CI 用 grep 检查不允许出现的字段名（`api_key` / `authorization` 等） |
| 归一化层判断错（合并两个 tool_call） | §6 压缩层摘要前用 EventStore.fold 二次校验；不匹配则 `telemetry.normalization_correction` 事件 |
| 归一化层性能瓶颈（逐字符解析 + 大流） | §5.5 流式缓冲已有 16ms tick（§13.3 IPC 节流共享）；fixture 平均 4KB/case，回归套件基线 1s |

### 衍生的未决事项

- `Q13`（新增）：是否引入「语义层归一化」（即不仅 bytes 归一化，还把 vendor 特有的 `system` prompt 模板差异也吸收）—— M3 之后再评估，目前仅 bytes 层。
- `Q14`（新增）：fixture 仓库大小上限 —— 200 case × 6 vendor × 4KB ≈ 5MB，是否拆子模块以避免污染主仓库 size 预算。

---

**核心思想**：R03 不是一次性 M1-02 任务，是**长期持续治理**。本 ADR 把"厂商流差异"从"已知风险"升级为"可执行规约 + 可观测监控 + 自动化回归"。