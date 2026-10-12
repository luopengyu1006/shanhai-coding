# ADR-0048 · M5-18 仪表盘 v2 — 4 IPC channel + SQL 聚合扩展 + 纯展示面板

- **状态**：accepted
- **日期**：2026-10-12
- **关联**：[SPEC §19 M5-18 / §14.2.2 / §6.8 / §15.3](../SPEC.md) · [PROGRESS 当前状态快照 §3 / §4](../PROGRESS.md) · ADR-0014（勾选口径）· ADR-0022（最小面 handle 范式）· ADR-0031（错误码表）· ADR-0043（task panel 渲染层契约）· ADR-0045（permission panel 范式）· ADR-0046（session history 范式）· ADR-0047（A-5 / electron 依赖残余 stub）

## 上下文

PROGRESS §3「装配缺口」收口后，§19 §4「已勾选但不可用」残余 stub 还有 2 处（CLI runtime + McpBridge 跨进程隔离）。这两条与 UI 推进无直接关联。

§19 M5-18 标 `[ ]` 未勾选。SPEC §14.2.2 列了 4 类仪表盘展示项：
1. 按 role 堆叠柱状图（§15.3 `llm.tokens.prompt` / `llm.cost.usd` per role）
2. 按模型分组表格（per `(providerId, modelId)`）
3. 缓存命中率折线（§15.3 `llm.cache_hit_ratio`）
4. 预算条 + 熔断状态（§6.8 daily / monthly cap + 60/80/90/100% 阶梯）

数据源 §12.1 `usage_record` 表已存在并被 `UsageRepository.aggregate / dailyCost / monthlyCost` 使用，但**没有** byRole / byModel / cacheHitSeries 三类 SQL 聚合。

`GlobalCostCap`（M5-19）已实现 `check()` 返回完整 CapDecision（daily/monthly + allowed + reason），但没有 IPC 通道暴露到 renderer。

按 §0.2「单任务执行流」+ §0.1 硬规则 9「不实现 SPEC 外功能」+ §3.2「包依赖图」：
- §19 §14.2.2 列的 4 类展示全在 v2 范围内
- §14.2.2 列的「本 run / 本会话」卡片（per-session / per-run 视图）—— 依赖按 run / session GROUP BY 透视表，**本卡不做**（v3 范围）
- 工具 schema 占用 + 裁剪明细 —— 依赖 `BudgetReport.bySection.tools` 持久化或事件溯源，**本卡不实现**（留 M5-22 性能轮）

## 决策

### 1. SQL 聚合扩展（UsageRepository 3 个新方法）

`UsageRepositoryHandle` 接口新增 3 个只读聚合方法，签名严格遵循「窗口起止入参 + readonly 返回」：

| 方法 | GROUP BY | 排序 | 关键守门 |
|---|---|---|---|
| `byRole({ from, to })` | `role` | `total_cost DESC, role ASC` | — |
| `byModel({ from, to })` | `(provider_id, model_id)` | `total_cost DESC, provider_id ASC, model_id ASC` | 同一 provider 不同 model 必分行不合并 |
| `cacheHitSeries({ from, to })` | `strftime('%Y-%m-%d', at)` | `day ASC` | `prompt=0` 的日跳过（防除零 + 业务口径） |

`v3 候选`：per-session / per-run 过滤（按 `session_id IS NULL OR = $sessionId` + `run_id IS NULL OR = $runId` 加 SQL 谓词）。本卡 envelope 留 `sessionId?` / `runId?` 字段但 handler 层不消费（注释明示 v3 升级路径）。

### 2. 4 条 IPC channel + envelope

`IpcChannel` 扩 `shanhai.usage.{byRole, byModel, cacheHitSeries, budgetStatus}`，全部进 `IPC_WHITELIST`。

`§19 M5-18` 之前已有 `shanhai.memory.list` / `shanhai.config.get` 等纯查询类 channel（`needPool` 豁免）。本卡同型：

- `RouterOptions.usage?: UsageRepositoryHandle` —— `byRole / byModel / cacheHitSeries` 三聚合需要
- `RouterOptions.globalCostCap?: GlobalCostCap` —— `budgetStatus` 需要
- `needPool` 守门扩展 4 条豁免（usage.* 不需 session_lock）

错误码与 §17.2 / ADR-0031 一致：E_NOT_READY（未注入 usage / globalCostCap）+ E_BAD_REQUEST（缺 `{from, to}`）。

`BudgetStatusResult` 含完整 §6.8 阶梯所需字段：`allowed` / `scope` / `usedCostUsd` / `capCostUsd` / `remainingUsd` / `reason` + 扩展字段 `dailyUsedCostUsd` / `dailyCapCostUsd` / `monthlyUsedCostUsd` / `monthlyCapCostUsd` / `asOfIsoTimestamp`。

### 3. 纯展示面板 `DashboardV2`

范式与 M5-16 PermissionRulesPanel / M5-11 TaskPanel / M5-09 SessionHistoryPanel / A-5 C 计划 Electron-main.cjs 完全同型：
- 纯函数式 React 组件 + 数据从 caller 注入
- `visible = props.onRefresh !== undefined`（向后兼容）
- 错误码与 §17.2 一致（不在渲染层抛）
- 4 子组件：`ByRoleStackedChart` / `ByModelTable` / `CacheHitSeriesChart` / `BudgetStatusBar`
- 时窗切换（today / month / all）由 caller store 维护，组件层只透传 `scope` + `onChangeScope`
- §14.2.2「< 30% 高亮告警」（缓存命中率折线）通过 `data-warn` attribute 暴露给 CSS

`BudgetStatusBar` 实现 §6.8 阶梯：
- `allowed=true, scope=null` → 渲染日 / 月预算条 + 绿色徽章
- `allowed=false, scope='daily'` → 红徽章 + daily 进度条满
- `allowed=false, scope='monthly'` → 红徽章 + monthly 进度条满
- 无 cap 配置 → 渲染「无 cap：未配置日 / 月费用上限」空态

### 4. §0.5 DoD + §0.1 硬规则守门

- 硬规则 5（verify 必须绿）：测试 7 + 8 + 17 + 2 = 34 新用例（红→绿 流程）全绿
- 硬规则 6（严格 TypeScript）：无 `any` + `exactOptionalPropertyTypes: true` 严格遵守（`onRefresh?` 与 `onChangeScope?` 可选）
- 硬规则 9（不实现 SPEC 外功能）：per-session / per-run 透视 / 裁剪明细 / HMR / vite-dev-server 全部留给后续卡
- 硬规则 10（配置类任务必须实证）：SQL 聚合用真 SQLite `:memory:` 测（不是 InMemoryDbHandle 桩）+ IPC router 测真 dispatch + renderer 测真 jsdom

## 拒绝的备选

- **(a) 在 IPC router 内做 SQL 聚合（绕过 UsageRepository）**：破坏 §3.2 包依赖（desktop 不应直接拼 SQL）
- **(b) 在 UsageRepository 内加 sessionId / runId 过滤**：`v2 设计范围` 注释明示「不做 sessionId/runId 过滤」—— 留 v3
- **(c) 把 §14.2.2「本 run / 本会话」卡片也做了**：依赖按 run / session GROUP BY 透视表（不在 v2 范围）
- **(d) §19 §5.6 缓存命中率展示接 `CacheHitPointView` 数字但不做 < 30% 高亮**：违反 §14.2.2「缓存命中率折线（按轮次），低于 30% 时高亮告警」
- **(e) 工具 schema 占用 + 裁剪明细也一起做**：依赖 `BudgetReport.bySection.tools` 在 `usage_record` 之外的持久化 / 事件溯源，超出 v2 SQL 聚合范围

## 影响

- §19 M5-18 `[ ]` → `[x]`（首次勾选）
- §19 第 3 条「§19 卡片还差 2 张（M5-17 / 18）+ Phase 2 fork / md」现在精确化为「M5-17 / utilityProcess / electron-builder」+ 「M5-09 Phase 2 fork / md」
- §3.2 ALLOWED_DEPS：usage.globalCostCap 注入走 `runtime.costCap`（已存在）+ usage 句柄走 `runtime.usageRepo`（已存在），**desktop 不需要新加依赖**
- §20.2 登记 ADR-0048；§21.4 v1.55 变更行
- `pnpm verify` 全绿：biome 0 / boundaries 0 / ci:guard ✓ / typecheck 0 / vitest **142 files / 2032 passed** / 5 skipped / 2 todo（净 +27 用例：storage +7 / desktop +10 / renderer +19 / contracts +0 仅类型）

## 验证

| 步骤 | 命令 / 操作 | 预期 |
|---|---|---|
| 1 | `pnpm --filter @shanhai/storage test src/repos/usage-repository.test.ts` | 18 / 18 passed（新增 7 条真 SQL byRole / byModel / cacheHitSeries） |
| 2 | `pnpm --filter @shanhai/desktop test src/ipc/ipc-router.test.ts` | 50 / 50 passed（新增 8 条 usage.* 4 channel dispatch + E_NOT_READY + 不需 pool） |
| 3 | `pnpm --filter renderer test src/app/dashboard-v2.test.tsx` | 17 / 17 passed（4 子组件 + 容器 visible/off + scope toggle + busy + error） |
| 4 | `pnpm --filter renderer test src/main.test.tsx` | 18 / 18 passed（新增 2 条 dashboardV2 装配：缺失不渲染 / onRefresh 注入时渲染） |
| 5 | `pnpm verify` | 全绿（biome / boundaries / ci:guard / typecheck 14 workspace / vitest 142 files 2032 passed） |
| 6 | `pnpm --filter @shanhai/kernel typecheck` | exit 0（kernel InMemoryUsageRepo + orchestrator.test duck-type 都补齐 3 个新 stub 方法） |
| 7 | `pnpm --filter @shanhai/contracts typecheck` | exit 0（4 channel + envelope 全在 IPC_WHITELIST） |

---

**下一步候选（按 SPEC §19 自然顺序，建议下一张）**：

1. **M5-17 Trace UI**（推荐）—— 火焰图 + span 树 + 时长 / token / 费用面板 + 下钻到消息 / 工具回调
2. **§4 stub #2（CLI runtime skeleton）** —— 把 `shanhai run / task / session / mcp` 全部从 skeleton 推到 SPEC §17.1 完整形态
3. **§4 stub #3 残余（utilityProcess 真进程化）** —— M1-21 Step 2 真正落地
