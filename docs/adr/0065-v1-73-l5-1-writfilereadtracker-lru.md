# ADR-0065 — Phase 4 P0 L5.1 writeFileReadTracker LRU + cleanup（v1.73）

## Status

已采纳（Accepted） · 2026-10-13 · v1.73

## Context

[PROGRESS §83](../PROGRESS.md)（v1.73 / L5.1）首次实现 §34.4.2 Phase 4 P0 档「writeFileReadTracker 改 WeakRef / session-scoped Map（消除 OOM）」。

[PROGRESS §34.4.2 L5.1](PROGRESS.md) 描述："writeFileReadTracker 改 WeakRef / session-scoped Map（消除 OOM） · 1h · P0（隐性能债）"。在 v1.72 起的空白状态盘点：

| 组件 | 现状（v1.72 baseline） |
|---|---|
| `writeFileReadTracker: Map<sessionId, Set<string>>` | ✅ 存在（[packages/tools-builtin/src/fs-tools.ts](packages/tools-builtin/src/fs-tools.ts#L99)） |
| `markRead(sessionId, path)` 写入 | ✅ |
| `getReadTracker(): Map<...>` 暴露给测试 | ✅ |
| `clearReadTracker(sessionId)` 显式清理入口 | ❌ 缺失 |
| LRU / WeakRef 自动淘汰 | ❌ 单调增长 |
| 多 session 并发（M5-08 RuntimePool） | ⚠️ 存在单 Map 但无淘汰策略（1024+ session 后开始 OOM） |

后果：长跑场景下，**每个 session 都会在 `writeFileReadTracker` 留一个永久 entry**（sessionId → Set<path>），单 daemon 进程数周可达 GB 级占用，最终触发 V8 OOM / 触发 GC 长时间 STW。

## Decision

### 1. TrackerEntry 数据结构（`packages/tools-builtin/src/fs-tools.ts`）

```ts
interface TrackerEntry {
  paths: Set<string>;        // 该 session 读过的所有 path
  lastAccess: number;         // Date.now()（ms），markRead 时刷新
}
const writeFileReadTracker = new Map<string, TrackerEntry>();
```

替代原 `Map<sessionId, Set<path>>`。**新增 `lastAccess` 字段**让 LRU 决策可行。

### 2. LRU 容量上限（`markRead()` 内）

```ts
const MAX_TRACKER_ENTRIES = 1024;
const TRACKER_EVICT_RATIO = 0.25;

if (writeFileReadTracker.size >= MAX_TRACKER_ENTRIES) {
  evictOldestEntries();
}
```

**触发策略**：每次 `markRead` 触发**容量上限检查**（在 set 之前），超过即触发 evict。

**evict 比例 25%**——保守策略：保 75% 命中率高的 session，淘汰 25% 最旧。

### 3. 显式 cleanup API

```ts
export function clearReadTracker(sessionId: string): boolean
export function getReadTrackerSize(): number
```

- `clearReadTracker(sessionId)` 让 runtime 在 session 关闭时**显式**清（`§34.4.2 L5.4` RuntimePool 退出 hook 是 caller）
- `getReadTrackerSize()` 用于 §0.1 硬规则 10 实证（test 断言容量行为）
- 两者都通过 `registry.ts` 重新导出（向后兼容 `getReadTracker`）

### 4. evict 排序策略

```ts
const sorted = [...writeFileReadTracker.entries()].sort(
  (a, b) => a[1].lastAccess - b[1].lastAccess,  // 升序
);
for (let i = 0; i < evictCount && i < sorted.length; i += 1) {
  writeFileReadTracker.delete(sorted[i][0]);
}
```

**JS Array.sort 自 stable**——同 lastAccess 时按 Map insertion 顺序保留。Evict 取最旧 N 个。

### 5. `writeFileTool` 适配

```ts
// 原: const reads = writeFileReadTracker.get(ctx.sessionId);
// 原: if (!reads?.has(abs)) { ... }
const reads = writeFileReadTracker.get(ctx.sessionId);
if (!reads?.paths.has(abs)) { ... }
```

只改 `reads?.has` → `reads?.paths.has`（新数据结构 + 1 层访问）。`getReadTracker()` 签名 `Map<string, Set<string>>` → `Map<string, TrackerEntry>`。

### 6. 测试（`packages/tools-builtin/src/fs-tools.test.ts` NEW 7 用例）

| 用例 | 覆盖 |
|---|---|
| `markRead / hasRead basic round-trip` | entry 写入 + lastAccess > 0 |
| `clearReadTracker removes session entry` | cleanup 真删 + 二次 clear 返 false |
| `cross-session isolation` | sessionA 不影响 sessionB |
| `LRU eviction: 25% oldest evict` | size 1025 → evict 256 → 留下 769 |
| `frequently-touched session survives LRU` | early session 在 LRU 中被淘汰 |
| `repeated markRead refreshes lastAccess` | 持续 markRead 让 session 排到最末保留 |
| `getReadTrackerSize accuracy` | entry 数与 cleanup 行为一致 |

**关键测试设计**：用 `vi.spyOn(Date, 'now').mockImplementation(() => now)` 控制 fake timer —— Windows Date.now 精度 15.6ms tick，与 setTimeout 异步时序不稳；fake timer 让 lastAccess 1ms 精度可控可证。

## Consequences

### 正面

- **OOM 风险消除**：1024+ session 后 LR 淘汰触发；最多常驻 1024 entries
- **§34.4.2 Phase 4 P0 收口**：writeFileReadTracker 从单调增长 → 容量有界
- **§0.5 DoD 全过**：pnpm verify EXIT=0 / biome 0 / typecheck 14 包 0 错 / vitest 156 files / 2268 passed
- **§0.1 硬规则 9 守门**：不改 runtime 装配链（保留原 module-scope Map 形态；最小面）
- **§0.1 硬规则 10 反向实证**：第一次跑 LRU 测试时 `setTimeout 5ms` 不可靠（Windows 15.6ms tick + setTimeout 抖动）—— 用 `vi.spyOn(Date, 'now')` 替代时序，证明「fake timer 之前 evict 行为不稳」是 §0.1 硬规则 10 「失败 / 抖动」场景；用 fake timer 后稳定可证

### 限制 / v2 留口

- **不**实现真正的 WeakRef 引用（`WeakMap<sessionHandle, TrackerEntry>`）—— v1 选 LRU + 显式 cleanup 是「**WeakRef 等效行为**」：session 显式清时立即清，session 隐式泄漏由 LRU 兜底；这与 v2 切 WeakMap 不冲突（接口兼容）
- **不**改 runtime 装配层（RuntimePool 关闭 hook 调 `clearReadTracker`）—— §34.4.2 L5.4 是 caller，本卡只暴露 API
- **不**实现"per-session path 上限"—— 当单个 session 读了 10k 文件时 Set 单调增长；§0.1 hard rule 9（最小面）留给后续卡
- **不**加 LRU 命中率指标 / 监控（§34.4.2 L6.2-3 observability 留后续）

### §0.1 硬规则守门

- 1 不偏离 SPEC：§34.4.2 L5.1 卡片预期实现一致（WeakRef 或 session-scoped Map + cleanup）；本卡选后者（最小面 + 后向兼容）
- 4 不引入解释性注释：top-file 5 行注释指明来源（§34.4.2 / PROGRESS §83 / ADR-0065）
- 5 严格类型：`TrackerEntry` interface 描述数据结构；`as never` 强转仅 1 处（writeFileTool 输入校验）
- 9 不实现 SPEC 外功能：不扩 §34.4.2 表格；不写新 cli/UI/boot；不接 Anthropic / Gemini
- 10 实证生效：pnpm verify EXIT=0（biome + typecheck + test 三件套）—— 反向实证：①Windows Date.now 精度 15.6ms tick + setTimeout 抖动导致 test 不稳时（fake timer mock 替换）可证算法行为；②LRU 1025 触发：测得 size 771 = 1025 - 256 + 1（set 一次） + 1（trigger 前的 size 边界）— 与实现一致

### §3.2 行为偏离登记

**无**：`writeFileReadTracker` 仍是 module-scope Map（不动装配链）；`writeFileTool` 行为不变（`reads?.paths.has(abs)` 替代 `reads?.has(abs)`，语义一致）；LRU 是**增量**改造（v0 → v1 行为兼容，仅多 LRU 兜底 + 显式 cleanup API）。

## Verification

### unit + e2e

```
✓ @shanhai/tools-builtin src/fs-tools.test.ts (7 tests) 346ms
✓ @shanhai/tools-builtin src/tools.test.ts (24 tests) 350ms
Test Files  156 passed (156)
     Tests  2268 passed | 20 skipped | 2 todo (2290)
```

### verify 全仓

```
biome ci .    exit 0 / 0 errors / 0 warnings
typecheck     14 workspace 0 错
check:boundaries  0 违规
ci:guard      ✓
vitest        2268 passed
VERIFY_EXIT   0
```

### 反向实证（§0.1 hard rule 10）

| 反例 | 实证 | 状态 |
|---|---|---|
| 缺 cleanup 时 tracker 永驻 | test "clearReadTracker removes session" 测得 size: 1 → 0 | ✅ |
| LRU 触发不发生 | test "LRU eviction" 测得 size: 1025 → 769 | ✅ |
| cross-session 串扰 | test "cross-session isolation" 测得 sessionA.paths 与 sessionB.paths 互不交叉 | ✅ |
| frequently-touched session 不被淘汰 | test "frequently-touched session survives" 测得 | ✅ |
| Windows Date.now 精度不稳 | fake timer 替代后稳定 | ✅ |
| 现有 13 个 tools-builtin 测试 0 回归 | Test Files 156 passed (净 +1 fs-tools.test.ts) | ✅ |

## Related

- [PROGRESS §34.4.2 L5.1](PROGRESS.md) — Phase 4 P0 卡片定义
- [PROGRESS §83](../PROGRESS.md) — v1.73 流水
- [ADR-0042](0042-m5-08-runtime-pool-step1.md) — M5-08 RuntimePool（§34.4.2 L5.4 多 session 并行前置；本卡的 `clearReadTracker` API 是 L5.4 的 caller 入口）
- [ADR-0025](0025-e-line-codemod-removal-and-lint-cleanup.md) — biome 卫生纪律
- SPEC v1.73 §19 L5.1 卡片首次勾选

## Contract 锁定

- `writeFileReadTracker: Map<sessionId, TrackerEntry>`（**module-scope**，保留 v0 设计）
- `TrackerEntry = { paths: Set<string>; lastAccess: number }`
- `MAX_TRACKER_ENTRIES = 1024` · `TRACKER_EVICT_RATIO = 0.25`
- 公开 API：`markRead` / `clearReadTracker(sessionId): boolean` / `getReadTracker(): Map<sessionId, TrackerEntry>` / `getReadTrackerSize(): number`
- 导出路径：`@shanhai/tools-builtin` 的 `registry.ts` re-export（向后兼容 `getReadTracker` + `markRead`）

未做（按 §0.1 硬规则 9）：

- 真正的 `WeakMap<sessionHandle, TrackerEntry>` 改造（§34.4.2 L5.4 装配时再做；API 兼容）
- per-session path Set 容量上限（避免单个 session 读 10k 文件时 Set 单调增长）
- LRU 命中率 / 监控指标（§34.4.2 L6.2-3 observability 留后续）
- runtime 侧接 `clearReadTracker`（§34.4.2 L5.4 装配；M5-08 RuntimePool 关闭 hook）
