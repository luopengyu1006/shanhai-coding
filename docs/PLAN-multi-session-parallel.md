# 多会话并行后台执行 · 推进方案（PLAN-multi-session-parallel）

> 目标读者：**负责实现的 LLM / AI 编码助手**。
> 本文档与 `SPEC.md` 配套使用：实现前先读 SPEC §0（元指令 / 硬规则）、§0.2（单任务执行流程）、§0.5（DoD）。
> 本方案不引入 SPEC 之外的新功能；所有任务卡完成后，需同步更新 SPEC §13（IPC 契约表）与 §19（里程碑 checklist）。

---

## 1. 问题陈述

**用户报告的症状**：新建会话 A → 输入并发送 → 在 LLM 正在回复（或尚未开始回复）时，切换到会话 B 或点「+ 新建」→ 会话 A 的回复**不再继续**（用户视角：数据没有后台静默处理）。期望：多会话任务并行执行，切走不打断，切回能看到完整结果。

**复现步骤**（后续每个阶段完成后都要跑一遍）：

1. 启动 `pnpm dev`，新建会话 A，发送一条会产生长回复的消息。
2. 在流式输出进行中，点击侧栏另一个会话 B（或点「+ 新建」）。
3. 等待足够长的时间（超过 A 的回复所需时间）。
4. 切回会话 A。
5. **当前错误行为**：A 的回复停在切走那一刻 / 完全不出现。
6. **目标行为**：A 的回复完整呈现；若切回时仍在流式中，继续实时渲染；侧栏在 A 运行期间始终显示运行中状态。

---

## 2. 根因分析（已核实的代码证据）

结论先行：**kernel 的 run 本身不会因切换而中断**——`runLoop` 是 fire-and-forget，事件照常 `appendEvent` 落库。真正的问题在「事件路由」与「回来后的追赶」两层：

### 2.1 切走时：renderer 主动退订，main 撤掉事件路由

- [useShanhaiActions.ts L517-526](file:///d:/Agent/deerflow-local-code/codeL/apps/renderer/src/hooks/useShanhaiActions.ts#L517-L526)：`onSelectSession` 切会话前调 `releaseSubscribed(api, currentSid)`。
- [useShanhaiActions.ts L501-515](file:///d:/Agent/deerflow-local-code/codeL/apps/renderer/src/hooks/useShanhaiActions.ts#L501-L515)：`onCreateSession`（「+ 新建」）同样调 `releaseSubscribed`。
- [useShanhaiActions.ts L139-164](file:///d:/Agent/deerflow-local-code/codeL/apps/renderer/src/hooks/useShanhaiActions.ts#L139-L164)：`releaseSubscribed` 发 `shanhai.session.unsubscribe`。
- [ipc-router.ts L1064-1093](file:///d:/Agent/deerflow-local-code/codeL/packages/desktop/src/ipc/ipc-router.ts#L1064-L1093)：`handleSessionUnsubscribe` 在最后一个 subscriber 离开时 `entry.unsubscribeOrchestrator()`（撤销事件路由回调）并 `pool.release(sessionId)`。

后果：旧会话的 `AgentEvent` 不再经 `shanhai.event` 转发到 renderer（router 只转发仍有订阅的 session）。

### 2.2 run 本身继续跑，数据照常落库（用户看不见的"后台"）

- [orchestrator.ts L252](file:///d:/Agent/deerflow-local-code/codeL/packages/kernel/src/orchestrator/orchestrator.ts#L252)：`runLoop` fire-and-forget，与订阅者无关。
- [orchestrator.ts L377-381](file:///d:/Agent/deerflow-local-code/codeL/packages/kernel/src/orchestrator/orchestrator.ts#L377-L381)：`emit()` 无 handler 时仍 `deps.publish` + `appendEvent` 落 EventStore。
- 唯一能中断 run 的是 `abortRun`（仅 `shanhai.session.interrupt` 触发，[ipc-router.ts L994-1025](file:///d:/Agent/deerflow-local-code/codeL/packages/desktop/src/ipc/ipc-router.ts#L994-L1025)）。

### 2.3 切回时：既不重新订阅，也不追赶缺失事件

- `onSelectSession` **没有** `ensureSubscribed`——重新订阅只发生在再次 `onSend` 时（[useShanhaiActions.ts L419](file:///d:/Agent/deerflow-local-code/codeL/apps/renderer/src/hooks/useShanhaiActions.ts#L419)）。
- [useShanhaiActions.ts L549-553](file:///d:/Agent/deerflow-local-code/codeL/apps/renderer/src/hooks/useShanhaiActions.ts#L549-L553)：`loadAndSeedSession` 只在 `messagesBySession[id]` 为空时触发；而 user 消息已乐观写入（length > 0）→ **历史回放被跳过**，后台完成的 assistant 回复永远不出现。

### 2.4 派生问题

1. **上下文丢失**：`onSend` 用 renderer 本地 store 拼 history（`buildHistoryForSend`，[useShanhaiActions.ts L284-308](file:///d:/Agent/deerflow-local-code/codeL/apps/renderer/src/hooks/useShanhaiActions.ts#L284-L308)）——后台完成但 renderer 没收到的回复，不会进入下一次 send 的上下文。
2. **pool 语义错位**：`pool.acquire/release`（会话锁 + 容量，SPEC §10.4「会话级互斥」）被绑在 UI 订阅生命周期上（[ipc-router.ts L1037-1043 / L1081-1089](file:///d:/Agent/deerflow-local-code/codeL/packages/desktop/src/ipc/ipc-router.ts#L1027-L1093)）。run 还在跑时锁就被释放；且 `poolMax=4` 容量被"订阅过的会话"占用而非"运行中的会话"。
3. **无并行可视化**：侧栏没有 per-session 运行状态，用户无法感知后台任务。

---

## 3. 目标状态与不变量（Invariants）

实现完成后，以下不变量必须全部成立（P0 阶段先把它们写成测试锁住）：

| # | 不变量 |
|---|---|
| I1 | 切会话 / 点「+ 新建」/ 关窗 **绝不** abort 任何 in-flight run。唯一 abort 入口是用户显式「停止」与应用退出。 |
| I2 | run 产生的每个事件最终都在 EventStore 中（已满足，保持）。 |
| I3 | renderer 切回任一会话后，该会话的完整消息流（含后台完成部分）在 1 个 IPC 往返内可见；若仍在流式，继续实时渲染。 |
| I4 | 事件路由（订阅）与资源占用（pool slot / 会话锁）解耦：pool slot 生命周期 = run 生命周期。 |
| I5 | 同一会话连续两次 send：第二次 send 的 LLM history 必须包含第一次（哪怕第一次是后台完成的）的 assistant 回复。 |
| I6 | 多会话同时流式（≥3）互不干扰；单会话首 token 延迟不因并行数上升而显著劣化。 |
| I7 | 删除会话是唯一的强制清理入口：删运行中会话 → 先 abort 其 run 再清理。 |

---

## 4. 总体设计

```
┌─ renderer ─────────────────────────────────────────────────────────┐
│ StoreProvider: 全局唯一 onEvent 监听，按 env.sessionId dispatch     │
│ （已满足，不动）。新增：                                             │
│  - 切会话不再 unsubscribe；select 时做 catch-up（追赶缺失事件）      │
│  - store 记录 per-session lastSeq 与 running 状态（侧栏徽标）        │
└──────────────┬─────────────────────────────────────────────────────┘
               │ shanhai.event（envelope 新增 seq 字段）
┌──────────────▼─────────────────────────────────────────────────────┐
│ desktop ipc-router                                                  │
│  - subscribe/unsubscribe：只管事件路由 refcount，不碰 pool          │
│  - send：acquire pool → orchestrator.start → run 结束 release（已有）│
│  - 新增 events.since 追赶通道；envelope 携带 seq                    │
└──────────────┬─────────────────────────────────────────────────────┘
┌──────────────▼─────────────────────────────────────────────────────┐
│ kernel（基本不动）                                                   │
│  - Orchestrator.runLoop 与订阅者解耦（已满足）                      │
│  - RuntimePool：容量语义 = 运行中会话数（通过调用方修正实现）        │
│  - 新增：按 sessionId 查 active runId 的只读接口（供状态查询）       │
└────────────────────────────────────────────────────────────────────┘
```

**关键决策**：
- **D1 路由与资源解耦**：订阅是"看"，pool 是"跑"。看可以不占资源；跑必须占资源直到结束。
- **D2 追赶优于重连**：不追求"永远实时路由所有会话"，而是保证"切回时按 seq 增量补齐"。这样即使某会话一时无订阅（如重启后、定时任务会话），数据也不丢。
- **D3 history 以 main 侧 EventStore 为准**：send 的上下文由 main 从 EventStore 装配，renderer 传的 history 仅作兜底（解决 I5）。

---

## 5. 分阶段任务卡

> 每张卡按 SPEC §0.2 流程执行：红 → 绿 → 重构 → `pnpm biome check --write .` → `pnpm typecheck` → `pnpm test` → 勾选 checklist → `docs/PROGRESS.md` 追加一行。
> 阶段间有依赖：**P0 → P1 → P2 → P3**，P4/P5 可在 P3 后并行。

---

### P0 · 保护性测试：锁住不变量（先红后绿的"红"）

**包**：`@shanhai/kernel`、`@shanhai/desktop`

| 任务 | 内容 |
|---|---|
| P0-1 | kernel 单测：`Orchestrator` 订阅者全部离开后，run 仍跑完；`run.completed` 事件仍 `appendEvent` 落库；`aborts` 表在 run 结束后清空。 |
| P0-2 | desktop 单测（ipc-router）：`shanhai.session.unsubscribe` 后，已启动的 run 不被 abort（断言 `orchestrator.abortRun` 未被调用 / `activeRunIds()` 仍含该 runId）。 |
| P0-3 | desktop 单测：`shanhai.session.send` 启动的 run，其 pool slot 在 `out.done` settle 前始终持有、settle 后释放（现状已实现，补测试锁住）。 |

**验收**：测试存在且 P0-1/P0-2 在当前代码上**通过**（这两条现状本就成立；若失败说明根因分析有误，停下来在 `docs/QUESTIONS.md` 记录）。P3 之后这组测试必须持续全绿。

---

### P1 · main 侧：事件路由与 pool slot 解耦

**包**：`@shanhai/desktop`
**文件**：[ipc-router.ts](file:///d:/Agent/deerflow-local-code/codeL/packages/desktop/src/ipc/ipc-router.ts)

| 任务 | 内容 |
|---|---|
| P1-1 | `handleSessionSubscribe`（L1027-1062）：删除 `this.pool.acquire(sessionId)` 分支（L1037-1043）。subscribe 只注册路由 callback + refcount。 |
| P1-2 | `handleSessionUnsubscribe`（L1064-1093）：删除 `this.pool?.release(sessionId)`（L1081-1089）。unsubscribe 只移除路由。 |
| P1-3 | 确认 pool slot 唯一持有路径 = `handleSessionSend` 的 acquire（L839）+ `out.done.then(release)`（L910-920）；`handleSessionClose` / `session.delete` 中已有的 release 保留（作为兜底）。 |
| P1-4 | `poolMax` 复核：容量现在只被"运行中会话"占用，把桌面端装配处的 `poolMax` 从 4 提到 8（找到 desktop 装配 `RuntimePool` 处，搜索 `poolMax`）；并在 SPEC §16 配置表登记（若 poolMax 是配置项）。 |
| P1-5 | 更新相关单测：subscribe/unsubscribe 不再影响 `pool.status()`；原有「refcount 释放 pool」的测试改写为新语义。 |

**注意**：`handleSessionSend` 里 `pool.acquire` 抛 `E_POOL_CAPACITY` 时，错误要能到达 renderer 并展示（现状已返回 `lockError`，确认 renderer 的 `onSend` 错误分支能显示 `userMessage`）。

**验收**：`pnpm verify` 全绿；P0 测试全绿；手动：开 5 个会话各发一条消息来回切换，不再出现 `E_POOL_CAPACITY`。

---

### P2 · renderer：停止退订 + 切回即见

**包**：`apps/renderer`
**文件**：[useShanhaiActions.ts](file:///d:/Agent/deerflow-local-code/codeL/apps/renderer/src/hooks/useShanhaiActions.ts)

| 任务 | 内容 |
|---|---|
| P2-1 | `onSelectSession`（L517-556）：删除 `releaseSubscribed(api, currentSid)` 调用（L523-526）。切换只改 `activeSessionId`。 |
| P2-2 | `onCreateSession`（L501-515）：删除 `releaseSubscribed`（L510-513）。 |
| P2-3 | `onSelectSession` 增加**重新订阅**：对目标 sid 调 `ensureSubscribed(api, id)`（幂等，模块级 `SUBSCRIBED_SIDS` 去重）。 |
| P2-4 | 修改懒加载判定（L549-553）：`messagesBySession[id]` 非空也可能缺失后台完成的事件——改为调用 P3 的 catch-up 逻辑（见 P3-3），不再用「非空即跳过」。 |
| P2-5 | `deleteSessions`（L564-650）中的 `releaseSubscribed` **保留**（删除会话才退订，符合 I7）。 |
| P2-6 | 单测：切换会话不产生 `shanhai.session.unsubscribe` IPC 调用；删除会话仍产生。 |

**验收**：复现步骤 1-4 中，切回 A 后能看到已完成的回复（依赖 P3 的 catch-up；P2 单独完成时至少保证"切走期间事件持续流入 store"——因为订阅未断）。

---

### P3 · 追赶机制（catch-up）：seq 增量补齐

**包**：`@shanhai/contracts`、`@shanhai/desktop`、`@shanhai/storage`（如需）、`apps/renderer`

| 任务 | 内容 |
|---|---|
| P3-1 | **envelope 带 seq**：`IpcEventEnvelope`（contracts）新增 `seq: number` 字段；ipc-router 的 `route/forward`（L1461 附近）从事件源取 seq 填入。若内存路由拿不到 seq，则在 `appendEvent` 返回值中取（确认 `EventStore.appendEvent` 返回 seq；不返回则让它返回）。zod schema 同步更新。 |
| P3-2 | **追赶 IPC**：扩展 `shanhai.session.history.load` 参数：`{ sessionId, afterSeq?: number }`——只返回 seq > afterSeq 的事件（含 meta）。contracts schema + handler + 单测。同步更新 SPEC §13 契约表。 |
| P3-3 | **renderer catch-up**：store 新增 `lastSeqBySession: Record<SessionId, number>`，reducer 在处理 `{type:'event'}` 时按 `env.seq` 更新（乱序/重复 seq 直接忽略，保证幂等）。`onSelectSession` 时：调 `history.load({ afterSeq: lastSeqBySession[id] ?? 0 })`，把返回事件逐条 `dispatch({type:'event'})`（复用现有 `projectSessionEventToAgentEvent` 投影，[useShanhaiActions.ts L1035](file:///d:/Agent/deerflow-local-code/codeL/apps/renderer/src/hooks/useShanhaiActions.ts#L1035)）。 |
| P3-4 | **竞态处理**：catch-up 加载期间，实时事件可能先于历史到达。规则：reducer 对 seq ≤ lastSeq 的事件一律忽略（去重）；catch-up 返回的事件按 seq 升序 dispatch。无需暂停实时流。 |
| P3-5 | **运行中会话的流式衔接**：catch-up 把 streaming run 的已有 delta 补齐后，后续实时 `text.delta` 继续追加——确认 `reduceEvent` 对「中途加入的 run」能正确建 `RunRecord`（run.started 缺失时由首个带 runId 的事件兜底创建；若 reducer 不支持，补上并加单测）。 |
| P3-6 | 单测：模拟「切走 → 后台产生 N 个事件 → 切回」，断言 catch-up 后 store 与"从未切走"的 store 状态等价（消息文本、run 状态、lastSeq）。 |

**验收**：复现步骤全绿（I3 成立）；重复切进切出同一会话 10 次，消息无重复无丢失。

---

### P4 · history 单一事实源（解决 I5 上下文丢失）

**包**：`@shanhai/desktop`、`apps/renderer`

| 任务 | 内容 |
|---|---|
| P4-1 | `handleSessionSend`（ipc-router L832-933）：history 装配改为**以 EventStore 为准**——从该 session 的 `message.appended` / assistant run 完成事件重建 turns（storage 包应已有按 session 读事件的 repo，复用 `history.load` 的读取逻辑），renderer 传入的 `history` 参数降级为「EventStore 为空时的兜底」。 |
| P4-2 | 保持 `appendUserMessage` 先落库再 `orchestrator.start` 的顺序（现状 L856-869 已如此），保证 EventStore 装配时 user 消息已在。 |
| P4-3 | 单测：会话 A 第一轮后台完成 → 不触发任何 renderer 事件消费 → 直接第二轮 send，断言喂给 `orchestrator.start` 的 history 含第一轮 assistant 回复。 |
| P4-4 | renderer 的 `buildHistoryForSend` 保留但标注为兜底路径（注释说明），不删除（dev 模式仍需要）。 |

**验收**：I5 成立；现有「多轮上下文」相关测试不回归。

---

### P5 · 并行可视化与 UX

**包**：`apps/renderer`

| 任务 | 内容 |
|---|---|
| P5-1 | **per-session 运行状态**：从 `runsBySession[sid]` 派生——存在 `run.started` 且无对应终态（completed/failed/interrupted）即「运行中」。注意现有全局 `busy` 字段是单会话语义，不要复用；新增 selector `selectRunningSessionIds`。 |
| P5-2 | 侧栏会话条目加运行中徽标（动效小圆点即可，遵循现有设计体系；不引入新依赖）。 |
| P5-3 | 切到运行中会话：中栏直接显示已累积的流式内容并继续渲染（P2+P3 完成后应天然成立，此卡只做验证与视觉收尾：滚动跟随、光标不闪）。 |
| P5-4 | 「+ 新建」后旧会话继续跑：输入框草稿互不干扰（现有 `persistKey` 机制，验证即可）。 |
| P5-5 | 手动截图 3 张（侧栏多会话并行徽标 / 切回续流 / 后台完成回显）存入 `.screenshots/`，路径记入 `docs/PROGRESS.md`（SPEC §0.5 DoD 3）。 |

---

### P6 · 收尾：规格同步与回归

| 任务 | 内容 |
|---|---|
| P6-1 | 更新 SPEC §13 IPC 契约表：`history.load` 新增 `afterSeq`；envelope 新增 `seq`；subscribe/unsubscribe 语义变更说明（不再持有 pool）。 |
| P6-2 | 更新 SPEC §19 对应里程碑 checklist，并把本方案各任务卡结果记入。 |
| P6-3 | 全量 `pnpm verify`（lint + boundaries + ci:guard + typecheck + test）。 |
| P6-4 | 手动 E2E（第 6 节脚本）全过。 |

---

## 6. 最终验收脚本（手动 E2E）

| # | 场景 | 预期 |
|---|---|---|
| E1 | A 发送长回复 → 流式中切到 B → 等 A 跑完 → 切回 A | A 回复完整；若未跑完则继续实时流式 |
| E2 | A 发送 → 立刻点「+ 新建」→ 在新会话再发送 → 两个会话都在跑 | 并行不互相阻塞；侧栏两个徽标 |
| E3 | A、B、C 三会话同时发送 → 来回快速切换 10 次 | 无 `E_POOL_CAPACITY`、无 `E_POOL_LOCK_HELD`、无重复消息、无丢事件 |
| E4 | A 后台完成后，切回 A 再发第二轮 | 第二轮 LLM 上下文包含第一轮回复（观察主进程日志或回复内容相关性） |
| E5 | A 运行中删除 A | run 被 abort，无残留事件；其他会话不受影响 |
| E6 | A 流式中点「停止」 | 仅 A 的 run 中止（`run.completed status=interrupted`），其他会话不受影响 |
| E7 | 重启应用 → 打开上次运行中的会话 | 历史回放完整（已完成部分）；未完成 run 标记为 interrupted（现状语义，不在本方案扩展） |

---

## 7. 风险与回滚

| 风险 | 缓解 |
|---|---|
| P1 解耦后，订阅泄漏（renderer 永不 unsubscribe）导致 main 侧路由 callback 累积 | 订阅数上限 = 会话数，且 `session.delete` / `session.close` 会清理；ipc-router 可对 `subsBySession` 总条数加 telemetry 日志（超过 200 打 warn） |
| P3 seq 语义在事件落库与内存路由两条路径上不一致 | P3-1 要求 seq 统一取自 EventStore append 返回值；内存直发事件（如 cost.cap.exceeded）也要有 seq（落库后转发） |
| catch-up 大量事件回放导致 UI 卡顿 | 回放走现有 reducer 批处理；单次 history.load 事件数极大时按 500 条分页（P3-2 的 limit 参数） |
| 回滚 | 每个阶段独立成 PR；P1 与 P2 互为配套（必须同版本发布），P3 可单独回滚（回滚后切回会话退化为"需要再发一条消息才能看到后台结果"，即回到修复前，但不会更糟） |

---

## 8. 代码地图（速查）

| 关注点 | 位置 |
|---|---|
| 会话/Run 领域模型 | `packages/contracts/src/types/session.ts`、`run.ts` |
| run 主循环 / 订阅 / abort | `packages/kernel/src/orchestrator/orchestrator.ts` |
| pool（锁 + 容量 + 订阅 hook） | `packages/kernel/src/runtime/runtime-pool.ts` |
| IPC 路由 / send / subscribe / 事件转发 | `packages/desktop/src/ipc/ipc-router.ts` |
| 事件下沉到 webContents | `packages/desktop/src/ipc/webcontents-sink.ts` |
| renderer 全局事件入口 | `apps/renderer/src/store/use-session-store.tsx`（StoreProvider） |
| 切会话/新建/发送动作 | `apps/renderer/src/hooks/useShanhaiActions.ts` |
| 历史回放投影 | `apps/renderer/src/hooks/useShanhaiActions.ts`（`loadAndSeedSession` / `projectSessionEventToAgentEvent`） |
| 定时/后台任务触发 | `packages/kernel/src/task/task-queue.ts`（`triggerNow`） |

---

## 9. 执行顺序摘要

```
P0（锁不变量）→ P1（main 解耦）→ P2（renderer 不退订）
→ P3（seq 追赶，核心）→ P4（history 事实源）→ P5（UX）→ P6（规格同步 + 全量回归）
```

每完成一张任务卡：`docs/PROGRESS.md` 追加
`| <ISO8601> | <task-id> | <package> | done | <一句话结果> |`
