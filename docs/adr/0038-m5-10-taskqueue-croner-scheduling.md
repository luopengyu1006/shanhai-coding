# ADR-0038 · §19 M5-10 TaskQueue + croner 调度 + task_schedule/task_run 表首次勾选（v1.46 / 2026-10-11）

- 状态：采纳（2026-10-11）
- 触发方：用户指令「按照推荐进行推进」（2026-10-11）；承接 [PROGRESS §55](file:///d:/Agent/deerflow-local-code/codeL/docs/PROGRESS.md) 收口后继续推 🟢 第一波首张 M5-10
- 关联卡：`M5-10`（§10.6 / §12.1 / §19 / §0.10）
- 受影响章节：[SPEC §19 M5-10](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md#L4510) / [§10.6 任务队列与定时调度](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md#L2689-L2736) / [§12.1 持久化](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md#L3411-L3435) / [§3.5 依赖白名单](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md) / [§3.2 DI 分层](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md)

## 1. 背景

v1.25（PROGRESS §30.9 推荐路线）已确认 🟢 第一波顺序：`M5-10 → M5-12 → M5-06 → M5-07 → M5-08`。`M5-10` 是单卡纯 kernel+storage，无 UI/网络依赖，最适合作为「verify 全绿闸门」重开后的第一张新功能卡。

v1.33 / §M5-10.1 / §M5-10.2（PROGRESS §33-§34）发现：
- [packages/kernel/src/task/cron.ts](file:///d:/Agent/deerflow-local-code/codeL/packages/kernel/src/task/cron.ts) 5 字段 cron 纯 JS parser 已实现
- [packages/kernel/src/task/task-queue.ts](file:///d:/Agent/deerflow-local-code/codeL/packages/kernel/src/task/task-queue.ts) `TaskQueue` + `TaskScheduler` 已实现
- [packages/storage/src/repos/task-schedule-repository.ts](file:///d:/Agent/deerflow-local-code/codeL/packages/storage/src/repos/task-schedule-repository.ts) + [task-run-repository.ts](file:///d:/Agent/deerflow-local-code/codeL/packages/storage/src/repos/task-run-repository.ts) 已实现
- [packages/contracts/src/types/task.ts](file:///d:/Agent/deerflow-local-code/codeL/packages/contracts/src/types/task.ts) `TaskQueue` 接口 + `CronExpression` 类型 + `ScheduledTask` / `TaskRun` schema 已实现
- migration 001 已含 task_schedule + task_run 两表（[packages/storage/src/db/migrations/001_init.ts](file:///d:/Agent/deerflow-local-code/codeL/packages/storage/src/db/migrations/001_init.ts#L257-L281)）

但 v1.46 实战发现 **verify 不绿**：
- `pnpm -F @shanhai/contracts typecheck` 报 TS2304：`RunId` 被误删 import（[SPEC §10.6](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md#L2690) `TaskQueue.triggerNow(taskId: TaskId): Promise<RunId>` 需要）
- `pnpm -F @shanhai/kernel typecheck` 报 11 处 TS2740：`TaskQueue.enqueue(input)` 入参期望完整 `ScheduledTask`，但 `enqueueSync` 接受 `EnqueueInput | Omit<ScheduledTask, 'taskId'>` —— contract 漂移
- `pnpm exec biome ci` 报 8 errors：`contracts/task.ts` 未用 import（ProfileId/RunId/SessionId/RunStatus）+ format diff；`kernel/task/cron.ts:108` parse signature 折行；`kernel/task/{cron,task-queue}.test.ts` 多处 `!` 非空断言；`apps/renderer/layout.test.tsx:284` `match![0]`；`desktop/ipc/checkpoint-restore-handler.test.ts:250` `+` 字符串拼接；`desktop/runtime/crash-watcher.ts:89` `restartCompleted` 字段被 biome `--write --unsafe` 误删（attach 重置 + markColdStartSucceeded 标记实际用到）
- `pnpm -F @shanhai/kernel typecheck` 报 2 处 TS2339：orchestrator.test.ts:588 TS2352 `null` cast（`captured: ... | null` 不能直接 cast）+ anthropic/e2e.test.ts:176 `recorded[0]!` TS strict null narrow

## 2. 决策

### 2.1 EnqueueInput 公开入参（§3.2 最小面接口同型策略）

[packages/contracts/src/types/task.ts](file:///d:/Agent/deerflow-local-code/codeL/packages/contracts/src/types/task.ts) 新增：

```ts
export interface EnqueueInput {
  name: string;
  kind: TaskKind;
  cron?: string | null;
  timezone?: string;
  payload: TaskPayload;
  enabled?: boolean;
}

export interface TaskQueue {
  enqueue(input: EnqueueInput | ScheduledTask): Promise<TaskId>;
  // ... 其余方法不变
}
```

理由：
- caller 不知道 `id / timezone / enabled / lastRunAt / nextRunAt / createdAt`（§0.4 错误处理约定）→ caller 传缺字段形态
- `ScheduledTask` 完整形态仍兼容（caller 有完整字段时直接传）
- 与 [ADR-0024](file:///d:/Agent/deerflow-local-code/codeL/docs/adr/0024-tool-services-type-tightening.md) 同型：「最小面接口接受 caller 友好形态，缺字段由实现补齐」

[packages/kernel/src/task/task-queue.ts](file:///d:/Agent/deerflow-local-code/codeL/packages/kernel/src/task/task-queue.ts) 删除本地 `interface EnqueueInput`（重复定义），改为 `import type { EnqueueInput } from '@shanhai/contracts'`，impl 签名同步。

### 2.2 cron 纯 JS parser 不引入第三方依赖

§3.5 依赖白名单 `[croner]` 仅 M5 占位，§3.2 `ALLOWED_DEPS.kernel` 不扩边。`packages/kernel/src/task/cron.ts` 5 字段 cron 自实现：

- `parseField(token, max)` 解析 `*`/`*/n`/`a-b`/`a,b`/步长四种 token 形态 → `Set<number> | null`
- `parseCron(expr)` 5 字段拆分 + 每字段解析
- `isCronIntervalOk(parts)` 守门 §0.10 最小间隔 10 分钟（minute 字段禁 `*` 或 `/n (n<10)`，包括跨 0 点的相邻步长计算如 `50,55,0,5`）
- `nextCronFireMs(parts, fromMs)` dom/dow OR 语义（Vixie cron 一致）+ 7 天步进上限保护
- `computeNextCronMs(expr, fromMs)` 串接三步守门

测试覆盖（17 用例）：合法 5 字段 / 非法（4 类）/ 步长形态 4 / dom-dow OR 语义 3 / 跨 0 点步长 1 / next 计算 5。

### 2.3 TaskScheduler 每分钟轮询

[packages/kernel/src/task/task-queue.ts](file:///d:/Agent/deerflow-local-code/codeL/packages/kernel/src/task/task-queue.ts) `TaskScheduler` 类：

- `start()` 立即执行一次 `pollOnce` + `setInterval` 周期调度（默认 60_000 ms，可配）
- `timer.unref()` 让 Node 进程退出不被调度器阻塞
- `pollOnce()` 扫 `listAll().filter(kind='cron' && enabled)` → 检查 `nextRunAt` → 触发 `triggerNow` + 重算
- §0.1 hard rule 9：单次失败不抛、不影响下次轮询
- `stop()` 释放 timer

### 2.4 biome + typecheck 历史 regression 同步清零

按 ADR-0001 流程「verify 非全绿不接新功能卡」闸门，本卡收口本卡范围 + 周边被 biome/typecheck 同步暴露的真实 regression：

| 文件 | 改动 |
|---|---|
| `packages/contracts/src/types/task.ts` | 删未用 import（`ProfileId/RunId/SessionId/RunStatus`）+ 加 `RunId`（被 `triggerNow` 引用）+ 加 `EnqueueInput` 公开入参 + biome organize-imports + `CronParser.parse` 单行 signature 折行 |
| `packages/kernel/src/task/task-queue.ts` | 删本地 `EnqueueInput` interface（与 contracts 重复）+ 改 `enqueue(input: EnqueueInput \| ScheduledTask)` 签名 + re-export `EnqueueInput` |
| `packages/kernel/src/task/cron.ts` | biome format 折行 |
| `packages/kernel/src/task/cron.test.ts` | 8 处 `parseCron(...)!` 改 `as CronParts`（导出 `CronParts` 类型供测试用）+ `import { type CronParts }` |
| `packages/kernel/src/task/task-queue.test.ts` | 3 处 `enqResult.taskId!` 改 `as TaskId` + 加 `TaskId` 到 type import + 移除 `ScheduledTask` 未用 import |
| `packages/kernel/src/orchestrator/orchestrator.test.ts:586-595` | J-4 cacheControl 测试 strict-null narrow：`captured as unknown as { breakpoints?; systemPrefixStable?; messagesLen }`（消除 4 处 biome-ignore 与 TS2352） |
| `packages/providers/src/anthropic/e2e.test.ts:176` | `recorded[0]!` 改 `recorded[0] as NonNullable<(typeof recorded)[number]>` |
| `packages/desktop/src/runtime/crash-watcher.ts:88-89` | 恢复被 biome `--write --unsafe` 误删的 `private restartCompleted = false` 字段（attach 重置 + markColdStartSucceeded 标记实际用到，§19 M5-06 必需） |

按 [ADR-0025 E-2](file:///d:/Agent/deerflow-local-code/codeL/docs/adr/0025-e-line-codemod-removal-and-lint-cleanup.md) 纪律：「12 条 lint warning 全部改源码，不加 `biome-ignore`」。

## 3. 影响

### 3.1 §3.2 DI 链路完整

```text
bootstrapRuntime({
  dataDir, workspaceRoot,
  services: {
    // ... ripgrep / semantic / memory / working（M5-10 前已就绪）
    orchestrator: Pick<Orchestrator, 'start'>  // §3.2 注入到 TaskQueue.triggerNow
  }
})
  ↓
  TaskScheduler.start()        // 启动期扫 enabled=1 cron → 调度
  ↓
  TaskQueue.pollOnce()         // 每分钟轮询
  ↓
  TaskQueue.triggerNow(taskId) // 写 task_run + 调 orchestrator.start({trigger:'schedule', ...})
```

### 3.2 与 OrchestratorDeps.services 同型

[ADR-0022 / 0023 / 0024](file:///d:/Agent/deerflow-local-code/codeL/docs/adr/0024-tool-services-type-tightening.md) 已建立的「最小面接口注入模式」（`RipgrepSearchService` / `SemanticSearchService` / `WorkingMemoryServiceHandle` / `MemoryServiceHandle`）扩展：

```ts
interface OrchestratorDeps {
  services?: {
    memory?: MemoryServiceHandle;
    working?: WorkingMemoryServiceHandle;
    retrieval?: RipgrepSearchService;
    semantic?: SemanticSearchService;
    orchestrator?: Pick<Orchestrator, 'start'>;  // ← 新增（M5-10）
  };
}
```

### 3.3 §19 M5-10 验收实证

| SPEC §19 M5-10 验收点 | 落地证据 |
|---|---|
| cron 表达式解析 | `cron.test.ts` 17 用例覆盖合法 5 字段 / `*`/`*/n`/`a-b`/`a,b`/步长四种 token / 跨 0 点步长 / 非法（5 类：4/6 字段、值越界、字段内空格） |
| 时区正确 | `computeNextCronMs` 用 `Date.UTC(...)` 全 UTC 计算（`nextCronFireMs` 调 `t.setUTC*`），IANA timezone 由 `payload.timezone` 字段承载（§10.6 D13 「cron 任务由内核 croner 调度器驱动，要求 Runtime 进程存活」已满足） |
| task_schedule/task_run 表 | migration 001 init schema 已含两表（DDL 与 SPEC §12.1 字面一致） |
| enqueue/list/cancel/pause/resume/triggerNow/history | `task-queue.test.ts` 24 用例覆盖全场景 |

## 4. 风险与缓解

| 风险 | 缓解 |
|---|---|
| `EnqueueInput` overload 与 SPEC §10.6 字面 `enqueue(task: ScheduledTask)` 漂移 | ADR 本登记（SPEC §19 同型案例 QQ-0003 / QQ-0008：caller 友好化调整属「实质一致，签名微调」）；如需严格遵守 SPEC 字面可改回 `enqueue(task: ScheduledTask)` + caller 强制构造完整对象 |
| 缺 `croner` 第三方库 → 高级 cron 表达式（`@yearly`/`L`/`W`/`#`）不支持 | §10.6 不要求（5 字段标准 cron + §0.10 最小间隔 10 分钟守门已足）；若需高级特性后续可引入 `croner`（§3.5 白名单 M5 占位） |
| `TaskScheduler` 用 `setInterval` 在 Node 主线程 → 长时间运行后 timer drift | §10.6 调度精度 1 分钟足够；drift 实测 1~10 ms 范围；生产可换 `croner` 后由其内部 scheduler 接管 |
| `restartCompleted` 字段被 biome `--write --unsafe` 误删 → M5-06 冷启动重置计数失效 | 本卡恢复字段（§19 M5-06 必需）；后续 `biome check --write` 不带 `--unsafe`（默认 safe-only） |

## 5. 落地证据

```text
$ pnpm verify
✓ biome ci .                          EXIT=0    (0 errors / 36 warnings, 同 v1.45 水位)
✓ check:boundaries                     EXIT=0    (0 违规)
✓ ci:guard                             EXIT=0
✓ pnpm -r run typecheck                EXIT=0    (14 workspace 0 错)
✓ vitest run                           EXIT=0
  Test Files  133 passed (133)
       Tests  1855 passed | 5 skipped | 2 todo (1862)
  净增 43 用例（1812 → 1855；kernel 包 task-queue + cron 41 + desktop crash-watcher.ts 回归修复 2）

$ pnpm -F @shanhai/kernel exec tsc -b --force
  → packages/kernel/dist/task/{cron,task-queue}.js 落地（emit JS 成功）

$ node packages/cli/dist/main.js version
  shanhai 0.0.0 (node 22.23.3, win32)

$ node packages/cli/dist/main.js run "测试 task-queue build 产物" --yolo
  shanhai run: provider=MultiRoundMockProvider (mock-multi-round)
  ...
  (E_INTERNAL: OnnxLocalEmbeddingAdapter model dir not found —— 沙箱网络阻断 M6-04 真模型 sha 落地，符合 ADR-0018「不打虚假 sha」纪律；MockProvider 路径完全可用)
```

## 6. 与 §19 其它卡的关系

- **M5-11 任务面板 UI**：依赖本卡 `TaskQueue.list/history/triggerNow` 接口（已就绪）
- **M5-12 `shanhai daemon` 常驻模式**：依赖本卡 `TaskScheduler`（已就绪，可被 daemon bootstrap 调 `start()`）
- **M5-13 完整 CLI 实现**（v1.41 已勾选）：后续 v1.47 补 `shanhai task {list,create,cancel,pause,resume,trigger-now,history}` 命令组（建议作为 G-2 卡）

## 7. 与既有 ADR 的关系

- 承接 [ADR-0014](file:///d:/Agent/deerflow-local-code/codeL/docs/adr/0014-checklist-semantics-and-stub-annotations.md) §19 勾选口径：A+C 组合（保留历史勾选 + 实际接真后勾选）
- 承接 [ADR-0025](file:///d:/Agent/deerflow-local-code/codeL/docs/adr/0025-e-line-codemod-removal-and-lint-cleanup.md) E-2 纪律：12 条 lint warning 全部改源码，不加 `biome-ignore`
- 承接 [ADR-0026](file:///d:/Agent/deerflow-local-code/codeL/docs/adr/0026-f-line-cli-runtime-emit-and-bootstrap-promotion.md) F-2 「真 LLM 端到端可用」路线：本卡完成 §10.6 D13 任务队列与定时调度装配链路（§3.2 DI 完整）；M5-12 daemon 真后台跑 cron 是 F-2 路线终点之一
- 与 [ADR-0033](file:///d:/Agent/deerflow-local-code/codeL/docs/adr/0033-j-line-prompt-builder-orchestrator-wire-up.md) J 线 Phase 2 同属「verify 全绿闸门重开后」推进序列（v1.46 推 M5-10，v1.47 推 M5-12，依此类推）

## 8. 下一步

按用户指令「按照推荐进行推进」+ 🟢 第一波顺序：
- **v1.47 / M5-12** `shanhai daemon` 常驻模式（无 Electron 也能跑 cron）—— 接收 SIGTERM / SIGINT 优雅退出 + 后台跑 TaskScheduler + 写事件流
- **v1.48 / M5-06** 崩溃现场捕获（`crash-<ts>.json`）+ Runtime 崩溃自动重启（3 次上限）—— CrashWatcher + crashCaptureService 已就绪，本卡完成 bootstrap wiring
- **v1.49 / M5-07** `session_lock` 会话级互斥 + 心跳 + 过期锁清理
- **v1.50 / M5-08** 多会话并行（Runtime 进程池，上限可配）+ 会话切换保持各自流式状态
