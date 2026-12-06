# 定时任务 v2（§10.6 重构）设计说明

> 参考 DeepSeek Harness `packages/schedule`（v0.2.1-rc.2）的分层设计，
> 把本项目原来「只有 cron + 每分钟轮询 + 无时区」的 TaskQueue 升级为
> 「六种规则 + 显式时区 + 精确 timer + 交付历史」的调度子系统。
> （v1 已于 2026-12-06 整体下线，本系统是定时任务唯一实现，见 ADR-0098。）

## 1. 原实现的三处硬伤

| 位置 | 问题 |
|---|---|
| `packages/contracts/src/types/task.ts` | 规则只有 `kind: 'cron' \| 'queue'`，无法表达「每天 9 点」「10 分钟后」 |
| `packages/kernel/src/task/cron.ts` | 强制 cron 最小间隔 10 分钟；`timezone` 字段存了但**从未参与计算**（全部按 UTC） |
| `packages/kernel/src/task/task-queue.ts` | `TaskScheduler` 每分钟 `setInterval` 轮询；停机期间错过的触发只推进一次，语义含糊 |

结论：既不够灵活（只能写 cron），也不够准（时区被忽略、触发延迟最多 1 分钟）。

## 2. DSH 的可借鉴点

1. **规则与时刻解耦**：存「已提交的下一次目标时刻」（`scheduledAt`），调度器只比较时刻，
   不重新解析规则。规则语义收敛在纯函数里，可单测。
2. **规则族而非单一 cron**：`after / at / every / daily / weekly / cron`，后三者必须显式带
   IANA 时区（不猜本机）。
3. **补投只投最近一次**：周期规则在长时间停机后不逐条回放（否则重启即风暴）。
4. **一次性规则投递后置 inactive**，不物理删除 → 交付历史可回看。
5. **单 timer**：为最近的目标挂 `setTimeout`（而非固定频率轮询），变更后重算。

本项目**没有照搬**的部分：DSH 的投递是「往原会话 inbox 追加一条 user message」，
本项目的 `orchestrator.start({trigger:'schedule'})` 是「起一个新 run」，语义不同，
因此保留后者（与既有 task 面板、run 历史、成本核算一致）。

## 3. v2 架构

```
contracts/schedule.ts          契约：ScheduleRule（6 种）/ ScheduleRecord / ScheduleRun / ScheduleService
        │
kernel/task/schedule-rules.ts  纯函数：时区（Intl + DST）/ cron 解析 / 首次目标 / 到期补投
kernel/task/schedule-service.ts  服务：CRUD + 精确 timer + 交付回执
        │
storage: migration 020 + scheduled-task-repository.ts（scheduled_task / scheduled_task_run）
        │
tools-builtin/schedule-tools.ts  模型工具：schedule_create / list / update / delete / history
        │
desktop/ipc-router.ts            IPC：schedule.list / create / update / delete / pause / resume / trigger / history
```

### 3.1 存储

新增两张表（v1 的 `task_schedule` / `task_run` 已由 migration 021 DROP，见 §5 与 ADR-0098）：

```sql
scheduled_task(id, title, status, rule_json, payload_json, scheduled_at,
               session_id, last_run_at, created_at, updated_at)
scheduled_task_run(id, task_id, run_id, session_id, scheduled_at, delivered_at,
                   finished_at, status, error, prompt, usage_json)
```

`status`：`active`（等投递）/ `paused`（用户暂停）/ `inactive`（一次性已投完或周期无后续）。

### 3.2 规则语义

| kind | 参数 | 首次目标 | 到期后 |
|---|---|---|---|
| `after` | `afterSeconds` | now + N | 结束 |
| `at` | `at`（RFC 3339） | 规则时刻 | 结束 |
| `every` | `everySeconds`（≥60） | now + N | 锚点 + N×k，只投最近一次 |
| `daily` | `time` + `timeZone` | 时区内下一个 HH:mm | 下一个未来本地时刻 |
| `weekly` | `time` + `weekdays`(ISO 1–7) + `timeZone` | 下一个匹配星期 | 同上 |
| `cron` | `expression` + `timeZone` | 下一个匹配分钟 | 同上 |

时区用 `Intl.DateTimeFormat` 反解日历分量（DST 感知）：
- **空洞**（本地时刻不存在，如美东 3 月第二个周日 02:30）→ 顺延到空洞之后；
- **重叠**（出现两次）→ 取较早的一次。

cron 采用 Vixie 语义：日/周字段都受限时取 **OR**，任一是 `*` 则由另一个决定。

### 3.3 调度

- 服务自持**一个** `setTimeout`，指向 `active` 任务中最早的目标；`unref()` 不阻塞进程退出。
- `create / update / delete / pause / resume / 投递完成` 都触发 `requestDrive()` 重算。
- 到期处理：`resolveOccurrence(rule, target, now)` 给出「本次投递哪个时刻」+「下一次目标」；
  投递失败**不推进目标**，下一轮自然重试。

### 3.4 模型工具

模型可直接对话创建：

```
schedule_create { title, prompt, daily: { time: "09:00", time_zone: "Asia/Shanghai" }, yolo: true }
schedule_create { title, prompt, after_seconds: 600 }
schedule_create { title, prompt, cron: { expression: "0 9-18 * * 1-5", time_zone: "Asia/Shanghai" } }
schedule_list   { status: "active" }
schedule_update { id, daily: { time: "10:00", time_zone: "Asia/Shanghai" } }
schedule_delete { id }
schedule_history{ id, limit: 10 }
```

恰好一个时间选择器；模型未装配 `ctx.services.schedule` 时按 §0.4 报 `service_unavailable`。

## 4. 验证

```bash
# 构建
node ./node_modules/typescript/bin/tsc -b packages/contracts packages/storage packages/kernel packages/tools-builtin
node ./node_modules/typescript/bin/tsc --noEmit -p packages/desktop

# 测试（97 项全绿）
node ./node_modules/vitest/vitest.mjs run packages/kernel/src/task packages/storage/src/db
```

覆盖：规则规范化、时区/DST（美东春季空洞 + 秋季重叠）、cron Vixie OR、六种规则首次目标、
补投不风暴、CRUD、compare-and-update 冲突、暂停恢复重锚、投递失败不推进。

## 5. 接手要点

- ~~旧 `TaskQueue` / `task_schedule` 未删；两套并存是刻意的（旧 IPC / 旧数据零迁移成本）。~~
  **2026-12-06 更新（ADR-0098）：v1 已整体下线** —— TaskQueue/TaskScheduler 全链路移除、
  `task_schedule` / `task_run` 由 migration 021 DROP（下线前两库实测 0 行，
  生产入口全部不可达）。定时任务唯一入口 = 本系统（顶栏「定时」按钮 / `schedule_*` 工具）。
- 想加新规则种类：只改 `schedule-rules.ts` 的 `normalizeRule` + `computeFirstTarget` +
  `resolveOccurrence` 三个 switch，`contracts/schedule.ts` 加一个 zod schema 与联合成员。
- UI 面板已接入：顶栏「定时」按钮 → 抽屉（`ScheduleDrawer`）。表单按规则类型切换字段，
  时区必填项由前端粗校验、语义校验交内核（避免两套规则判定漂移）。
  renderer 侧不另存 store —— 数据源唯一是 `scheduled_task` 表，写操作后重拉。
- 待办：真正跑起来需保证 runtime 已起（桌面端常驻 / `shanhai daemon`），否则任务到点无人投递。

> AI生成
