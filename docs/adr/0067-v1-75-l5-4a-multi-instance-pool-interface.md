# ADR-0067 — Phase 4 P0 L5.4a MultiInstancePool 骨架 + RuntimePool.subscribe 真接（v1.75）

## Status

已采纳（Accepted） · 2026-10-13 · v1.75

## Context

[PROGRESS §85](../PROGRESS.md)（v1.75 / L5.4a）首次落地 [§34.4.2 Phase 4 P0](PROGRESS.md) L5.4 「多 RuntimeHandle 并行」的可独立验证子集：

> **L5.4** | 多 RuntimeHandle 并行（M5-08；多 tab 同时跑 run） | 5h | P1
>
> → ADR-0037

[ADR-0042](0042-m5-08-runtime-pool-step1.md) Step 1（v1.50）已落地 `RuntimePool` 单实例池（共享 SQLite + session_lock 心跳 + 4 session 上限）；Step 2 = 真 utilityProcess 进程化（fork N 个真子 runtime）。

v1.74 起的空白状态盘点：

| 组件 | 现状（v1.74 baseline） |
|---|---|
| `RuntimePool.subscribe(sessionId, fn)` | ❌ 留空（M5-08 Step 1 占位）—— caller 直连 `runtime.orchestrator.subscribe` |
| `MultiInstancePool` 抽象类 | ❌ 不存在 |
| `PoolScheduler` 调度策略接口 | ❌ 不存在 |
| caller `rt.orchestrator.subscribe`（CLI / desktop IPC / checkpoint-restore） | ⚠️ 3 处直连（违反 Step 2 接口稳定面） |
| L5.4a 真子集（v1.75 单 commit 可验） | ❌ 未立 |
| L5.4b utilityProcess 真进程化（5h 真机） | ❌ 留给后续卡 |

后果：

1. **caller 直连 `orchestrator.subscribe`** → L5.4b utilityProcess 真进程化时无法路由到正确 subPool 的 orchestrator（每个 subPool 接独立 orchestrator）
2. **`RuntimePool.subscribe` 留空** → Step 2 接口稳定面未立；L5.4b 无法纯替换 RuntimePool 内部实现而不动 caller
3. **`MultiInstancePool` 接口骨架缺失** → 调度策略（LRU / round-robin / load-aware）无法先在单进程内验证

## Decision

### 1. RuntimePool.subscribe 真接（`packages/kernel/src/runtime/runtime-pool.ts`）

```ts
export interface RuntimePoolOptions {
  // ... 原有字段 ...
  /**
   * §34.4.2 Phase 4 P0 / ADR-0067 / L5.4a（v1.75）：session 事件订阅 hook。
   *   实际由 `bootstrap-runtime.ts` 注入为 `orchestrator.subscribe.bind(orchestrator)`；
   *   caller（CLI / desktop / IPC router）不再直连 `runtime.orchestrator.subscribe`，
   *   改走 `pool.subscribe(sessionId, fn)`，给 L5.4b utilityProcess 真进程化铺路。
   */
  subscribe?: (sessionId: SessionId, fn: (e: AgentEvent) => void) => () => void;
}

override subscribe(sessionId: SessionId, fn: (e: AgentEvent) => void): () => void {
  return this.subscribeHook(sessionId, fn);
}
```

**关键变更**：
- `subscribe` 从「**留空 + caller 直连 orchestrator**」改为「**注入 hook + caller 走 pool.subscribe**」
- §0.1 hard rule 10：不注入 → 返 noop 不抛错（向后兼容 test 替身）
- `bootstrapRuntime` 注入 `orchestrator.subscribe.bind(orchestrator)` —— 透明等价迁移

### 2. MultiInstancePool 骨架（extends RuntimePool）

```ts
export class MultiInstancePool extends RuntimePool {
  private readonly subPools: RuntimePool[];
  private readonly scheduler: PoolScheduler;

  constructor(opts: MultiInstancePoolOptions) {
    super(opts);
    if (!opts.subPools || opts.subPools.length === 0) {
      throw new Error('MultiInstancePool: subPools required (>= 1)');
    }
    this.subPools = opts.subPools;
    this.scheduler = opts.scheduler ?? new RoundRobinScheduler();
  }

  getSubPools(): readonly RuntimePool[] { return this.subPools; }

  pickSubPoolForSession(sessionId: SessionId): RuntimePool {
    const idx = this.scheduler.pick(sessionId, this.subPools.length);
    const sub = this.subPools[idx];
    if (!sub) throw new Error(`subPool index out of range (idx=${idx})`);
    return sub;
  }

  override subscribe(
    sessionId: SessionId,
    fn: (e: AgentEvent) => void,
  ): () => void {
    return this.pickSubPoolForSession(sessionId).subscribe(sessionId, fn);
  }
}
```

**关键设计**：
- `extends RuntimePool`：复用 acquire/release/status/shutdown —— L5.4a 不真 fork，单 subPool 时与 SingleInstance 行为等价
- `pickSubPoolForSession`：**hash consistency** —— 同一 sessionId 永远回同一 subPool（避免跨 subPool 事件乱序）
- `subscribe override`：先 pick subPool 再转发 —— L5.4b utilityProcess 时每个 subPool 接各自 orchestrator（IPC 跨进程）
- **不**override acquire/release：v1.75 仍单 subPool 路径；L5.4b 视实际 fork 模式再决定是否 override

### 3. PoolScheduler interface + RoundRobinScheduler 默认实现

```ts
export interface PoolScheduler {
  pick(sessionId: SessionId, subPoolCount: number): number;
}

export class RoundRobinScheduler implements PoolScheduler {
  private readonly sticky = new Map<SessionId, number>();

  pick(sessionId: SessionId, subPoolCount: number): number {
    if (subPoolCount <= 0) throw new Error('subPoolCount must be >= 1');
    const cur = this.sticky.get(sessionId);
    if (cur !== undefined && cur < subPoolCount) return cur;
    if (subPoolCount === 1) {
      this.sticky.set(sessionId, 0);
      return 0;
    }
    const idx = hashSessionIdToInt(sessionId) % subPoolCount;
    this.sticky.set(sessionId, idx);
    return idx;
  }
}
```

**hash 函数**：32-bit FNV-1a（确定性 + 分散；不依赖任何外部包）。

```ts
function hashSessionIdToInt(sessionId: SessionId): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < sessionId.length; i += 1) {
    h ^= sessionId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
```

**§0.1 hard rule 9**：v1.75 只立 scheduler 接口 + RoundRobin 默认实现；LRU / load-aware 调度策略留 v2。

### 4. caller 切换（3 处）

| 文件 | 旧 | 新 |
|---|---|---|
| `packages/cli/src/program.ts:175` | `rt.orchestrator.subscribe(sessionId, ...)` | `rt.pool.subscribe(sessionId, ...)` |
| `packages/desktop/src/ipc/ipc-router.ts:517` | `this.runtime.orchestrator.subscribe(sessionId, ...)` | `this.runtime.pool.subscribe(sessionId, ...)` |
| `packages/desktop/src/ipc/checkpoint-restore-handler.ts:121` | `rt.orchestrator.subscribe(sessionId, handler)` | `rt.pool.subscribe(sessionId, handler)` |

**`bootstrapRuntime` 注入**：buildRuntimePool 增 `orchestrator: Orchestrator` 参数，组装 `RuntimePoolOptions.subscribe = orchestrator.subscribe.bind(orchestrator)`。

### 5. 测试（`packages/kernel/src/runtime/runtime-pool.test.ts` +9 用例）

| 用例 | 覆盖 |
|---|---|
| `subscribe 真接注入的 hook → 调用方拿到 unsubscribe` | capturedFn 透传 + 事件触发链 |
| `subscribe 未注入 → 返 noop，不抛错（§0.1 hard rule 10）` | 缺注入不阻塞 |
| `subPools=1 → pickSubPoolForSession 永远返 0` | SingleInstance 等价行为 |
| `subPools=2 → 同一 sessionId 永远回同一 subPool（hash consistency）` | 调度策略稳定性 |
| `subscribe override → 转发到对应 subPool` | MultiInstancePool.subscribe 真转发 |
| `subPools=[] → 构造抛错` | §0.4 显式失败 |
| `subPoolCount=1 → 永远返 0` | RoundRobinScheduler 基础 |
| `subPoolCount=4 → 同 sessionId 永远返同索引；不同 sessionId 大致分散` | hash 分散性 |
| `subPoolCount=0 → 抛错` | 边界守门 |

**kernel 净 +9 用例**：42 files / 654 passed（v1.74 baseline 645 → +9）。

## Consequences

### 正面

- **§34.4.2 Phase 4 P0 L5.4a 收口**：RuntimePool.subscribe 真接 + MultiInstancePool 骨架 + RoundRobinScheduler 同步落地
- **L5.4b utilityProcess 真进程化前置就位**：caller 已切到 `pool.subscribe`，L5.4b 只需替换 `MultiInstancePool` 内部实现（fork N 个 subPool）
- **hash consistency 保证**：同 sessionId 永远回同 subPool → 切换 session 不发生跨 subPool 事件乱序
- **§0.1 hard rule 9 守门**：L5.4a 不真 fork（仅接口骨架），不依赖 Electron 真机，pnpm verify 全绿
- **§0.1 hard rule 10 实证**：subscribe 未注入 → 返 noop 不抛错（向后兼容 test 替身）

### 限制 / v2 留口

- **不**真 fork：L5.4a 是接口骨架；真 utilityProcess fork 留 L5.4b（依赖 Electron 真机）
- **不**override acquire/release/status/shutdown：v1.75 MultiInstancePool 单 subPool 时与 SingleInstance 行为等价；L5.4b 真 fork 时按实际 fork 模式决定
- **不**实现 LRU / load-aware 调度策略：v1.75 只 RoundRobin（§0.1 hard rule 9 最小面）
- **不**做性能验证（4 进程 < 2 GB）：依赖真 ONNX 嵌入 + Electron utilityProcess（v1.49+/M6-01 后续卡）
- **不**接 external scheduler 配置（CLI `--scheduler=round-robin|sticky|lru`）：留 §34.4.2 Phase 5+

### §0.1 硬规则守门

- 1 不偏离 SPEC：§34.4.2 L5.4 卡片预期实现一致（接口骨架 + 调度策略）；L5.4b 真 fork 留后续卡
- 4 不引入解释性注释：top-file 注释指明来源（§34.4.2 / §85 / ADR-0067）；caller 切换处 1 行注释
- 5 严格类型：`PoolScheduler.pick(sessionId, subPoolCount): number`；`MultiInstancePool extends RuntimePool`；subscribe hook 签名与 Orchestrator.subscribe 完全一致
- 9 不实现 SPEC 外功能：不真 fork；不接 external scheduler；不写新 cli/UI/boot
- 10 实证生效：`pnpm verify` EXIT=0（biome + typecheck + test 三件套）—— 反向实证：subscribe 未注入时返 noop 不抛错；hash consistency 保证同 sessionId 永远回同 subPool

### §3.2 行为偏离登记

**最小**：
- `RuntimePool.subscribe` 从留空 → 注入 hook：行为完全等价（默认 opts.subscribe = noop 时与 v1.74 一致）
- caller 从 `rt.orchestrator.subscribe` → `rt.pool.subscribe`：单进程路径下透明等价迁移（bootstrapRuntime 注入 hook = `orchestrator.subscribe.bind(orchestrator)`）
- `MultiInstancePool` 单 subPool 时与 `RuntimePool` 行为等价：`pickSubPoolForSession(sessionId) → subPools[0]`；`subscribe override → subPools[0].subscribe → subscribeHook`

## Verification

### unit + e2e

```
✓ @shanhai/kernel src/runtime/runtime-pool.test.ts (新增 9 用例 / 现有 14 用例全绿)
✓ @shanhai/kernel 全包 42 files / 654 passed
✓ @shanhai/desktop src/ipc/ipc-router.test.ts (0 回归 — caller 切换透明)
✓ @shanhai/desktop src/ipc/checkpoint-restore.test.ts (0 回归)
✓ @shanhai/cli (0 回归 — caller 切换透明)
✓ eval (0 回归)
```

### verify 全仓

```
biome ci .    exit 0 / 0 errors / 0 warnings
typecheck     15 workspace 0 错
check:boundaries  0 违规
ci:guard      ✓
vitest        全仓通过（kernel 净 +9 = 645 → 654）
VERIFY_EXIT   0
```

### 反向实证（§0.1 hard rule 10）

| 反例 | 实证 | 状态 |
|---|---|---|
| caller 仍走 orchestrator.subscribe | 3 处全部切到 pool.subscribe；typecheck 捕获直连遗漏 | ✅ |
| hash 抖动（同 sessionId 回不同 subPool） | test「subPools=2 → 同一 sessionId 永远回同一 subPool」3 次重复 pick 一致 | ✅ |
| subscribe 未注入抛错 | test「subscribe 未注入 → 返 noop，不抛错」覆盖 | ✅ |
| MultiInstancePool subPools=[] 构造 | test「subPools=[] → 构造抛错」+ §0.4 显式失败 | ✅ |
| Scheduler subPoolCount=0 抛错 | test「subPoolCount=0 → 抛错」+ §0.10 守门 | ✅ |
| 现有 14 个 RuntimePool 测试 0 回归 | 42 files / 654 passed（净 +9） | ✅ |

## Related

- [PROGRESS §34.4.2 L5.4](PROGRESS.md) — Phase 4 P0 卡片定义
- [PROGRESS §85](../PROGRESS.md) — v1.75 流水
- [ADR-0042](0042-m5-08-runtime-pool-step1.md) — M5-08 Step 1（v1.50）RuntimePool 单实例池；本卡是其 Step 2 接口骨架前置
- [ADR-0066](0066-v1-74-l5-2-l5-3-project-key-and-session-fields.md) — v1.74 L5.2（Session.projectKey 字段 + deriveProjectKeyId）—— 是 L5.4a per-session 独立 vector index 的前置（虽然 v1.74 后已隐含实现）
- [ADR-0065](0065-v1-73-l5-1-writfilereadtracker-lru.md) — L5.1（v1.73）writeFileReadTracker LRU —— L5.4a RuntimePool.release 调 clearReadTracker 是 §34.4.2 L5.4 装配的一部分（v1.75 + L5.4b 联调）
- SPEC v1.75 §19 L5.4a 卡片首次勾选

## Contract 锁定

- `RuntimePoolOptions.subscribe?: (sessionId, fn) => () => void`（**新可选字段**，注入 hook）
- `RuntimePool.subscribe(sessionId, fn)` — **真接 opts.subscribe**（v1.74 之前留空）
- `MultiInstancePool extends RuntimePool`（**新类**，v1.75 接口骨架）
- `MultiInstancePoolOptions.subPools: RuntimePool[]`（≥1）
- `MultiInstancePoolOptions.scheduler?: PoolScheduler`（缺省 RoundRobinScheduler）
- `MultiInstancePool.pickSubPoolForSession(sessionId): RuntimePool`（hash consistency 保证）
- `MultiInstancePool.subscribe(sessionId, fn)` — **override**，先 pick 再转发
- `PoolScheduler.pick(sessionId, subPoolCount): number`（**新接口**）
- `RoundRobinScheduler implements PoolScheduler`（**新默认实现**，FNV-1a hash + sticky cache）
- caller `rt.pool.subscribe`（CLI / desktop IPC router / desktop checkpoint-restore）替代 `rt.orchestrator.subscribe`

未做（按 §0.1 硬规则 9，留 L5.4b / 后续卡）：

- 真 utilityProcess fork N 个子 runtime（依赖 Electron 真机）
- LRU / load-aware 调度策略
- 性能验证（4 进程 < 2 GB）
- external scheduler CLI 配置
- RuntimePool.release 调 `clearReadTracker`（L5.4 装配；M5-08 RuntimePool 关闭 hook）
