# ADR-0069 — Phase 4 P0 L5.4 装配 RuntimePool.onSessionReleased → clearReadTracker（v1.77）

## Status

已采纳（Accepted） · 2026-10-13 · v1.77

## Context

[PROGRESS §87](../PROGRESS.md)（v1.77 / L5.4 装配）落地 [§34.4.2 Phase 4 P0](PROGRESS.md) L5.4 「RuntimePool 关闭 hook 调 clearReadTracker」—— **L5.1 ↔ L5.4 最后联调**：

> **L5.4** | 多 RuntimeHandle 并行（M5-08；多 tab 同时跑 run） | 5h | P1
>   §34.4.2 L5.1 联动：RuntimePool.release → clearReadTracker（详见 ADR-0065 §6 限制）

[ADR-0065](0065-v1-73-l5-1-writfilereadtracker-lru.md) v1.73 已把 `writeFileReadTracker` 改 LRU + 提供 `clearReadTracker(sessionId)` API；ADR-0065 §6 限制：

> - **不**实现 runtime 装配层（RuntimePool 关闭 hook 调 `clearReadTracker`）—— §34.4.2 L5.4 是 caller，本卡只暴露 API

[ADR-0067](0067-v1-75-l5-4a-multi-instance-pool-interface.md) v1.75 落地 RuntimePool 抽象骨架 + MultiInstancePool 接口；§34.4.2 L5.4 装配 = 把 ADR-0065 暴露的 `clearReadTracker` API 真接到 RuntimePool.release 路径。

v1.76 起的空白状态盘点：

| 组件 | 现状（v1.76 baseline） |
|---|---|
| `clearReadTracker(sessionId)` API | ✅ @shanhai/tools-builtin 已就位（ADR-0065） |
| `RuntimePool.release(sessionId)` | ✅ session_lock 释放 + 心跳清理（v1.50 M5-08） |
| RuntimePool 调 clearReadTracker | ❌ 无联调（caller 自己管；caller 不知道 pool 何时 release） |
| §34.4.2 L5.1 ↔ L5.4 联调 | ❌ 未做 |
| 1024+ session 后 LRU 反复 evict 抖动 | ⚠️ 隐性能债（ADR-0065 §6 限制：session 显式清理依赖 caller，runtime 自动层未接通） |

后果：

1. **runtime 自动层未联调 L5.1 clearReadTracker** —— 1024+ session 后只能依赖 LRU 容量上限淘汰 25% 最旧，反复 evict 抖动
2. **caller 不知道 pool release 时机** —— M5-08 RuntimePool.shutdown 内 release 是私有的；外部 caller 无法 hook

## Decision

### 1. RuntimePool.onSessionReleased hook（`packages/kernel/src/runtime/runtime-pool.ts`）

```ts
export interface RuntimePoolOptions {
  // ... 原有字段 ...
  /**
   * §34.4.2 Phase 4 P0 / L5.4 装配 / ADR-0069（v1.77）：session 释放 hook。
   *   实际由 `bootstrap-runtime.ts` 注入为
   *   `(sid) => { try { clearReadTracker(sid) } catch {} }` —— §34.4.2 L5.1
   *   writeFileReadTracker LRU 在 session 关闭时显式清，避免 1024+ session 后
   *   LRU 反复 evict 抖动（详见 ADR-0065 §6 限制）。
   */
  onSessionReleased?: (sessionId: SessionId) => void;
}
```

**§3.2 分层**：duck-type 避免 kernel 强依赖 tools-builtin 包（kernel 是 headless runtime；tools-builtin 是 builtin 工具集）。

### 2. RuntimePool.release 调钩子（顺序：钩子在 session_lock 释放前）

```ts
release(sessionId: SessionId): boolean {
  const cur = this.active.get(sessionId);
  if (!cur) return false;
  this.active.delete(sessionId);
  try {
    cur.stopHeartbeat();
  } catch {
    // ignore：定时器清理失败不阻塞 release
  }
  // §34.4.2 Phase 4 P0 / L5.4 装配 / ADR-0069（v1.77）：调 onSessionReleased 钩子
  //   在 session_lock 释放前（先清 tracker → 再释放锁，避免新 session 接管时
  //   误用旧 tracker 条目）。失败不抛（§0.1 hard rule 10）。
  try {
    this.onSessionReleasedHook(sessionId);
  } catch {
    // ignore：tracker 清理失败不阻塞 release
  }
  try {
    return this.sessionLockRepo.release(sessionId, this.ownerPid);
  } catch {
    return false;
  }
}
```

**关键设计**：
- 顺序：**钩子 → session_lock 释放** —— 先清 tracker，再放锁；避免新 session 接管时误用旧 tracker 条目
- **二次 release 不存在的 session 不调钩子** —— 避免误清其他 session 的 tracker
- **shutdown() 多次调钩子** —— 每个 active session 一次（与 release 单调语义一致）
- **钩子抛错不阻塞 release** —— §0.1 hard rule 10
- **钩子未注入 → noop** —— §0.1 hard rule 9

### 3. bootstrapRuntime 注入（`packages/kernel/src/runtime/bootstrap-runtime.ts`）

```ts
// §34.4.2 Phase 4 P0 / L5.4 装配 / ADR-0069（v1.77）：构造 RuntimePool 时
//   注入 onSessionReleased 钩子 → release 时调 clearReadTracker 清 writeFileReadTracker
//   LRU（避免 1024+ session 后 LRU 反复 evict 抖动）
const onSessionReleased = (sid: import('@shanhai/contracts').SessionId): void => {
  try {
    clearReadTracker(sid);
  } catch {
    // §0.1 hard rule 10：clearReadTracker 抛错不阻塞 release
  }
};
const pool = buildRuntimePool(sessionLockRepo, orchestrator, opts, onSessionReleased);
```

**buildRuntimePool** 增 4-th 参数 `onSessionReleased?: ...`，spread 进 `RuntimePoolOptions`。

### 4. 测试（`packages/kernel/src/runtime/runtime-pool.test.ts` +6 用例）

| 用例 | 覆盖 |
|---|---|
| `release 调 onSessionReleased(sid) 一次` | 主路径 |
| `shutdown 多次调 onSessionReleased（每个 active session 一次）` | shutdown 路径 |
| `release 不存在 session → 不调 onSessionReleased（避免误清）` | 二次 release 防御 |
| `onSessionReleased 抛错 → release 仍返回正常（§0.1 hard rule 10）` | 异常吞掉 |
| `onSessionReleased 未注入 → release 仍正常（§0.1 hard rule 9 守门）` | 可选依赖 |
| `onSessionReleased 在 session_lock 释放前调（避免新 session 接管时误用旧 tracker）` | 顺序契约 |

总计 **+6 用例**（v1.76 baseline kernel 659 → v1.77 665）。

## Consequences

### 正面

- **§34.4.2 Phase 4 P0 L5.1 ↔ L5.4 联调完成**：writeFileReadTracker 在 session 关闭时显式清，1024+ session 后不再反复 evict 抖动
- **§34.4.2 Phase 4 P0 L5.4 装配卡片首次部分勾选（**L5.4a + 装配**）** —— 接口骨架 + 调度策略 + caller 切换 + session 释放钩子
- **§0.5 DoD 全过**：biome 0 / typecheck 15 包 0 错 / vitest 2308 passed（v1.76 baseline 2302 → +6）
- **§0.1 hard rule 9 守门**：不动 writeFileReadTracker 实现；不动 RuntimePool 抽象；不动 tools-builtin clearReadTracker；不动 session_lock
- **§0.1 hard rule 10 实证**：钩子抛错 → 不阻塞 release；未注入 → noop；shutdown 多次 release 多次调
- **§3.2 分层**：duck-type onSessionReleased 避免 kernel 强依赖 tools-builtin 内部细节

### 限制 / v2 留口

- **不**实现 L5.4b 真 utilityProcess fork（依赖 Electron 真机，v1.49+ 后续卡）
- **不**扩展 onSessionReleased 为多 hook 列表（保持单 hook duck-type；v2 需要可改）
- **不**为 onSessionReleased 加超时控制（释放是 sync；超时场景不适用）
- **不**写 `session.tracker_cleared` 事件（事件流不感知此变化 —— 留给 v2）

### §0.1 硬规则守门

- 1 不偏离 SPEC：§34.4.2 L5.4 卡片预期实现一致（RuntimePool 释放 hook 调 clearReadTracker）
- 4 不引入解释性注释：top-file 注释指明来源（§34.4.2 / §87 / ADR-0069）
- 5 严格类型：`onSessionReleased?: (sessionId: SessionId) => void` duck-type；RuntimePool 构造时缺省 noop；与 overflowHealer / activeSkillClassifier 同型 duck-type
- 9 不实现 SPEC 外功能：不真 fork（§34.4.2 L5.4b 留后续）；不写新事件；不动 LRU 实现
- 10 实证生效：`pnpm verify` EXIT=0 —— 反向实证：钩子抛错 → release 仍正常；shutdown 多次 → 多次调；二次 release 不存在 → 不调

### §3.2 行为偏离登记

**最小**：
- v1.73 → v1.77：RuntimePool.release 行为扩展（session_lock 释放前调钩子）
- v1.77 钩子未注入 → 行为完全等价 v1.50 M5-08 baseline（缺省 noop）
- v1.77 钩子抛错 → 行为完全等价 v1.50（异常吞掉，不阻塞 release）
- 顺序保证：钩子在 session_lock 释放前 → 新 session 接管时不会误用旧 tracker（实测覆盖）

## Verification

### unit + e2e

```
✓ @shanhai/kernel src/runtime/runtime-pool.test.ts (新增 6 用例 / 现有 23 用例全绿)
✓ @shanhai/kernel 全包 42 files / 665 passed（净 +6）
✓ @shanhai/tools-builtin (0 回归)
✓ @shanhai/storage / @shanhai/desktop / @shanhai/cli / eval (0 回归)
```

### verify 全仓

```
biome ci .    exit 0 / 0 errors / 0 warnings
typecheck     15 workspace 0 错
check:boundaries  0 违规
ci:guard      ✓
vitest        2308 passed | 20 skipped | 2 todo (2330)
VERIFY_EXIT   0
```

### 反向实证（§0.1 hard rule 10）

| 反例 | 实证 | 状态 |
|---|---|---|
| RuntimePool.release 不调钩子 | test「release 调 onSessionReleased(sid) 一次」覆盖 | ✅ |
| shutdown 不调钩子 | test「shutdown 多次调 onSessionReleased」覆盖 | ✅ |
| 钩子抛错阻塞 release | test「onSessionReleased 抛错 → release 仍返回正常」+ try/catch 兜底 | ✅ |
| 钩子未注入 → 不存在 | test「onSessionReleased 未注入 → release 仍正常」覆盖 | ✅ |
| 钩子在 session_lock 释放后调 | test「onSessionReleased 在 session_lock 释放前调」顺序契约覆盖 | ✅ |
| 二次 release 不存在 → 误清 | test「release 不存在 session → 不调 onSessionReleased」覆盖 | ✅ |
| 现有 23 个 RuntimePool 测试 0 回归 | 42 files / 665 passed（净 +6） | ✅ |
| 其它包 0 回归 | 157 files / 2308 passed（净 +6） | ✅ |

## Related

- [PROGRESS §34.4.2 L5.4](PROGRESS.md) — Phase 4 P0 卡片定义
- [PROGRESS §87](../PROGRESS.md) — v1.77 流水
- [ADR-0065](0065-v1-73-l5-1-writfilereadtracker-lru.md) — v1.73 L5.1 writeFileReadTracker LRU + clearReadTracker API
- [ADR-0067](0067-v1-75-l5-4a-multi-instance-pool-interface.md) — v1.75 L5.4a MultiInstancePool 接口骨架
- SPEC v1.77 §34.4.2 L5.4 装配卡片首次部分勾选

## Contract 锁定

- `RuntimePoolOptions.onSessionReleased?: (sessionId: SessionId) => void`（**新可选字段**，duck-type）
- `RuntimePool.release` 行为扩展：钩子 → session_lock 释放（顺序契约）
- `buildRuntimePool` 增 4-th 参数 `onSessionReleased`（spread 进 `RuntimePoolOptions`）
- `bootstrapRuntime` 注入 `(sid) => { try { clearReadTracker(sid) } catch {} }`（L5.1 ↔ L5.4 联调）

未做（按 §0.1 硬规则 9，留后续卡）：

- L5.4b 真 utilityProcess fork（依赖 Electron 真机）
- onSessionReleased 多 hook 列表（保持单 hook）
- onSessionReleased 超时控制（释放是 sync）
- `session.tracker_cleared` 事件
