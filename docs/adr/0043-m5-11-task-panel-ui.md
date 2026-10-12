# ADR-0043 · M5-11 任务面板 UI — 纯展示、IPC channel、TaskCreateWizard

- **状态**：accepted
- **日期**：2026-10-11
- **关联**：[SPEC §19 M5-11](../SPEC.md) · [PROGRESS §60.6](../PROGRESS.md) · ADR-0038（M5-10）· ADR-0042（M5-08）

## 上下文

SPEC §19 M5-11 要求「任务面板 UI（列表、创建向导、暂停/恢复/删除、立即触发、历史与用量）· renderer · M5-10 · 创建 cron 任务并按点执行」。

现状（M5-10 v1.46 已落地）：

- `@shanhai/contracts/types/task.ts`：`TaskQueue` 接口 + `EnqueueInput / ScheduledTask / TaskRun / TaskPayload / CronExpression` 类型已就位；IPC envelope params/result 形状尚未在 contracts 声明
- `@shanhai/kernel/src/task/task-queue.ts`：`TaskQueue` 实现 + `TaskScheduler` 调度器；`enqueue / list / cancel / pause / resume / triggerNow / history` 全方法已就位
- `@shanhai/storage`：`TaskScheduleRepository / TaskRunRepository` 全部 CRUD 已就位（migration 001）
- `@shanhai/desktop`：
  - `IpcRouter` 已含 §M5-08 多 session 路由 + 7 channel 分发；新增 `task.*` 7 条 channel 走同一 dispatch pattern
  - `bootstrapRuntime` 已构造 `taskQueue` + `taskScheduler`；挂在 `RuntimeHandle` 上
  - `preload-api.ts` 已有 `subscribe / subscribeSession` + `invoke<TParams, TResult>`；新增 task.* invoke 即可
- `apps/renderer/src/app/layout.tsx`：现有 12+ 面板组件（`SessionList / Dashboard / ChatMessage / ToolCard / PermissionDialog / DiffViewer / YoloPanel / UncommittedSnapshotBanner` 等），全部"纯函数式 + 事件 + 状态从 caller 注入"

约束：

- `App` 主线保持纯展示（§0.1 硬规则 9）；task 数据通过 store 注入
- 纯 React 18 + 现有 minimal 组件风格（不引第三方 UI 库）
- §13.1 后台口径：channel 必须走白名单 + envelope 形态
- IPC channel 错误码复用 §17.2 / ADR-0031；新增 E_TASK_* 三个（E_TASK_INVALID_CRON / E_TASK_NOT_FOUND / E_TASK_RUNNING）

## 决策

### 双面板布局

1. **任务面板（`TaskPanel`）**：右侧栏（与 SessionList / Dashboard 同位），三段式
   - **列表段**：所有 task（`ScheduledTask[]`）按 kind 分组（cron / queue）；每行显示名称 + kind + 启用 + 上次运行 + 下次运行 + 操作按钮（暂停/恢复/删除/立即触发）
   - **创建向导段**：`TaskCreateWizard` 切换可见；表单含 name / kind / cron（仅 cron）/ timezone / workspaceRoot / prompt / yolo / budget；提交后调 `task.create` IPC
   - **历史段**：选中某 task 后展示 `TaskRun[]`（最近 N 条）；每行含 startedAt / finishedAt / status / error / usage

2. **App 任务入口**：复用现有 SessionList 区域下方的 "+ 任务" 按钮 → 切换右侧 panel 显隐（与 SessionList 同位并列）；默认隐藏，与现行 SessionList 风格一致

### IPC channel 设计（7 条）

| 通道 | params | result |
|---|---|---|
| `shanhai.task.list` | `{ kind?: 'cron' \| 'queue'; enabled?: boolean }` | `ScheduledTask[]` |
| `shanhai.task.create` | `EnqueueInput` | `{ taskId: TaskId }` |
| `shanhai.task.cancel` | `{ taskId: TaskId }` | `{ cancelled: true }` |
| `shanhai.task.pause` | `{ taskId: TaskId }` | `{ paused: true }` |
| `shanhai.task.resume` | `{ taskId: TaskId }` | `{ resumed: true; nextRunAt: IsoTimestamp \| null }` |
| `shanhai.task.trigger` | `{ taskId: TaskId }` | `{ runId: RunId }` |
| `shanhai.task.history` | `{ taskId: TaskId; limit?: number }` | `TaskRun[]` |

`IpcChannel` 与 `IPC_WHITELIST` 同步扩 7 条。`RouterOptions.pool` 复用既有；本卡新增 `taskQueue` 可选字段注入（向后兼容：未注入时返 E_NOT_READY）。

### 组件拆分（cognitive complexity ≤ 8 / 函数）

1. `TaskPanel` —— 容器；props = `{ tasks, onSelectTask, onCreate, onPause, onResume, onCancel, onTrigger, history, selectedTaskId, busy, error }`
3. `TaskList` —— 列表；按 kind 分组渲染（cron / queue）
4. `TaskItem` —— 单行；含 name / cron / nextRunAt / 上次运行 / 操作按钮
5. `TaskCreateWizard` —— 表单；分两步（基础信息 + payload）；提交校验 cron（5 字段合法性 + 间隔 ≥ 10 分钟）
6. `TaskHistoryPanel` —— 历史；渲染 `TaskRun[]`；每行显示 startedAt / finishedAt / status / 用量 / error
7. `CronPreview` —— 实时显示 cron 解析结果（nextRunAt / 间隔）
8. `BudgetForm` —— budget 输入（maxTokens / maxCostUsd / maxToolCalls / onExceed）

每组件 ≤ 80 行；测试覆盖 ≥ 6 用例 / component。

### §0.1 守门

- **App 主线不变**：task 入口仅是 SessionList 下方的「+ 任务」按钮 + 切换右侧 panel 显隐；App 不持 task store 状态
- **cron 守门**：创建向导前端校验（5 字段 / 合法 / 必含 0/10/20/30/40/50 之一）+ 后端 IPC 兜底（§0.10）
- **错误码一致性**：E_TASK_INVALID_CRON / E_TASK_NOT_FOUND / E_TASK_RUNNING；复用 §17.2 envelope 错误响应

## 影响

### 新增（4 个文件）

| 文件 | 内容 |
|---|---|
| `apps/renderer/src/app/task-panel.tsx` | TaskPanel + 子组件 5 个（TaskList / TaskItem / TaskCreateWizard / TaskHistoryPanel / CronPreview）|
| `apps/renderer/src/app/task-panel.test.tsx` | 单测（TaskPanel 8 + TaskCreateWizard 5 + TaskHistoryPanel 3 + CronPreview 2 = 18 用例）|
| `docs/adr/0043-m5-11-task-panel-ui.md` | 本 ADR |
| `docs/PROGRESS.md §61` | 流水登记 |

### 修改（7 个文件）

| 文件 | 变更 |
|---|---|
| `packages/contracts/src/types/ipc.ts` | `IpcChannel` + `IPC_WHITELIST` 扩 7 条 task.*；新增 `TaskCreateParams / TaskListResult / TaskIdParams / TaskHistoryParams` 等 envelope |
| `packages/desktop/src/ipc/ipc-router.ts` | `RouterOptions.taskQueue` 可选注入；`handle(channel, ...)` 扩 7 case dispatch |
| `packages/desktop/src/ipc/ipc-router.test.ts` | task.* 7 用例（list/create/pause/resume/cancel/trigger/history + 错误形态）|
| `packages/desktop/src/main/main.ts` | 把 `runtime.taskQueue` 注入 `IpcRouter` |
| `packages/desktop/src/preload/preload-api.ts` | 扩 7 个 invoke method（类型层；invoke 走 IpcChannel 泛型）|
| `packages/desktop/src/preload/preload-api.test.ts` | 验证 IPC_WHITELIST 包含新 7 条 channel |
| `apps/renderer/src/main.tsx` | `App` 加 task 入口按钮 + `TaskPanel` 渲染入口（不持 state）|

### SPEC / PROGRESS

- SPEC §19 `M5-11` `[ ]` → `[x]` + 卡级 v1.51 注记
- SPEC §21.4 加 v1.51 变更行
- PROGRESS §61 流水登记
- §20.2 登记 ADR-0043

## 不实施（§0.1 硬规则 9）

- **不实现真拖拽编辑**——纯按钮面板；拖拽后续若真加入再做
- **不实现任务依赖（DAG）**——M5-11 范围仅单任务 CRUD + cron 触发；DAG 留 §10.6 后续
- **不动 `TaskQueue` 实现 / `TaskScheduler`**——仅 IPC + renderer + envelope 扩口
- **不实现批量操作**——本卡做窄；批量触发留后续
- **不实现 §16.6 dashboard v2 用量聚合**——M5-18 范围