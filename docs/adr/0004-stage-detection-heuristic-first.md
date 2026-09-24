# ADR-0004 · Stage 检测采用启发式优先，classifier 仅作可配增强

- 状态：已采纳
- 日期：2026-09-23
- 裁决来源：`SPEC.md` §20.3 Q04（人类于 2026-09-23 裁决：默认启发式；classifier 仅作可配增强、默认关闭、失败自动降级）
- 关联：`SPEC.md` §9.2、§10.1（新增 `StageDetector`）、§15.3、§16.2、§19 `M2-06`；前序 ADR-0001

## 背景

`SPEC.md` §9.2 的工具集动态裁剪依赖 `AgentStage`（`explore` / `plan` / `implement` / `verify` / `review` / `cleanup`）：不同阶段只注册该阶段需要的工具，从而把 schema 占用从 12k–18k tokens 压到 5k–7k tokens（D09）。

因此「当前处于哪个 stage」这个判断每轮都要做一次，它的**成本、延迟与稳定性**会直接放大到每一轮对话上。原规格把检测方式留作未决（`stageDetection: 'heuristic' | 'classifier' | 'manual'`）。

本 ADR 需要同时回答三个问题：默认用哪种、classifier 摆在什么位置、判定抖动怎么办。

## 备选项

| 维度 | A. 纯启发式（选定为默认） | B. classifier 模型分类（选定为可配增强） | C. 让 executor 模型自己在 tool_call 里声明 stage | D. 不检测，全量工具常驻 |
|---|---|---|---|---|
| 每轮额外 LLM 调用 | 0 | 1（小模型） | 0 | 0 |
| 每轮额外延迟 | ~0ms（纯函数） | 300–1500ms | 0 | 0 |
| 每轮额外 token | 0 | 200–600 | 0 | 0 |
| 判定准确性 | 中高（工具调用分布是强信号） | 高（能理解用户意图语义） | 中（模型常忘记声明或声明滞后） | 不适用 |
| 稳定性 / 抖动 | 需加粘滞性控制 | 需加粘滞性控制 | 抖动最严重 | 完全稳定 |
| 对 prompt cache 的影响 | 可控 | 可控 | 差 | 无（但 schema 常驻，缓存前缀巨大） |
| 离线可用 | 是 | 否（需模型） | 是 | 是 |
| 实现复杂度 | 低 | 中（含超时/降级/锁定） | 低但需改工具 schema | 最低 |

D 直接违背 D09（工具定义动态裁剪）与 §6.7，排除。C 的问题是判定权交给了正在干活的模型，它既可能忘记声明，也可能在探索途中就宣称进入 implement，且每次 schema 变化都要重算 `cachePrefixHash`，排除。

A 与 B 不是互斥关系，而是**精度—成本**的两档。

## 决策

**启发式为默认且为唯一必需实现；classifier 为可选增强，默认关闭；classifier 失败时自动降级回启发式并在本 run 内锁定，不再重试。**

### 决策 1：启发式为默认

理由：

1. **信号已经足够强**。stage 的本质是「Agent 当前在干什么」，而它正在干什么已经完整体现在最近若干轮的工具调用分布上——连续 `grep`/`glob`/`read_file`/`retrieval_search` 就是 explore，出现 `write_file`/`search_replace`/`apply_patch` 就是 implement，出现 `run_command`(测试)/`test_analyze`/`project_verify` 就是 verify。这是**行为证据**，比让另一个模型去猜意图更可靠。
2. **零边际成本**。启发式是对已有事件流的纯函数计算，不产生任何 LLM 调用、延迟与 token。而 classifier 每轮 200–600 tokens × 数十轮 × 多会话，与 §1.4 原则 3「Token 是一等公民」相冲突。
3. **离线可用**。`offline` Profile（§16.3）只有本地 Ollama，classifier 会引入额外本地推理开销；启发式不受影响。
4. **可测试**。纯函数可用确定性单测穷举，classifier 只能做准确率抽检。

### 决策 2：classifier 作为可配增强，默认关闭

保留 classifier 的理由是启发式确实存在盲区：**用户刚发出一句新指令、Agent 还没调用任何工具时**，行为证据为空，此时启发式只能沿用上一阶段或回落到 `defaultStage`，而 classifier 能从用户消息语义直接判断「这是要我先调研，还是直接改」。

因此 classifier 定位为**首轮与阶段转折点的意图预判增强**，而非每轮必需。配置形态：

```
orchestrator.stageDetection = 'heuristic'（默认）| 'classifier' | 'manual'
orchestrator.stageClassifier.enabled = false（默认）
```

`stageDetection='classifier'` 但 `stageClassifier.enabled=false` 是非法组合，配置校验必须报错并提示。

### 决策 3：粘滞性（hysteresis）—— 这是本 ADR 最重要的技术约束

**stage 切换会改变工具集，工具集改变 `system.capabilities` 与 `tools[]`，进而改变 `cachePrefixHash`，导致 §5.4 的 prompt caching 前缀整体失效。** 若 stage 每轮抖动，缓存命中率会崩到接近 0，§15.3 的 `llm.cache_hit_ratio` 指标将长期告警，token 成本可能翻倍。

因此强制要求：

- 启发式判定必须**连续 `stageHysteresisTurns`（默认 2）轮一致**才真正切换 stage；否则维持当前 stage。
- 单次判定的原始结果记入 trace（`stage.rawVote`），实际生效值记为 `stage.effective`，两者分离以便调参。
- `implement` 与 `verify` 之间的往返（改代码→跑测试→再改）是**正常高频模式**，必须特殊处理：verify 判定不覆盖 implement，而是标记为 `implement+verify` 复合态，工具集取并集。这样「改—测—改」循环不会造成任何 stage 切换，缓存前缀保持稳定。
- 新增指标 `stage.switch_count`（每 run）与 `stage.cache_invalidation_by_stage`；若单个 run 内 switch_count > 6，产出 `stage_thrashing` 告警。

### 决策 4：classifier 失败自动降级并锁定

降级触发条件（任一命中）：

| 条件 | 说明 |
|---|---|
| 超时 | 超过 `stageClassifier.timeoutMs`（默认 1500ms） |
| 解析失败 | 输出不在 6 个 stage 枚举内，或 JSON 修复后仍不可解析 |
| 模型不可用 | classifier 角色模型熔断器为 `open`，或 `NoAvailableModelError` |
| 预算压力 | `budgetPressure > stageClassifier.minBudgetPressure`（默认 0.8），此时不该再花 token 做分类 |
| 离线 Profile | 当前 Profile 未配置可用的 classifier 角色模型 |

降级动作：**本 run 内锁定为启发式**（`lockFallbackForRun`，默认 true），不再重试 classifier。理由是 classifier 失败通常是持续性的（模型不可用、预算紧张），每轮重试等于每轮白付一次超时延迟。下一个 run 重新尝试。

降级必须：产生 `stage.classifier_fallback` 指标与一条 warn 级日志、在 UI 状态区以非阻断方式提示一次（不每轮弹）、**绝不打断主循环**。

## 后果

### 对 `SPEC.md` 的修改

1. §10.1 新增 `StageDetector` 规范性接口、启发式判定规则表、粘滞性与复合态规则、降级规则。
2. §9.2 裁剪算法第 5 步的「intent 相关性打分」明确为：`stageDetection='heuristic'` 时用 §9.2 的意图→工具集**规则表**；`'classifier'` 时叠加模型打分。规则表始终是必需实现。
3. §16.2 `orchestrator` 新增 `stageClassifier` 子块与 `stageHysteresisTurns`。
4. §15.3 新增 4 个指标。
5. §19 `M2-06` 拆清验收：启发式为必做且带确定性单测；classifier 为可选且必须验证「默认关闭时零 LLM 调用」与「失败降级后本 run 锁定」。

### 对实现的具体约束

- `StageDetector` 必须是纯函数式接口：`(history: StageEvidence) => StageVote`，不持有可变状态；粘滞性状态由 Orchestrator 持有并纳入事件流（可回放）。
- 启发式**不得**读取消息正文做关键词匹配来判断 stage（脆弱且与 classifier 职责重叠）；只允许读取工具调用序列与用户消息的**结构性特征**（是否含附件、是否以 `/` 命令开头）。唯一例外是 `plan` 阶段的 `todo_write` 信号。
- `manual` 模式下 stage 由用户通过 UI 或 `/stage <name>` 显式设置，检测器不参与。

### 后续可能触发的新 ADR

- 若实测发现启发式在「用户中途改变需求方向」场景下切换滞后明显（> 3 轮），可能需新增 ADR 引入「用户新消息触发一次性 classifier 预判、其余轮次走启发式」的混合模式。这实际上是决策 2 的精细化，届时应作为新 ADR 而非修改本条。
