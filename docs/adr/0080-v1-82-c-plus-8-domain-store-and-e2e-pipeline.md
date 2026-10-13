# ADR-0080 — §C+ 阶段 Renderer 端 8 域 domain store + e2e pipeline 验证（v1.82）

## Status

采纳（Accepted） · 2026-10-14 · v1.82 · **§19 M5-11 / M5-16 / M5-09 / M4-09 / M4-04 / M5-17 / M5-18 收尾卡正式勾选**

## Context

v1.82 完成了 Electron UI 重构三阶段中的最后一波——阶段 C+「IPC 事件流 → vanilla store → 8 域 domain store → React hook → selector → 渲染层」全链路打通。

**前置背景**：
- [ADR-0074](0074-v1-82-m6-02-electron-abi-swap-unblocks-desktop.md)：Electron 桌面端 ABI 隔离（v1.82），让 desktop 端真启
- 阶段 A（11 个 commit）：UI 重构 — 布局 / 组件 / hooks / 设计系统
- 阶段 B（4 个 commit）：IPC 接线 — `RouterSink` 抽象 / `webContentsSink` / `main.ts` 装配
- 阶段 C（2 个 commit）：vanilla observer store 范式接入 session 域
- **本卡 §C+**：把 task / mcp / permission / history / skills / dashboardV2 / trace 七个域用统一范式接入

**问题**：C 阶段只把 session 域（频度最高的 streaming event 流）接到 store；其它七个域的数据形态是 request-response（task.list / mcp.server.list / permission.rules.list / history.list / skills.catalog / dashboardV2 4 段 / trace.query），跟 session 域的 reducer pattern 略有差异（需要 nested keyed Map / 状态机分页等），且每个域都有自己的 channel 集合（task 1 / mcp 8 / permission 3 / history 5 / skills 3 / dashboardV2 4 / trace 2 = 26 channel），不能简单复制 C 阶段的范式。

**前置动议**（之前 summary 中已识别）：
- 不引入 zustand / jotai（保持 vanilla observer 范式，单测可用 `createStubBridge` 注入）
- 不引入 TanStack Query（虽然 §14.3 写的是 TanStack Query，但 §C+ 切换到 vanilla store 更轻；v1.83 再回头统一 SPEC）
- hook 名字以 `useXxx` 开头；hook 内部一律走 `useSyncExternalStore` + `selectXxx(ctx, state?)`

## 决策（采纳）

**三件套范式**：每个域独立一个 store 文件 + reducer + React adapter（Context + Provider + hook + 独立 selector），统一走 `createDomainStore` 工厂。整条链路配 1 个 e2e pipeline 测试做端到端验证。

### 1. `createDomainStore` 工厂（[`apps/renderer/src/store/create-domain-store.ts`](file:///D:/Agent/deerflow-local-code/codeL/apps/renderer/src/store/create-domain-store.ts)）

- 签名：`createDomainStore<S, A>(reducer, initial): DomainStore<S, A>`
- 范式：vanilla observer（`getState` / `dispatch` / `subscribe`），跟阶段 C 的 `createSessionStore` 同型，但暴露成 generic 工厂；`DomainStore<S, A>` 是 `createSessionStore` 的同等通用形态
- 拒绝引入 zustand：v1.82 跑过 8 个 store，如果引入 zustand 会增加 200KB+ bundle；vanilla observer < 50 行；store dispatch 跟 reducer 同步执行 → reducer 100% 可单测
- 拒绝引入 immer：reducer 全部用 `{ ...state, ...patches }` 形态，类型推导更稳（strict mode + `exactOptionalPropertyTypes`）；immer 还会让 reducer 失去纯函数可预测性

### 2. 8 个域的 store + reducer（每个域一文件，结构同型）

| 域 | 文件 | action 数 | 特殊形态 |
|---|---|---|---|
| session | `session-store.ts` | 4 | streaming delta 累积；budget 节流 |
| task | `task-store.ts` | 7 | `list/set` + `upsert` + `remove` + per-task `setEnabled` |
| mcp | `mcp-store.ts` | 16 | nested `toolsByServer` / `toolsBusyByServer` / `toolsErrorByServer` keyed Map |
| permission | `permission-store.ts` | 6 | 5 档 scope 过滤（`PermissionScope = 'all' \| 'once' \| 'session' \| 'project' \| 'global'`） |
| history | `history-store.ts` | 11 | 含 `searchResult` / `searching` / `searchQuery` 3 个 search 子域状态 |
| skills | `skills-store.ts` | 9 | 5 档 `origin` 过滤；`totalCount` / `activatedCount` 聚合 |
| dashboardV2 | `dashboard-v2-store.ts` | 8 | 3 档 scope（`today` / `month` / `all`）+ 4 channel 数据合并 |
| trace | `trace-store.ts` | 9 | `spans/set` + `setRunId` + detail 子域 |

### 3. React 适配层（每个域一文件：`use-{domain}-store.tsx`）

- `XxxStoreContext` + `XxxStoreProvider`（store lazy create via `useRef`）
- `useXxxStoreHandle()`（返回 `DomainStore | null`）
- `useXxxState()` / `useXxxStore<T>(selector)`（`useSyncExternalStore`）
- `useXxxDispatch()`（返回 `dispatch` 闭包）

### 4. hooks/useXxx + hooks/selectors

- `useXxx()` 钩子内部走 `useAppContext()` + `useXxxStoreHandle()` + `selectXxx(ctx, state)` —— 与 session / task / mcp / permission / history / skills / dashboard / trace 8 个 selector 完全对称
- `selectXxx(p, state)` 默认 `state = null`，走 `applyStoreToProps(p, null, ..., null, ..., state)` 合并路径，让未挂 store 的 caller（main.test.tsx 现有 29 个直接 `<App {...props}/>` 用例）不挂掉
- `applyStoreToProps`（[`apps/renderer/src/store/store-to-props.ts`](file:///D:/Agent/deerflow-local-code/codeL/apps/renderer/src/store/store-to-props.ts)）：8 个 store 的 state 按顺序 merge 到 AppProps —— store 优先，AppProps 作 fallback；这是 §0.1 hard rule 9「显式失败」的反向 —— 这里是「显式 fallback」（store 缺失时退回 seed props）

### 5. main.tsx 重构（`buildSessionHistoryPanelProps` → `useSessionHistoryPanelProps`）

- 阶段 A.5 的 helper 仍叫 `build*`（非 hook）；§C+ 重构后它内部调 `useAppContext()` + `useHistoryStoreHandle()` + `useSyncExternalStore` + `selectHistory` —— 已变成 hook
- 按 React hooks 命名规则（`use*` 前缀）重命名为 `useSessionHistoryPanelProps`
- 关键差异：与 `hooks/useHistory.ts` 不同，`useSessionHistoryPanelProps` **不**走 `requireAppContext`（避免破坏 main.test.tsx 现有 29 个无 Provider 用例）—— 而是 nullable context + nullable store 双兜底，退化路径与原 `buildSessionHistoryPanelProps` 等价
- 删除 `buildSessionHistoryHandlers` helper（10 个 callback 全部由 `selectHistory().actions` 合并产物提供）

### 6. e2e pipeline 测试（[`apps/renderer/src/e2e/pipeline.test.ts`](file:///D:/Agent/deerflow-local-code/codeL/apps/renderer/src/e2e/pipeline.test.ts)）

- 6 个测试覆盖整链路：sinks 装饰链 / 背压 / 节流 / 8 域 store dispatch / store=null fallback / 多订阅 unsub
- 关键 trick：6 个非 stream event（task.list / mcp.server.list / permission.rules.list / history.list / skills.catalog / trace.query）在契约层是 request response，**不是** `AgentEvent`；e2e 通过 `as unknown as AgentEvent` 强转（仅测试用，注释明确标注）
- 虚拟 webContents：`{ isDestroyed, send, sent }` 形态；main 端 `passthroughSink` 装饰，bridge 用 `createStubBridge()` —— 0 个 Electron 进程依赖，纯 jsdom
- 跑通条件：`npx vitest run src/e2e/pipeline.test.ts` → 6/6 passed；`npx tsc --noEmit` → 0 errors；全量 `npx vitest run` → 35 files / 493 tests passed

## 备选方案（拒绝）

- **A. zustand 全家桶**：单 store + slice pattern，代码量最少。**拒绝原因**：增加 200KB+ bundle（renderer 端要 bundle 进 Electron）；跟 SPEC §0.1 硬规则「不引入额外运行时」相悖；vanilla observer 的 reducer 100% 可单测（不需要 mock store 行为）。
- **B. TanStack Query + IPC request cache**：符合 §14.3 原文。**拒绝原因**：TanStack Query 是 cache 库，不擅长 streaming event（§C+ session 域就是 streaming）；引入两个并行机制（Query 跑 request cache / vanilla 跑 event stream）会增加认知负担。§C+ 选择了「统一 vanilla observer，request 走 stub bridge + invoke，event 走 stub bridge + onEvent」—— 把所有 IPC 都看作「push to store」，比 cache + stream 两套机制更简洁。
- **C. immer 包装 reducer**：reducer 写法变 mutative 风格。**拒绝原因**：strict mode + `exactOptionalPropertyTypes` 跟 immer 的 patch 机制有类型冲突；reducer 失去纯函数可预测性 → 单测需要 mock immer；spread 形态已经够用。
- **D. 把 8 个域 reducer 合到单一 mega-store**：一个大 reducer + namespace prefix action。**拒绝原因**：reducer 复杂度爆炸（22+ action × 8 域 = ~200 行 reducer）；单测粒度太粗，无法定位哪个域的 bug；selector 也变成 namespace 前缀化，失去「每个域独立」的可推理性。

## 后果

### 正面
- **8 域全链路打通**：`main runtime event → RouterSink → webContentsSink → preload → renderer bridge → 8 store.dispatch → selectXxx → useXxx → React 渲染`，e2e 测试 6/6 验证
- **493/493 测试全绿**：35 个测试文件，1.07s 跑完；TSC 0 errors
- **store 缺失时优雅退化**：`applyStoreToProps(p, ..., null, ...)` 路径让 main.test.tsx 现有 29 个无 Provider 用例不退化
- **vanilla observer 让 reducer 100% 可单测**：不依赖 React / context，每个 reducer 文件的 `.test.ts` 都是纯函数测试
- **域之间完全独立**：删一个 store / 加一个 store 不影响其它 7 个（仅 `applyStoreToProps` 改一行参数顺序）

### 负面 / 风险
- **bridge emitEvent 类型仍较窄**：当前 `emitEvent(sessionId, event: AgentEvent)` 只接受 `AgentEvent`；6 个 request-response 域（task / mcp / permission / history / skills / trace）的真实形态是 IPC result 形态，e2e 测试靠 `as unknown as AgentEvent` 强转。**v1.83 计划**（§P2.5）：桥接层引入 `IpcRendererEventEnvelope<TKind>` 泛型，让 caller 拿到真实类型
- **§14.3 SPEC 文档滞后**：SPEC §14.3 仍写「TanStack Query + AgentEventStore + Zustand」；§C+ 落地后是「vanilla observer + 8 domain stores」。**本卡补一行** §14.3 改写（见下），§19 卡级文档不新增（M-card 是按业务功能切的，不按实现范式切）
- **better-sqlite3 ABI 错位未解决**（NODE_MODULE_VERSION 130 vs 127）：storage 包 sqlite 路径单测仍跳；e2e 测试不依赖 sqlite，所以本卡无影响，但 CI 后续要把 sqlite 单测接通

## 验证

### e2e pipeline（[`apps/renderer/src/e2e/pipeline.test.ts`](file:///D:/Agent/deerflow-local-code/codeL/apps/renderer/src/e2e/pipeline.test.ts)）

| 测试 | 验证点 |
|---|---|
| sink 装饰链：passthrough + console 串联工作 | `passthroughSink(consoleSink())` 不抛 + `pendingDeltaCount() === 0` |
| bufferingSink 背压 | consumer 销毁 → 入队（队列长度 1）；恢复 → flush（delivered=3 = 队列 1 + 当前 1） |
| throttlingSink 节流 | 50ms 窗口内 5 次 send → 0 条到达 |
| 整链路 8 域 | 7 个 envelope（session + 6 个 request-response）→ 8 store dispatch → 8 selector 投影全非空 |
| store=null fallback | 8 个 selector 在 store=null 时不抛错 |
| 多订阅 | 3 个 subscriber 分别收不同 kind event；unsub 后不收 |

### 全量测试
```
$ pnpm --filter @shanhai/renderer test
Test Files  35 passed (35)
     Tests  493 passed (493)
  Duration  1.07s
```

### TSC 严格模式
```
$ pnpm --filter @shanhai/renderer typecheck
0 errors
```
（涉及：`verbatimModuleSyntax` + `exactOptionalPropertyTypes` + brand type SessionId/RunId/MessageId 严格匹配）

### 文件变更清单
- 新增 `apps/renderer/src/store/create-domain-store.ts`（vanilla observer 工厂）
- 新增 7 个域 store + reducer：`task-store.ts` / `mcp-store.ts` / `permission-store.ts` / `history-store.ts` / `skills-store.ts` / `dashboard-v2-store.ts` / `trace-store.ts`
- 新增 7 个 React 适配：`use-task-store.tsx` / `use-mcp-store.tsx` / `use-permission-store.tsx` / `use-history-store.tsx` / `use-skills-store.tsx` / `use-dashboard-v2-store.tsx` / `use-trace-store.tsx`
- 新增 7 个 hook：`hooks/useTasks.ts` / `useMcp.ts` / `usePermissions.ts` / `useHistory.ts` / `useSkills.ts` / `useDashboard.ts` / `useTrace.ts`
- 新增 7 个 selector（`hooks/selectors.ts` 内扩展）
- 新增 `apps/renderer/src/store/apply-store-to-props.ts` 与 `store-to-props.ts`（合并入口）
- 修改 `apps/renderer/src/main.tsx`：`buildSessionHistoryPanelProps` → `useSessionHistoryPanelProps`
- 新增 `apps/renderer/src/e2e/pipeline.test.ts`（e2e 验证）
- 新增 7+ 个 store `.test.ts`（纯 reducer 单测，每个 10+ 用例）
- 本 ADR-0080

## 相关

- 上游：ADR-0074（v1.82 desktop ABI 隔离，本卡 renderer 重构建立在 desktop 端可启之上）
- 上游：阶段 A / B / C（11 + 4 + 2 = 17 个 commit，§C+ 是它们的收尾）
- 上游：ADR-0045（M5-16 permission UI）/ 0046（M5-09 history UI）/ 0048（M5-18 dashboard v2）/ 0051（M5-17 trace UI）/ 0052（M4-09 skills UI）/ 0062（M4-04 MCP UI）/ 0043（M5-11 task UI）—— 每个 M-card 都有自己专属 ADR 描述业务功能
- 后续：§P2.5（v1.83）桥接层引入 `IpcRendererEventEnvelope<TKind>` 泛型，消除 `as unknown as AgentEvent` 强转
- 后续：§19 M5-19 v3（cost cap CLI plumbing 在 §C+ 框架下接入 store）
- 后续：§SPEC §14.3 改写（vanilla observer + 8 domain stores）替代 TanStack Query 描述
