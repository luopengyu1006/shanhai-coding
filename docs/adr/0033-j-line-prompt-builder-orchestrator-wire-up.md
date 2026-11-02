# ADR-0033 · J 线首批：PromptBuilder / ToolRegistry → LlmRequest 接线 + 端到端真 LLM 待办清单

- 状态：已采纳
- 日期：2026-10-10
- 关联：`SPEC.md` §5.4（PromptBuilder 7 段协议）/ §8 工具 schemas / §5.6 embedding 三向 / §11.2 Guard 五级 / §19 M1-08 / M3-04 验收 / §20.2 已裁决索引、`docs/PROGRESS.md` §32、`packages/kernel/src/orchestrator/orchestrator.ts`、`packages/kernel/src/runtime/bootstrap-runtime.ts`、`packages/kernel/src/tools/tool-registry.ts`、`packages/tools-builtin/src/fs-tools.ts`

---

## 1. 背景与触发

`pnpm verify` 本仓库历史首次全绿（v1.25 收口）后第一轮审计（2026-10-10），发现一段**真 LLM 接通后必然全面失败**的硬伤链：

1. **`PromptBuilder` 类完全没被调用**——`packages/kernel/src/prompt/prompt-builder.ts`（180 行，含 `SYSTEM_CORE_TEMPLATE` 6 条行为准则 + 7 段 system + cachePrefixHash + toolSchemas）实现完整 + 4 组测试全绿 + `kernel/src/index.ts:9` export，但**全仓 grep 唯一调用方为 0**（仅自身、自身测试、index.ts re-export 三处）。
2. **`Orchestrator.buildExecuteRequest`（orchestrator.ts:296-309）只读 `input.history` 拼 `messages`，且不填 `req.tools`**——system prompt 与 OpenAI tools schema **永远到不了 LLM**。
3. **`tool-registry.ts:174` 的 `toselectedSchemas(tools: Tool[]): LlmToolSchema[]` 实现完整但**全仓无人调用**——又一个死代码**（与 §13.4 / DEC-01 §14 纪律冲突，需在 J-1 复活并补 ADR-0010 启示下的"死代码复活"路径）**。
4. **`MultiRoundMockProvider`（cli/program.ts:329-367）的写死脚本是隐藏的 false positive**——round 0/1/2 直接 yield `tool_call_delta('read_file'/'write_file')`，完全不依赖 orchestrator 喂 tools / system prompt。Mock E2E 绿不证明真 LLM 能跑通；真 OpenAI 接到空 messages + 空 tools，模型只会返"我可以帮你做什么"客套话。
5. **多轮 assistant(tool_calls) 与 tool_result 消息不回灌 LLM**——`Orchestrator.runLoop` 第 213 行 `while(!signal.aborted)` + 第 217 行 `buildExecuteRequest(input, ...)`，每次都重读原始 `input.history`。第一轮 assistant 说"我要读 file"+tool_call + 工具返结果后，第二轮 LLM 看到的是**只含原始 user prompt 的空 messages**——多轮工具调用完全断链。
6. **usage chunk 没读 / token 永远是 0**——`consumeChatStream` 第 325-339 行只处理 text_delta / tool_call_delta / finish，OpenAI 末端发的 `chunk.type === 'usage'` 全丢。`UsageRepository` 永远为 0 → `GlobalCostCap` 永远允许 → 预算失控（与 M5-19 承诺冲突）。

**触发条件**：用户接 `OPENAI_API_KEY=sk-...` + `shanhai run "fix the greeting"`，LLM 当前会表现为"不会调工具 / 不知道自己是谁 / 失忆"——即 §19 M3-04 验收"查询『登录校验』命中 `verifyCredentials`"在 M3-04 永远不可能通过。

---

## 2. 27 个待完成卡点（按触发链分 6 级）

| 等级 | 卡点编号 + 主题 | 估时 |
|---|---|---|
| **L0** J-1 自身 | 0.1 `Orchestrator.assembleLlmRequest` 编排 · 0.2 runLoop 切到 promptBuilder · 0.3 `toselectedSchemas` export + 注入 · 0.4 `bootstrapRuntime.assembleContext` 闭包 | 10h |
| **L1** J-1 接通立即暴露 | 1.1 **projectKnowledge 装载机制**（AGENTS.md / `.shanhai/rules/*.md` loader **整个仓库没有**） · 1.2 platform / shellType / profileId（OrchestratorDeps 没这三个字段） · 1.3 memory.recall **query 触发**（recv 已实现但 query 谁给） · 1.4 stage / loopGuardNudges（StageDetector/LoopGuard 已实现，runLoop 从不调用） · 1.5 workingMemory **renderedBlock render helper**（working-repo 写的是结构化，不是字符串） · 1.6 activeSkill 来源（**整个仓库没有 activeSkill 概念**，skills-loader.ts 未串） · 1.7 token 回写 UsageRepository | 17h |
| **L2** 多轮 LLM-tool 链路 | 2.1 assistant(tool_calls) 消息回灌 · 2.2 tool result 消息回灌（`role: 'tool'` + `toolCallId`） · 2.3 回合顺序保证（assistant → tool → assistant） · 2.4 **并行 tool_calls 串行化问题**（executeTools 单线程） · 2.5 工具错误反馈回 LLM · 2.6 abort/cancel 时工具半成品 · 2.7 cacheControl 没填（cache 失效，token 浪费 70%） · 2.8 usage chunk 真值化 | 21h |
| **L3** context overflow | 3.1 ContextBudget.runLoop 接入 · 3.2 TruncationPolicy 接入 · 3.3 OverflowHealer 接入 · 3.4 L1/L2 compaction trigger · 3.5 tool result 截断标记 | 14h |
| **L4** 多 Provider 适配 | 4.1 Anthropic / Gemini / Ollama 真接 · 4.2 strictJsonSchema 对齐 · 4.3 stream chunk 语义差异 · 4.4 cost cap + usage 真联动（依赖 2.8） | 13h |
| **L5** session / multi | 5.1 `writeFileReadTracker` 进程内 Map 永不清理（desktop 多 session OOM） · 5.2 project key 来源 · 5.3 session.fields.projectKey / activeSkill 字段契约 · 5.4 多 RuntimeHandle 并行（M5-08） · 5.5 memory.recall(query) · 5.6 resume() + chat restart | 21h |
| **L6** 可观测性 | 6.1 真 LLM Eval fixture（M3-04 验收硬卡） · 6.2 UsageRepo 真值进 telemetry · 6.3 run-end reflect 自然语言覆盖 · 6.4 LLM span/Trace | 14h |
| **合计** | 38 项 / ~16 天 | |

**不是串行**：L0 → L1 不可绕过；L2 紧随；L3 / L4.4 / L6.2 与 L2 部分并行；L4.1~4.3 / L5 / L6.1/6.3/6.4 可后置。

**Phase 2 ~ Phase 5 最小可行"真 LLM 端到端可用"路径**：L0 + L1 + L2 + L3 + L4.4 = **约 10 天**。

---

## 3. 备选项

| 方案 | 评估 |
|---|---|
| **(a) 严格分阶段（Phase 1~5，本 ADR 采）** | L0 / L1 / L2 / L3 / L4.4 串行；其余后置；每阶段独立 PR + ADR 子文件；每个 phase 必附 **集成测试**：fake chat spy + 本地 http.createServer recording 真 body | ✅ 隔离回归 + 反向验证 |
| (b) 一锅端 | 全 16 天一气呵成再 verify | ❌ 失败面大；任一环节断 N 步得回溯；违反 §0.1 硬规则 9 |
| (c) 跳过 ADR / 不记账直接改 | ❌ 27 个卡点无人记；接真 LLM 时同样的 27 个还会再爆（重复 9/24 P0 教训） |
| (d) 仅修 promptBuilder 接线 | 仅 L0.1~0.4，没触及 L1~L6；真 LLM 接通后会发现更糟糕 | ❌ 半成品 |

---

## 4. 决策

**采 (a)**，本 ADR 仅记录 **Phase 2（J-1 + L1 / L2.1-2.5 / L3 / L4.4 全部 17 项）** 的执行意图，并为 Phase 3-5 留 §5「后续卡」分档。Phase 1 已落地：`PROGRESS.md §32` + `SPEC.md v1.26` 把 27 个卡点全部记账。

### 4.1 Phase 2 子卡（按依赖顺序）

1. **L0.3**（1h）`packages/kernel/src/tools/tool-registry.ts:174` `toselectedSchemas` 改 export；同步在 index.ts re-export 出口
2. **L0.1+L0.2**（5h）`Orchestrator.assembleLlmRequest`：注入 `assembleContext: () => Promise<PromptBuildInput>` 依赖；runLoop 切到先 `assembleContext` → `promptBuilder.build()` → 替换 `req.messages` + `req.tools`
3. **L0.4**（3h）`bootstrapRuntime` 装配 `assembleContext` 闭包：从 `sessionRepo` / `memoryService` / `workingRepo` / `opts.workspaceRoot` / `process.platform` / `process.env.SHELL` / CLI 传的 `profileId` / `projectRules` 一锅炖
4. **L1.1**（3h）新建 `packages/kernel/src/prompt/project-knowledge-loader.ts`：装载 `AGENTS.md` + `.shanhai/rules/*.md` + 简化 `package.json` 顶层字段；契约 `{renderedBlock: string}` 接入 PromptBuilder input
5. **L1.2**（1h）`OrchestratorDeps` 加 `platform?: 'linux'|'darwin'|'win32'` + `shellType?: string` + `profileId?: string`；bootstrap 从 `process.platform` + `process.env.SHELL` 取
6. **L1.3**（2h）memory.recall 接 query：CLI 把 user prompt 前 200 字当作 recall query；recalled 项 map 到 `MemoryInjectionLike.renderedBlock`
7. **L1.4**（2h）stage + loopGuardNudges：`OrchestratorDeps` 加 `stageDetector` + `loopGuard`；`assembleContext` 内调 `stageDetector.detect({history, lastAssistantText}).stage` + `loopGuard.nudges()`
8. **L1.5**（1h）workingMemory render helper：写 `renderWorkingMemory(workingRepo, sessionId)` 把 `[{todo: [...items]}, {scratchpad: text}]` 拼成 markdown
9. **L1.6**（3h）activeSkill 来源：CLI 解析 `/mcp__<server>__<prompt>` 命令行前缀激活；`OrchestratorDeps.activeSkill` 可选注入；空则 section 为空字符串（与 mock 行为一致）
10. **L1.7**（1h）每次 chat 前 / 后调 `promptBuilder.build()` 输出 `totalTokens` 写入 `UsageRepository`（与 L2.8 关联，先占位写估算法）
11. **L2.1**（2h）`Orchestrator.runLoop` 加 `messageLog: LlmMessage[]`：每轮 start 时 push 当前 turn 用户消息、assistant(tool_calls) 消息、tool 消息；下轮 start 时把 messageLog 一并喂给 assembleContext
12. **L2.2**（2h）工具执行后构造 `role: 'tool'` + `toolCallId` 消息；入 messageLog；保证 OpenAI 形状 `{role:'tool', content: string, tool_call_id: id, name: toolName}`
13. **L2.3**（1h）顺序不变量检查（invariant test）：assistant(tool_calls) 之后必须紧跟 role:'tool'，否则 orchestrator 抛 `E_INVARIANT` 终止 run
14. **L2.4**（3h）`executeTools` 改为 `Promise.all(calls.map(c => executeToolCall(...)))`；不变性：independent tool calls 并发；非并发安全（`manifest.concurrencySafe === false`）走 `Promise.allSettled` + collect results
15. **L2.5**（1h）工具失败时构造 `role: 'tool'` 消息 content 含 `{ok:false, error:{code,message}}`；让 LLM 看得到错误
16. **L2.6**（2h）abort cleanup：`consumeChatStream` break 时如果已有 partial text / tool_call，写一条 `run.completed.aborted` 事件 + `tool.message.partial` event（不依赖 LLM 行为）
17. **L2.7**（1h）`LlmRequest.cacheControl`：orchestrator 调 `promptBuilder.build()` 后用 `cachePrefixHash` 算 `cacheControl`；OpenAI 走 `cache_control.breakpoints = [systemPromptEnd, messagesBodyStart]`；Anthropic 由 `promptCacheKey` 派生
18. **L2.8**（2h）usage chunk 真值化：`consumeChatStream` 加 `chunk.type === 'usage'` 分支；写入 `OrchestratorDeps.usageRepo.addRecord({sessionId, runId, role, promptTokens, completionTokens, ...})`
19. **L3.1**（2h）`Orchestrator.runLoop` 每轮 `consumeChatStream` 前 `BudgetGovernor.evaluateUsage(...)`：超 90% → 切 offload / compact；超 100% → abort run
20. **L3.2**（2h）`TruncationPolicy.applyTruncation(history, ...)` 在 runLoop 末尾调一次，确保下轮 messageLog 不超
21. **L3.3**（2h）`OverflowHealer` 接 400/429 错误响应：捕获 `provider.chatStream` 抛的 token_exceeded 错误码；调 heal 然后重试一次
22. **L3.4**（2h）L1 trigger：`compactTurn` 在 (turnIndex % 10 === 0) && (messageLog tokens > 30k) 时调，写 compact summary 进 messageLog
23. **L3.5**（1h）截断标记：所有返回 content 的工具，截断处插入 `\n…truncated at N tokens; use offset/limit to read more` 标记
24. **L4.4**（半天）`checkCostCap` 在 usageRepo 真有值时正确生效；写单测断言：`GlobalCostCap.check()` 在 cumulative cost 超 `dailyCapUsd` 时拒收 + state=await_input

### 4.2 Phase 3（DESKTOP 真多 session / 真 LLM 全平台）—— §5.1「后续卡」第一档
- L4.1 `AnthropicProvider` / `GeminiProvider` / `OllamaProvider` 真接 + ModelRouter 选路
- L4.2 schema strict 对齐
- L4.3 stream chunk 适配层

### 4.3 Phase 4-5（observability + desktop 真多 session）—— §5.2「后续卡」第二档
- L5 系列
- L6.1 Eval fixture 真 LLM
- L6.2 UsageRepo telemetry
- L6.3 reflect 自然语言强化
- L6.4 LLM span/Trace

---

## 5. 后续卡（Phase 3-5 实施时再写子 ADR）

### 5.1 第一档：multi-provider + 真 Eval fixture
- **ADR-0034**（候选）AnthropicProvider 真接
- **ADR-0035**（候选）Gemini/Ollama 真接
- **ADR-0036**（候选）真 LLM Eval fixture（与 §19 M3-04 验收硬卡绑定）

### 5.2 第二档：desktop 多 session + observability
- **ADR-0037**（候选）desktop 多 RuntimeHandle 并行（M5-08）
- **ADR-0038**（候选）telemetry LLM span + usage 真值化（M5-18 / M5-21）

---

## 6. 触发的不变式 / 测试要求

每条子卡必须满足（参考 §0.1 硬规则 10）：
- **测试**：`pnpm test packages/<pkg>` 全绿；新增断言于本卡职责面
- **lint**：`pnpm lint` 0 errors
- **typecheck**：`pnpm typecheck` 14 workspace 全过
- **boundary**：`pnpm check:boundaries` 0 违规
- **集成测试**（阶段必）：fake chat fn spy 收 `LlmRequest`，断言 system.core 段含 '山海烛龙' + tools 数组含 `read_file` / `write_file` / `grep` 等
- **HTTP-recording E2E**（Phase 2 末尾必）：本地 `http.createServer().listen(0,'127.0.0.1')` 接 `/v1/chat/completions`，recording body，断言 `body.messages[0].role === 'system'` 且 `body.tools[0].function.name === 'read_file'`

---

## 7. 后果

**正面**：
- Phase 2 结束后 `shanhai run` + 真 OPENAI_API_KEY 真接（模型知道工具 + 知道自己是山海 + 多轮不失忆）
- §19 M3-04「M3 验收清单」语义检索命中同义实现`可勾选（前提是 M6-04 ONNX 落地）
- GlobalCostCap 真生效，预算可观测
- L2.7 cacheControl 落地后 OpenAI prompt cache cost 减 ~90%

**负面 / 待办**：
- Phase 3-5 仍需 6 天左右开工
- L5.1 `writeFileReadTracker` 改 WeakRef 是隐性能债，不影响 Phase 2 真 LLM 端到端跑
- 真 OpenAI / Anthropic / Gemini 切换需 L4.1 / L4.2 / L4.3，否则只剩 OpenAI 兼容协议
- Eval 仍 mock-only 直到 L6.1，§19 M5-21「Eval 扩充至 60 用例 + baseline 对比」仍延期

**对应 §19 任务卡变更建议**：
- §19 M3-04 验收项**保持未勾选**（QQ-0003 警告，截至 v1.26）
- §19 M3-05 验收「retrieval_search 工作」保持勾选（语义通道装配链路已通）
- **新 §19 卡暂不增列**（27 项拆 ADR 即可，避免 §19 再度膨胀）

---

## 8. 反向验证（§0.1 硬规则 10）

- 实施前 GREP 反例：`grep -r 'PromptBuilder' packages/` 期望仅出现 prompt-builder.ts / prompt-builder.test.ts / kernel/src/index.ts 三处。本 ADR 第 1 节已确认。
- 实施后反向：`grep -r 'new PromptBuilder()' packages/` 期望 ≥ 1 处 + `Orchestrator.buildExecuteRequest` 不再直接用 `input.history` 拼 messages。

---

## 9. 验证

| 命令 | 期望 |
|---|---|
| `pnpm lint` | 0 errors / 0 warnings |
| `pnpm typecheck` | 14 workspace 全过 |
| `pnpm test` | 103 files 不退（新增 ≥ 8 用例：orchestrator.prompt-wiring.test.ts × 5 + http-recording E2E × 3） |
| `pnpm verify` | EXIT=0 |
| `node packages/cli/dist/main.js run "fix the greeting" --workspace <ws>`（mock provider） | 仍端到端跑通 |
| `node packages/cli/dist/main.js run "fix the greeting" --workspace <ws>`（OPENAI_API_KEY=sk-... 真 GPT-4） | 模型收到 system prompt + tools；能调 read_file/write_file；多轮不丢失 |
