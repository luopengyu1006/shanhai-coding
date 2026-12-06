# ADR-0098 · §10.6 v1 TaskQueue 下线：定时任务收敛到 v2 单一入口

- 日期：2026-12-06
- 状态：已实施（Accepted）
- 关联：ADR-0038（M5-10 TaskQueue 落地）、ADR-0043（M5-11 任务面板 UI）、`docs/DESIGN-SCHEDULE-V2.md`

## 背景

定时任务长期存在两套系统并存：

| | v1 TaskQueue（M5-10/11） | v2 ScheduleService（§10.6 v2） |
|---|---|---|
| 顶栏入口 | 「任务」按钮（历） | 「定时」按钮（时） |
| 规则 | cron（间隔 ≥ 10 分钟）+ queue（手动） | after/at/every/daily/weekly/cron + 显式时区 |
| 调度 | 每分钟轮询 | 单个精确 setTimeout |
| IPC | `shanhai.task.*` 7 条 | `shanhai.schedule.*` 8 条 |
| 存储 | `task_schedule` / `task_run` | `scheduled_task` / `scheduled_task_run` |
| 模型工具 | 无 | `schedule_create/list/update/delete/history` 五件套 |

当初并存的理由（`DESIGN-SCHEDULE-V2.md`：旧 IPC / 旧数据零迁移成本）在实践中失去意义——
**v1 在生产是一条不可达的死代码链**，实测证据（2026-12-06）：

1. **桌面 UI 空壳**：生产装配里 v1 任务面板回调全部为 noop（`entry.tsx` EMPTY_PROPS），
   打开抽屉只会显示「任务域未启用」；
2. **无事件推送**：production 没有任何代码派发 `task.list` RendererEvent（仅测试夹具使用）；
3. **CLI 骨架占位**：`shanhai task list` 永远返回空数组 + "await M5-13.2" 提示，create/cancel/trigger 从未接线；
4. **无生产数据**：dev 库与打包版库的 `task_schedule` / `task_run` 均为 0 行（SQLite 只读实测）；
5. **空转调度**：v1 `TaskScheduler` 每分钟轮询一张永远为空的表。

此外，两个抽屉（任务 / 定时）同定位同 z-index 且共享 CSS，同时打开时上层完全遮盖下层；
按钮悬停文案「任务 · 定时 / 队列」与「定时任务」语义撞车，用户无法区分。

## 决策

**移除 v1 全链路，定时任务功能收敛到 §10.6 v2（ScheduleService）单一入口。**
`queue`（手动触发 + 历史）语义由 v2 `schedule.triggerNow`（手动投递一次，不改锚点）覆盖，
无能力缺口。

### 变更清单（自底向上）

1. **contracts**：删 `types/task.ts`（v2 唯一复用的 `asTaskId/asTaskRunId` ID 工厂迁至 `ids.ts`）；
   `ipc.ts` 删 `shanhai.task.*` channel/envelope/白名单 7 条与 `RendererTaskListEvent`。
2. **storage**：删 `TaskScheduleRepository` / `TaskRunRepository`；**migration 021** DROP
   `task_schedule` / `task_run`（先子后父，无需 foreignKeysOff；两库实测 0 行）。
   migration 001 历史不动，新库 001 建表后由 021 删除。
3. **kernel**：删 `task-queue.ts` / `cron.ts` / `TaskScheduler` 及单测；
   `bootstrapRuntime` 移除 taskQueue / taskScheduler 装配与 `taskPollIntervalMs` 选项。
4. **desktop**：`ipc-router` 删 `task.*` 路由与私有方法段；`main.ts` 撤注入；preload 注释更新
   （白名单由 contracts 收敛，无需改代码）。
5. **renderer**：删「任务」按钮 / `TaskDrawer` / `task-panel` / `task-store` / `use-task-store` /
   `selectTasks` / `useTaskPanelProps`；`entry.tsx` 撤 Provider 与 noop 回调；
   `applyStoreToProps` 移除 taskStore 位置参数；测试夹具（electron-harness / e2e / deepEqual
   测试）同步收缩——task 抽屉的结构覆盖由 `ScheduleDrawer` 同型断言承接，panel hook 覆盖由
   `useSchedulePanelProps` 新增用例承接。
6. **cli**：`daemon` / `remote` 撤 `taskScheduler.start()/stop()`（v2 scheduleService 已在
   bootstrapRuntime 内部启动/停止）；删 `shanhai task` 骨架子命令。
7. **docs**：`DESIGN-SCHEDULE-V2.md` 「两套并存是刻意的」表述更新；旧 ADR-0038/0039/0043
   作为历史记录不改。

## 风险与后果

- **DROP 表不可逆**：两库实测 0 行 + 生产无写入方，风险可控；若未来发现旧环境有 v1 数据，
  数据已不可恢复（决策时点已确认接受）。
- **对外 IPC 破坏性变更**：`shanhai.task.*` 7 条 channel 从白名单移除，旧 renderer 调用会
  走 `E_UNKNOWN_CHANNEL`——但生产 renderer 与本仓库同包发布，无独立旧客户端。
- **CLI 命令移除**：`shanhai task list` 骨架删除；如未来需要 CLI 查定时任务，在 v2 上另做
  `shanhai schedule` 子命令。
- 正收益：桌面端少一个每分钟空转的轮询 timer；定时任务入口唯一（「定时」按钮）；
  顶栏文案语义不再撞车。

## 验证

- `tsc -b packages/contracts packages/storage packages/kernel packages/tools-builtin` +
  `tsc --noEmit -p packages/desktop` + `tsc --noEmit -p packages/cli` + renderer typecheck 全绿；
- vitest 全仓（kernel / storage / desktop / renderer / cli）全绿；
- migration 021 在新库（001→021 全量）与旧库（增量到 021）双路径验证；
- biome 全绿。

> AI生成
