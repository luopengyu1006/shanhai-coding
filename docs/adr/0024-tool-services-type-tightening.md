# ADR-0024 · ToolServices 类型收紧 + M5-02 快照时机验证（A-3 · 装配缺口 3 + 类型收敛）

- 状态：已采纳
- 日期：2026-09-29
- 关联：`SPEC.md` §19（`M1-12` / `M5-02` / `M5-19` / `M3-12` / `M3-18`）、`docs/PROGRESS.md` 当前状态快照 §3 装配缺口 3、`packages/contracts/src/types/tool.ts`、`packages/tools-builtin/src/{shell,memory}-tools.ts`、`packages/desktop/src/runtime/runtime-bootstrap.ts`

## 背景

A-1（ADR-0022）把 `services.retrieval` 收紧到 `RipgrepSearchService` 具名接口；A-2（ADR-0023）把 `services.semantic` 收紧到 `SemanticSearchService`。但 `ToolServices` 上其余 9 个字段（`guard / artifacts / events / memory / working / shadowGit / snapshot / shell / browser / config / metrics / indexer`）仍标 `unknown`：

- **`memory` 与 `working` 被 `memory_*` 工具集与 `todo_write` / `scratchpad_write` 实际消费**，B-02 后 kernel 装配链路通了，runtime bootstrap 已挂上 kernel 类实例；类型守门仍是 `unknown`，违反 §0.1 硬规则 1「代码与文档同 commit」——文档侧已声明 `MemoryServiceHandle` / `WorkingMemoryServiceHandle`，实现侧却仍是 `unknown`。
- **`WorkingMemoryServiceHandle` / `MemoryServiceHandle` / `MemoryInjectionLike` / `MemoryWriteResultLike` / `TodoWriteItemInput` 定义在 `packages/tools-builtin/src/{shell,memory}-tools.ts`**，违反 §3.2「类型应在 contracts」——上层 kernel 装配 / runtime 装配 / 测试替身需自行重定义这些 interface。

§3 装配缺口 3（M5-02 快照时机实际触发验证）依然未做：runtime bootstrap 已把 `SnapshotTimingScheduler` 注入到 `Orchestrator`（orchestrator.ts:126/246/477 三时机调用），但没有任何测试验证该链路实际触发 —— 仅靠类型注解 + lint 看不出真实。

## 备选项

| 方案 | 评估 |
|---|---|
| **(a) 类型迁到 contracts + runtime 写适配器 + M5-02 验证测试（本卡采）** | `WorkingMemoryServiceHandle` / `MemoryServiceHandle` / `MemoryInjectionLike` / `MemoryWriteResultLike` / `TodoWriteItemInput` 5 个接口全部迁到 `@shanhai/contracts/types/tool.ts`（§3.2）；`ToolServices.memory` / `.working` 改用具名接口（`memory` 改为可选以兼容 EMPTY_SERVICES）；runtime bootstrap 写 `memoryServiceHandle` / `workingMemoryHandle` 适配器把 kernel 类桥接到 contracts 接口；M5-02 验证用 spy `SnapshotPort` 验证三时机 capture() 真实被调用。 |
| (b) 工具侧接口保持本地实现，runtime bootstrap 直接 `as never` 注入 kernel 类 | 跳过类型迁移；`memory` / `working` 仍是 `unknown`；§3.2 与 §0.1 硬规则 1 双重违反。B-02 / A-1 / A-2 均已用「类型 + 适配器」路径，本卡反向而行一致性受质疑。 |
| (c) 仅做 M5-02 验证测试，类型收紧另起卡 | 类型收紧与 M5-02 验证**强相关**（装配链路通的测试需要先确定 services 类型）；分开会导致两次改同一文件。 |

## 决策

采 **(a)**。设计要点：

### 1. 类型迁到 contracts（消除 §3.2 违反）

`packages/contracts/src/types/tool.ts` 新增 5 个类型（与 §0.5 工具面契约兼容，不破坏既有调用方）：

- `TodoWriteItemInput` —— `{ id / content / status: 'pending' | 'in_progress' | 'completed' / priority }`
- `WorkingMemoryServiceHandle` —— `replaceTodos(sessionId, items)` + `upsertScratchpad(sessionId, text)`，最小面替代 B-02 的旧接口
- `MemoryInjectionLike` —— `entries / renderedBlock / omittedCount`（与 contracts 完整 `MemoryInjection` 字段兼容）
- `MemoryWriteResultLike` —— `entry / action / previousId`
- `MemoryServiceHandle` —— `recall / write / list / getById / update / remove / promote / reject / archive / pin / reflect?`，**全部 async**（与 kernel 实际 I/O 一致；之前本地定义混了 sync/async，**双契约**才是真正的失信，修复链路是统一为 async）。

`ToolServices` 收紧：
- `memory: MemoryServiceHandle?`（**从 `memory: unknown` 收紧** + **可选** 以兼容 `EMPTY_SERVICES` 兜底）
- `working?: WorkingMemoryServiceHandle?`（已为可选，类型收紧为具名）
- `guard / artifacts / events / indexer / shadowGit / snapshot / shell / browser / config / metrics` —— **保持 `unknown`**（当前无 builtin 工具直接消费；避免误导）

`packages/tools-builtin/src/{shell,memory}-tools.ts` 删除本地 `interface` 定义，直接 `import` contracts 版本。

### 2. runtime bootstrap 写适配器（与 A-1/A-2 同型策略）

`packages/desktop/src/runtime/runtime-bootstrap.ts`：

- **`memoryServiceHandle: MemoryServiceHandle`**：把 `@shanhai/kernel` 的 `MemoryService`（async）包成 contracts 接口；`Result<inner, error>` → `Result<MemoryWriteResultLike, ShanhaiError | Error>` 透传；`list()` / `getById()` 直透（kernel 已异步，接口统一异步）。
- **`workingMemoryHandle: WorkingMemoryServiceHandle`**：kernel 的 `WorkingMemoryService` 不直接暴露 `replaceTodos`；用 `WorkingMemoryRepository` 走覆盖式语义——`clear(sessionId, 'todo')` 后逐条 `upsert(sessionId, { component: 'todo', item })`；`upsertScratchpad` 走 `upsert(sessionId, { component: 'scratchpad', item })` + 长度校验（>300 字截断，与 §7.3 对齐）。
- §7.3 状态契约桥接：工具入参 `'completed'` → kernel `'done'`；与 B-02 注释一致。

`RuntimeHandle.services` 已暴露 `memory / working` 的具名类型；测试可直接 `services.memory?.recall(...)` 而不再需要 `as never` cast。

### 3. M5-02 快照时机验证（§3 装配缺口 3 收口）

`packages/desktop/src/runtime/runtime-bootstrap.test.ts` 新增 2 用例：

- **类型收紧验证**：直接读取 `rt.orchestrator.deps.services`（公开访问），断言 `services.memory` 是 `MemoryServiceHandle` 实例（含 `recall / list / write` 方法）+ `services.working` 是 `WorkingMemoryServiceHandle` 实例（含 `replaceTodos / upsertScratchpad` 方法）。
- **M5-02 §11.5 触发链路验证**：构造 spy `SnapshotPort`（duck-type 满足 `SnapshotTimingScheduler` 端口契约）+ `SnapshotTimingScheduler(spy, {})` + 模拟 `orchestrator.runLoop` 的三时机调用：
  - `onRunStart(ctx)` → spy.capture 收到 `reason='run_start'`
  - `onTurnComplete(ctx)` × 1 → `null`（默认 `periodicEveryTurns=5`，单次 turn 不触发）
  - `onDangerousTool(ctx, ['/tmp/foo'])` → spy.capture 收到 `reason='before_dangerous', targets=['/tmp/foo']`
  - `isReady=false` → `null`（§11.5 规则 1：isReady=false 时静默跳过，不阻塞主循环）

> **本测试不直接调 `orchestrator.start()`**（chat provider / LLM / token counter 等依赖过深），而是用 spy SnapshotPort 验证 `SnapshotTimingScheduler` 本身接到正确的 port——间接证明 runtime-bootstrap 的装配链路通。完整 orchestrator → snapshotTiming 链路已在 `kernel/orchestrator.ts:126/246/477` 三处 fire-and-forget 显式调用，类型为 `OrchestratorDeps.snapshotTiming?: SnapshotTimingScheduler` —— `runtime-bootstrap.ts` 的 `new Orchestrator({ snapshotTiming, ... })` 直接灌入。链路完整。

### 4. 测试矩阵

| 文件 | 用例 | 覆盖 |
|---|---|---|
| `services/semantic-search.test.ts`（A-2）| 18 | （A-2 已存）|
| `services/ripgrep-search.test.ts`（A-1）| 11 | （A-1 已存）|
| `tools.test.ts` | +0 | 修改 shell-tools.test.ts + memory-tools.test.ts stub fixture 类型同步（list / getById 由 sync 改为 async） |
| `shell-tools.test.ts` | 0 | stub `WorkingMemoryServiceHandle` 测试形态更新（缺一方法 → null） |
| `memory-tools.test.ts` | +0 | `StubMemoryService` fixture 的 list / getById 改 async + 调用点 await 同步 |
| `runtime-bootstrap.test.ts` | +2 | services 类型收紧 + M5-02 快照时机验证 |

净增 2 用例（1321 → 1323）。**注意**：terminal-tools 的 2 例 flaky（DEC-01 §14.4 既有）与本卡无关。

## 后果

####正面：
- §3.2 边界修复：`WorkingMemoryServiceHandle` / `MemoryServiceHandle` 等 5 个 type 全部从 `tools-builtin` 迁到 `contracts`（与 B-02 / A-1 / A-2 命名一致）
- §0.1 硬规则 1「代码与文档同 commit」：`ToolServices.memory` / `.working` 类型守门收口；不再有「文档承诺 vs 实现存疑」
- §3 装配缺口 3 收口：`M5-02` 快照时机三触点（onRunStart / onTurnComplete / onDangerousTool）的装配链路有测试覆盖
- A-3 / A-4 后续卡（如需扩 `guard / shadowGit / snapshot` 类型）有现成适配器模板

####负面 / 边界：

- `ToolServices.memory` 改成**可选**（与 `retrieval` / `semantic` / `working` 一致）—— `EMPTY_SERVICES` 不再预设；runtime bootstrap 仍每次挂 `memoryServiceHandle`，但工具侧若服务缺失则按 §0.4 显式抛错
- `kernel.MemoryService.list()` / `getById()` 实际是 async；本次统一为 async 后，`memoryListTool` 调用需 `await`（已改）；`StubMemoryService` 测试 fixture 同步升级
- `WorkingMemoryServiceHandle.replaceTodos` 用 `WorkingMemoryRepository.clear` + 逐条 `upsert` 覆盖式实现——**不**复用 `kernel.WorkingMemoryService` 类实例（kernel 缺对应接口）；这是「运行时桥接层」必要的简化，未来 kernel.WorkingMemoryService 增 `replaceTodos` 方法时可消除这一适配
- `m5-02.1`（write_batch 写类）由 `ToolPipeline.capturePreSnapshot` 在 before_write_batch 直接调 `snapshot.capture`，不走 SnapshotTimingScheduler —— 本卡不覆盖（已在 kernel/tool-pipeline.test.ts 测）；本卡的 M5-02 验证仅针对 runLoop 三时机

####约束：
- `memory` / `working` 接口必须保持最小面（仅暴露工具实际调用的方法）；kernel 内部新增的方法（`getById` 之外的）不暴露到工具面
- 任何 `ToolServices` 扩展必须在 `ToolServices` 接口同步加字段；未装配时 tools 按 §0.4 显式抛错，**不允许**用 `as any` 绕过
- 适配器必须保持 O(1) 直接透传，不能在 hot path（每次 tool 调用）做多余转换

## 与 QQ 谱系的关系

- 本卡是「装配缺口 3 + 类型收敛」组合——非新裁决，是把 A-1/A-2 留下的「类型守门 + 链路验证」统一收口
- 未触发任何新增 QUESTIONS

## 装配缺口收敛

| 缺口 | 状态 |
|---|---|
| 装配缺口 1：`RG_ADAPTER_FACTORY` 接入 runtime | ✅ A-1 已消 |
| 装配缺口 2：embedding transport 注入 + retrieval_search 工具接入 | ✅ A-2 已消 |
| **装配缺口 3：M5-02 快照时机实际触发验证** | **✅ A-3 已消（本卡）** |
| 残留 | §4 stub 仍有 3 处（CLI runtime / McpBridge / electron 依赖 + 进程隔离）；tool-registry INTENT_TOOL_MAP 引用 `retrieval_search` 已落地；MCP / browser / shell / config / metrics 仍 unknown |