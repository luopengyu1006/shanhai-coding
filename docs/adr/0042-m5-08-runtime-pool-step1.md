# ADR-0042 · M5-08 多会话并行 — RuntimePool 双步策略

- **状态**：accepted
- **日期**：2026-10-11
- **关联**：[SPEC §19 M5-08](../SPEC.md) · [PROGRESS §50 §10.4 session_lock](../PROGRESS.md) · ADR-0031 · ADR-0026 · ADR-0032 · ADR-0037

## 上下文

SPEC §19 M5-08 要求「多会话并行（Runtime 进程池，上限可配）+ 会话切换保持各自流式状态」。验收要点：

- 4 个会话并行运行，各自流式输出互不干扰
- 总内存 < 2 GB（性能，属第二阶段）

现状：

- `bootstrapRuntime()` 是单实例入口（kernel `runtime/bootstrap-runtime.ts`）。该实例的 `orchestrator` / `costCap` / `vectorBackend` / SQLite handle 是 1 份；多 session 通过 `Orchestrator.subscribe(sessionId, ...)` 已天然按 sessionId 切。
- `SessionLockRepository` 已实装（v1.47），多进程写 SQLite 的会话级互斥已就绪。
- `IpcRouter` 已按 `sessionId` 路由、并实现 §13.3 背压分批；事件转 webContents.send 已经显式带 `sessionId`（`packages/desktop/src/ipc/ipc-router.ts`）。
- `desktop/src/main/main.ts` 第 130 行注释「`utilityProcess` 模式在 M5-05 切；先复用同进程 quick start」——即进程池是这条注释要落地。
- `App` 模型侧已支持 `activeSessionId` 切换；subscribe 路径未按 sessionId 分组。

约束：

- 本仓库尚未安装 electron 到 `dependencies`（`packages/desktop/package.json` 注释明确），`startDesktop` 仅在 Electron 二进制下被加载。
- 性能验收（2 GB < 4 进程）依赖真实 ONNX + Electron + utilityProcess，机器环境不满足。
- §0.1 硬规则 9：未做的不写死进 SPEC。
- §3.2 分层：`@shanhai/kernel` 不依赖 `@shanhai/desktop`/electron；进程池机制应放 kernel（runtime 是 headless），desktop 仅做 Electron 进程生命周期 + 进程池调度。

## 决策

**M5-08 分两步走，先做 Step 1（不依赖 Electron，可在当前环境通过 `pnpm verify` 验收），Step 2 留 Phase 4 / v1.49+。**

### Step 1（本次落地）

1. 新增 `packages/kernel/src/runtime/runtime-pool.ts`：
   - `RuntimePool` 抽象类，含 `acquire(sessionId)` / `release(sessionId)` / `subscribe(sessionId, fn)` / `shutdown()`。
   - 默认实现 `SingleInstancePool`：单实例复用 `RuntimeHandle`，所有 session 共享 SQLite / Orchestrator；通过 `attachSession/detachSession` 申请 / 释放 `session_lock` + 心跳。
   - `attachSession` 行为：调用 `sessionLockRepo.acquire(sessionId, process.pid)`；成功 → 返回 holder；失败 → 抛 `RuntimePoolLockHeldError`（让上层决定策略 / 排队）。
   - `detachSession` 行为：调用 `sessionLockRepo.release(sessionId, process.pid)` + 清掉该 session 的心跳定时器。
   - 心跳：每个 attach 上的 session 一个独立 `setInterval(HEARTBEAT_MS)`；到点调 `sessionLockRepo.heartbeat(sessionId, process.pid)`，失败则清掉并把 sessionId 推进 `orphans` Set（pool 状态可见）。
   - 进程内 `Orchestrator` 本就是按 `sessionId` 切 handlers，无需 per-session 实例。
2. `bootstrapRuntime` 扩 `RuntimeBootstrapOptions.poolMax?: number`；返回 `RuntimeHandle.pool` 字段，并扩 `attachSession/detachSession`：
   - 在 `shutdown()` 内先调 `pool.shutdown()`、清干净所有 session，再走原路径。
3. `desktop/src/main/main.ts`：
   - 删注释「`utilityProcess` 模式在 M5-05 切」（错卡号）。改为「RuntimePool.acquire(...) per session（§19 M5-08 Step 1）」。
   - `startDesktop` 在 IPC `shanhai.session.create` / `shanhai.session.open` 等入口处调 `await pool.acquire(sessionId)`；`window.on('closed')` / `window-all-closed` 触发 `pool.shutdown()` 兜底。
4. `ipc-router.ts`：
   - 增加 `shanhai.session.subscribe` / `shanhai.session.unsubscribe` 两条 channel。
   - 改 `RouterSink.send` 的 envelope：每条事件带 `sessionId`（已有）；renderer 端按 subscribe 时锁定的 sessionId 过滤。
   - `handle(channel, envelope)` 路由分发：send / interrupt / open → 走 `pool.acquire(sessionId)` 取 handle，调 `orchestrator.start(...)`。
5. `contracts/types/ipc.ts`：扩 `IpcChannel` 包含 `shanhai.session.subscribe` / `shanhai.session.unsubscribe` / `shanhai.pool.status`；定义对应 params/result envelope。
6. `preload-api.ts`：保留 `subscribe<TPayload>(handler)` 旧签名（兼容），新增 `subscribeSession(sessionId, handler)` 按 sessionId 过滤。
7. `renderer/src/main.tsx`：
   - `AppProps` 增 `messagesBySession: Record<sid, Message[]>`（向后兼容：若未给则用单数组 `messages`）。
   - `App.messages` 由 `messagesBySession[activeSessionId] ?? []` 取；切换 session 不重新订阅、不重新挂载消息流。
   - 保持纯展示：状态仍由 caller 注入（store）。

### Step 2（v1.49+，不在本次范围）

1. `MultiInstancePool`：fork / utilityProcess fork N 个真子 runtime，每个子进程单独 SQLite + Embedding + Orchestrator；上限 = `opts.poolMax`；满时排队。
2. 调度策略：LRU 回收空闲 runtime；新 session attach 走 pick-one / spawn-one。
3. `shanhai daemon` 与 desktop 各自持有 pool 抽象，互不耦合。
4. 性能验收（4 进程 < 2 GB）：依赖真 ONNX 嵌入 / Electron utilityProcess；在 v1.49+ 的真机环境跑基准。

## 影响

### 升级

- `RuntimeHandle` 加 3 个新字段：`pool: RuntimePool`、`attachSession` / `detachSession`。
- `IpcChannel` 多了 3 个 channel；`IPC_WHITELIST` 自动同步。
- `PreloadBridge` 多了 `subscribeSession`。

### 不破坏

- `bootstrapRuntime` 的可选参 `poolMax` 缺省 `1`，行为与 v1.47+ 一致。
- `IpcRouter` 在没有 `shanhai.session.subscribe` 调用时退化为原有 `route(...)` 行为。
- Renderer 旧 `messages: Message[]` 形状依然有效（未传 `messagesBySession` 时回退）。
- `cli/program.ts` 路径不变（CLI 一个 session 用 pool 直接 acquire / release）。
- `daemon.ts` 路径不变（M5-12）。

### 测试

新增：

- `runtime-pool.test.ts`：单实例池 attach / detach / heartbeat / 并行 attach 4 个 session、互不影响、detach 释放锁。
- `ipc-router-multi-session.test.ts`：多 session 各自 text.delta / budget.update 经 router 落 sink 时按 sessionId 分组，互不串。
- `preload-api-subscribe.test.ts`：`subscribeSession` 按 sessionId 过滤。
- `renderer-app-multi-session.test.tsx`：`App` 在两个 session 同时有 streaming message 时，切到另一个 session 再切回，可见 messages 列表按 activeSessionId 正确切片。

### SPEC / PROGRESS

- SPEC §19 M5-08 行勾选；§ 19 M5 验收清单 #3「4 会话并行不串流」勾选（Step 1 已闭）；#3 性能部分加注「Step 2 待 v1.49+」。
- PROGRESS 新增 `§52 M5-08 Step 1`；不存在与 v1.43 / v1.45 / v1.47 的「未做」列表相冲突。

## 不实施（硬规则 9）

- 不实现真 utilityProcess 进程池（Step 2 范围）。
- 不实现 `[perf]` 4 进程 < 2 GB（真机环境未就绪）。
- 不动 `cli/program.ts` 的 orchestrator.subscribe 路径（CLI 单 session 路径已经能用 pool.acquire）。
- 不重写 `Orchestrator.subscribe`（in-memory `handlers` 已天然按 sessionId 切）。
