# ADR-0085 — 工具调用的"准确性 / 成功率 / 合理性"治理方案

- 状态：提议（Proposed）
- 日期：2026-10-16
- 决策者：Tools Team
- 上下文：用户在 desktop 端做长任务/软件开发，发现 LLM 选工具不准、调用乱、失败率高

## 1. 问题陈述

实测数据（[desktop 端 DB `C:\Users\69551\AppData\Roaming\@shanhai\desktop\shanhai.db`]）显示：

| Session | LLM 调次数 | 累计 prompt tokens | 失败/重复/震荡 |
|---|---|---|---|
| `s-mvb59mmy` "哈哈哈"（闲聊） | 1 | 9,910 | 无（健康） |
| `s-mvb4upbz` "试 run_command" | 30 | 443,464 | 多次 `tool.call.completed` isError=true，反复盲调 |
| `s-mvakagqc` "你好" | 6 | 62,037 | 反复尝试 `read_file` |
| `s-mv9pnzpk` "有什么作用" | 7 | 78,944 | 反复调 `ask_user` + 多次 thinking 失败 |

**三个核心痛点**：

1. **准确性差**：每次 LLM 都看到 38 个工具，但很多场景只需要其中 6-8 个。模型在「广而泛」的列表里挑工具，靠的是 name 字符串相似度，挑错概率高。
2. **成功率低**：模型挑对工具名后，参数填错（路径不对、参数类型不对、忘了 read-first）→ 工具拒绝 → 模型看不到自救路径 → 反复盲试同一个工具，每次消耗 2000+ tokens（见 `s-mvb4upbz` 的 30 次 LLM 调用）。
3. **合理性弱**：没有「工作流引导」，模型不知道「修改前必读」「测后再提交」这些 best practice。LoopGuard 能检测但只能事后拦截，不能事前引导。

## 2. 设计目标

| 目标 | 度量 | 当前基线 | 目标值 |
|---|---|---|---|
| 工具调用**准确性** | 一次挑对的工具调用占比 | ~50-60%（推断） | >85% |
| 工具调用**成功率** | 调用成功（`isError=false`）占比 | ~70%（推断） | >92% |
| 工具调用**合理性** | 完成任务的平均 LLM 调次数 | `s-mvb4upbz`: 30 调 0 成功 | <8 调/任务 |
| **不增加** token 开销 | 单轮 prompt tokens | 9,910（首轮） | ≤10,500（首轮），后续轮 ≤2,000 |

## 3. 方案概览：6 层叠加

围绕三个目标设计 6 个互补的层，每层**独立可上线**、**独立可度量**：

```
┌────────────────────────────────────────────────────────────┐
│ Layer 6: 任务后自评 → 反馈到下一轮（自学习闭环）          │
├────────────────────────────────────────────────────────────┤
│ Layer 5: 失败自救库 → 工具失败时给 LLM 明确的恢复路径    │
├────────────────────────────────────────────────────────────┤
│ Layer 4: 工作流模板 → system prompt 注入「典型模式」    │
├────────────────────────────────────────────────────────────┤
│ Layer 3: 上下文感知工具子集 → 按 stage/intent 动态裁剪  │
├────────────────────────────────────────────────────────────┤
│ Layer 2: 工具 schema 瘦身 + whenToUse 摘要               │
├────────────────────────────────────────────────────────────┤
│ Layer 1: 阶段门控 → 强制 read-before-write 等不变量      │
└────────────────────────────────────────────────────────────┘
```

### 3.1 Layer 1：阶段门控（解决「合理性」的最坏情况）

**当前状态**：[`loop-guard.ts`](packages/kernel/src/orchestrator/loop-guard.ts) 已经有 `repeat_failed_edit` 检测（连续 3 次同一 path 编辑失败 → nudge + 强制 read_file）。但只在「事后」触发，不能阻止第一次错误。

**设计**：扩展为「前置不变量检查」，在 LLM 返回 tool_call 后、真正执行前做合规检查：

| 工具 | 前置不变量 | 失败处理 |
|---|---|---|
| `write_file` / `search_replace` / `apply_patch` | path 必须已被 `read_file` 标记 | 阻断 + 自动调 `read_file`（已存在 `tool-recovery`） |
| `run_command` destructive | 必须先 `ask_user` 确认 | 阻断 + 注入 reminder |
| `terminal_send` | terminal 必须存在（已在 session 创建） | 阻断 + 注入 reminder |
| `memory_write` | 写入内容不能与现有 memory 高 jaccard 重合 | 阻断 + 注入 dedup 提醒 |

**改动点**：
- 新增 `packages/kernel/src/orchestrator/precondition-gate.ts`（参考 `loop-guard.ts`）
- `Orchestrator.executeTools` 在调 `pipeline.run` 前调 `preconditionGate.check(toolCall, readTracker, ctx)`
- 阻断时不弹 error，而是返回「tool result」：`[precondition] 请先 read_file(path='...') 已被读取后再试`

**度量**：阻断次数 / 总 tool_call 数（应在 5-15% 之间，过高说明 model 不会读 docs）。

### 3.2 Layer 2：工具 schema 瘦身 + whenToUse 摘要（解决「准确性」+ 减 token）

**当前状态**：[`prompt-builder.ts:179-189`](packages/kernel/src/prompt/prompt-builder.ts#L179) 的 `renderToolsCatalog` 只输出：
```
- `read_file` [read] — 读取文件内容，自动带行号（cat -n 风格）；大文件按 offset/limit 切片
```
模型看不到 `whenToUse` / `whenNotToUse` / `conflictsWith`（这些信息已经存在但未注入 prompt）。

**设计**：

1. **升级 `system.capabilities` 段**为：
   ```markdown
   # 当前可用工具

   ## 文件读写
   - `read_file` [read] — 读取文件内容，带行号
     ✓ 当：需要查看文件内容、获取 contentHash 时
     ✗ 不要：批量读取/检索（用 grep）；只看目录结构（用 list_dir）
     ⚠ 冲突：无
   
   ## 编辑
   - `search_replace` [write] — 精确字符串替换
     ✓ 当：在文件指定位置替换已知文本
     ✗ 不要：大段重写（用 write_file）；首次接触文件（必先 read_file）
     ⚠ 冲突：apply_patch（二选一，不要同时用）
   ...
   ```
2. **精简 tools[] JSON schema**（发给 LLM provider 的实际 schema）：
   - 每个工具的 `description` 字段控制在 ≤80 字符
   - `properties.description` 控制在 ≤40 字符
   - 长说明（如 `commandSchema()` 的限制）移到 `[详细模式]` 文档，LLM 默认看不到
   - 由 `PromptBuilder` 加一个 `compactToolSchema(tool, maxDescChars=80)` 步骤
3. **`tools[]` 段不参与 cache prefix 计算**（现在是 [PromptBuilder L157](packages/kernel/src/prompt/prompt-builder.ts#L151) 的 `cachePrefixSections` 包含 `tools[]`）：
   - tools[] 跨 run 可能因 MCP 插件变更而抖动
   - 改为：cache prefix 仅算 system.core + system.session_stable + system.capabilities（精选）
   - tools[] 排在 memory 段位置（每轮可能变），但因与 history 不冲突所以不影响命中率

**改动点**：
- 修改 `renderToolsCatalog` 输出多行摘要
- 新增 `compactToolSchema(tool)` 函数（`packages/kernel/src/prompt/schema-compactor.ts`）
- `cachePrefixSections` 调整包含/排除 `tools[]`

**预期收益**：
- 准确性：模型能看到 `whenNotToUse`，避免选错工具（预计 +20%）
- Token：tools[] schema 平均 30% 缩小；首轮 prompt 从 9.9k → ~7.5k

### 3.3 Layer 3：上下文感知工具子集（解决「准确性」的根本）

**当前状态**：[`bootstrap-runtime.ts:1578`](packages/kernel/src/runtime/bootstrap-runtime.ts#L1578) 调的是 `toolRegistry.all().map(t => t.manifest)`——38 个工具**全给** LLM。`ToolRegistry.select()` 已实现 stage/intent 过滤但**从未被调用**。

**设计**：在 `assembleContext` 内按当前 stage/intent 动态选工具子集：

```typescript
// 新增：toolsForCurrentContext(input, stage, intent)
function toolsForCurrentContext(input, stage, intent) {
  const selection = toolRegistry.select({
    stage,
    compoundStages: detector.getCompoundStages(),
    permissions: input.permissions ?? ['read', 'write'],
    enabledCapabilities: input.enabledCapabilities ?? [],
    intent,                       // 由 intent_classifier 推断
    maxSchemaTokens: 6000,         // 强制上限
    yolo: input.yoloActive,
    emitSelectionGuide: true,     // 启用 usage 指南
    sessionAllowlist: input.sessionAllowlist,
  });
  return selection.tools.map(t => t.manifest);
}
```

**关键决策**：开启 `emitSelectionGuide: true`，让 `composeSelectionGuide` 把 `whenToUse` / `whenNotToUse` / `conflictsWith` 拼成一段加入 system.session_dynamic。

**Stage 默认工具集**：

| Stage | 必出 | 条件加 |
|---|---|---|
| `explore` | CORE 8 + `list_dir` + `grep` + `glob` + `file_info` + `codeintel_*` + `retrieval_search` | intent=`debug` 加 `run_command` |
| `plan` | CORE 8 + `ask_user` + `todo_write` + `report_progress` | intent=`refactor` 加 `codeintel_impact` |
| `implement` | CORE 8 + `search_replace` + `write_file` + `apply_patch` + `read_and_edit` | intent=`debug` 加 `terminal_*` |
| `verify` | CORE 8 + `run_command` + `report_progress` + `finish_run` | intent=`release` 加 `git_*` |
| `cleanup` | CORE 8 + `git_*` + `finish_run` + `report_progress` | — |
| `review` | CORE 8 + `read_file` + `ask_user` | intent=`review` 加 `codeintel_*` |

**改动点**：
- `bootstrap-runtime.ts` 的 `assembleContext` 调 `toolsForCurrentContext` 替代 `toolRegistry.all()`
- `PromptBuilder` 把 `selectionGuide` 作为可选字段注入（与 `loopGuardNudges` 同位）

**预期收益**：
- 首轮 prompt 从 9.9k → 5-6k（按 stage 砍掉 40-60% tools）
- 准确性：模型只看到「该阶段合理」的 8-15 个工具，挑对率显著提升
- 启用 `selectionGuide` 给 LLM 一份"何时用 / 何时不用"清单

### 3.4 Layer 4：工作流模板（解决「合理性」—— 模型不知道 best practice）

**当前状态**：[`SYSTEM_CORE_TEMPLATE`](packages/kernel/src/prompt/prompt-builder.ts#L20) 只有泛泛的「先理解再动手；小步验证；不擅自扩大范围」。没有「典型工作流」。

**设计**：在 `system.core` 后追加 `system.workflow` 段（不进 cache prefix，每轮更新）：

```text
# 工作流模板（按当前阶段）

## modify-file（最常用）
1. read_file(path) → 拿到 contentHash
2. search_replace(path, oldString, newString)
   · oldString 必须在文件中存在且唯一
   · 若失败 → 改用 read_and_edit 或 write_file
3. run_command({command: 'pnpm test', cwd: workspaceRoot})
   · 必须验证后才算完成

## debug
1. codeintel_symbols / grep 定位可疑位置
2. read_file(path) 看上下文
3. run_command 复现问题
4. 修复 → 回到 modify-file 流程

## explore-code（首次接触项目）
1. list_dir(workspaceRoot) 看顶层
2. grep('TODO|FIXME') 或 codeintel_symbols
3. read_file(关键文件) 抽样看
4. ask_user 澄清需求

## 失败重试规则
- 同一个工具同 args 失败 2 次 → 换 suggestedTool
- 同一个文件 edit 失败 3 次 → 强制 read_file + ask_user
- run_command exitCode != 0 → 看 stderr 前 200 行，不要全输出
```

**改动点**：
- 新增 `packages/kernel/src/prompt/workflow-templates.ts`，按 stage 返回对应模板
- `PromptBuilder` 新增 `system.workflow` 段（在 `system.session_dynamic` 之前）
- `assembleContext` 把 `stage` 传进 `PromptBuildInput`，由 builder 选模板

**预期收益**：
- 合理性：模型「心里有数」知道下一步该做什么
- 成功率：典型失败模式（忘了 read-first、忘了 cwd）由模板显式提示，避免
- 长任务特别受益：模型跑飞时回看模板可自行纠正

### 3.5 Layer 5：失败自救库（解决「成功率」—— 失败后如何恢复）

**当前状态**：[`tool-recovery.ts`](packages/kernel/src/orchestrator/tool-recovery.ts) 已实现 `defaultRecoveryHook`，覆盖 2 种失败模式：`precondition_failed`（read-first 触发 auto-read_file）和 `resource_not_found`（read_file 找不到 → 自动 list_dir）。但仅限这 2 个，其他失败模式无补救。

**设计**：扩展 `defaultRecoveryHook` 覆盖常见失败模式：

| toolErrorCode | 自动补救 | 兜底建议（给 LLM 看） |
|---|---|---|
| `precondition_failed` | 自动 read_file | 已实现 |
| `resource_not_found` | 自动 list_dir 父目录 | 已实现 |
| `conflict`（contentHash 不匹配） | 自动 read_file 重读 | 已建议 `read_file`，但缺自动重读 |
| `permission_denied` | 不补救 | 注入 `ask_user` 建议 |
| `timeout` | 不补救 | 建议加 timeoutMs 或改用 `terminal_create` |
| `parse_error`（参数 JSON 错） | 不补救 | 注入 schema 示例 |
| `cyclic_dependency`（subagent） | 不补救 | 提示改用 `run_command` |

**新增**：`packages/kernel/src/orchestrator/tool-recovery-map.ts`，按 `toolErrorCode` → 自动补救 handler 映射。

**改动点**：
- `defaultRecoveryHook` 改为查表 dispatch
- 新增 `recoverConflict`、`recoverPermissionDenied`、`recoverTimeout` 等 handler
- handler 失败时降级为注入 `<nextAction>` 文本给 LLM（已有逻辑扩展）

**预期收益**：
- 成功率：从 ~70% → ~90%（auto-recovery 救了 80% 的 read-first 失败）
- 任务完成时间：`s-mvb4upbz` 这种「30 调 0 成功」的 case 应该不再发生

### 3.6 Layer 6：任务后自评（解决长任务中的「自学习闭环」）

**当前状态**：run-end 的 [`runEndReflect`](packages/kernel/src/orchestrator/orchestrator.ts#L1251) 只把候选写 memory，没有「本任务工具调用质量」回评。

**设计**：在 `runEndReflect` 之外新增 `runEndToolAudit`，基于 `usage_record` 和 `tool_call` 表算：

```typescript
interface ToolAuditReport {
  totalCalls: number;
  failedCalls: number;
  failureRate: number;
  topFailedTools: Array<{ name: string; failures: number; topErrorCode: string }>;
  redundantCalls: number;          // 同 (name, argsHash) 重复次数
  avgToolCallsPerRun: number;
  longestToolChain: number;
}

// 审计结果写到 memory（layer='session'）让下一 run 看到
// 也写到 telemetry 供 dashboard 展示
```

**改动点**：
- 新增 `packages/kernel/src/observability/tool-audit.ts`
- 在 `appendRunCompletedEvent` 之后异步跑（fire-and-forget）
- 报告写到 `session.totals_json.tool_audit` 字段

**预期收益**：
- 用户可见：本会话「调用了 12 次工具，2 次失败，最常失败的是 search_replace」
- 长任务自适应：下一 run 的 system prompt 可带「上次 search_replace 经常失败，请注意 oldString 唯一性」

## 4. 落地分阶段

### Phase 1（**核心 + 立竿见影**，1-2 周）

| 卡 | 内容 | 度量 |
|---|---|---|
| P1-1 | Layer 3 启用：`assembleContext` 改用 `toolsForCurrentContext` | 单轮 prompt -40% |
| P1-2 | Layer 2：`renderToolsCatalog` 加 whenToUse/whenNotToUse | 工具挑对率 +15% |
| P1-3 | Layer 2：精简 tools[] schema description 长度 | tools[] tokens -30% |
| P1-4 | Layer 1：`precondition-gate` 实现 write_file 前 read-first 检查 | precondition_failed 阻断率 5-15% |

### Phase 2（**体验提升**，1-2 周）

| 卡 | 内容 | 度量 |
|---|---|---|
| P2-1 | Layer 5：扩展 `defaultRecoveryHook` 覆盖 5+ 失败模式 | 成功率 → 90% |
| P2-2 | Layer 4：实现 `workflow-templates.ts` | 长任务 avg LLM 调 -30% |
| P2-3 | Bug fix：`session.totals_json` 不更新 | DashboardV2 显示正确 |

### Phase 3（**长期自适应**，2-4 周）

| 卡 | 内容 | 度量 |
|---|---|---|
| P3-1 | Layer 6：tool-audit + 写 session-level memory | 跨 run 准确率 +10% |
| P3-2 | intent classifier（用 MiniMax-M3 的快速模式）替代 task 描述 | stage 转换更准 |
| P3-3 | selectionGuide 接入 skills loader | 用户 slash command 更精准 |

## 5. 度量面板（必备）

在 `apps/renderer/src/app/dashboard-v2.tsx` 加一个「Tool Quality」面板：

| 指标 | 来源 | 当前 |
|---|---|---|
| 工具调用成功率 | `usage_record` × `tool_call.is_error` | TBD |
| 工具调用准确率 | `tool_audit.redundantCalls / totalCalls` | TBD |
| 平均 chain 长度 | `tool_call.seq` delta per run | TBD |
| Top 失败工具 | `tool_call.toolErrorCode GROUP BY tool_name` | TBD |
| Precondition 阻断率 | `precondition_gate.blocked / total tool_call` | TBD |

## 6. 风险与回滚

| 风险 | 缓解 |
|---|---|
| Layer 1 阻断太多影响 LLM 体验 | 加白名单工具（如 `terminal_send` 可绕过），并提供「Bypass: 真的确认要 write_file」开关 |
| Layer 3 子集裁剪后某些 corner case 缺失 | 保留 CORE_TOOL_NAMES 永不被裁；MCP 工具单独名单 |
| Layer 4 模板占用 token | 控制每模板 ≤300 字符，dynamic 段不进 cache |
| Layer 5 自动补救跑飞 | 每条 tool_call 最多补救 1 次；handler 失败降级为 nextAction 文本 |
| Layer 6 自评引入长延迟 | 异步跑 + fire-and-forget |

## 7. 不在本次范围

- 工具结果可视化（separate concern）
- 工具执行后端重写（不影响 prompt）
- 跨 session 工具学习（远期）

---

**核心承诺**：6 层每层独立可上线、独立可度量。第 1 阶段完成后用户做长任务时，会感受到「工具调用一次成功率显著提高、token 消耗明显降低」。