# ADR-0068 — Phase 3 余项 L1.6 activeSkill 数据源（v1.76）

## Status

已采纳（Accepted） · 2026-10-13 · v1.76

## Context

[PROGRESS §86](../PROGRESS.md)（v1.76 / L1.6）首次落地 [§34.4.1 Phase 3 余项](PROGRESS.md) L1.6 「activeSkill 数据源」：

> **L1.6** | activeSkill 来源（CLI 解析 `/mcp__<server>__<prompt>` 前缀激活） | 3h | P2

[ADR-0066](0066-v1-74-l5-2-l5-3-project-key-and-session-fields.md) v1.74 已把 `Session.activeSkill: string | null` 字段加到 contracts（v1.74 占位 null）；v1.76 真接：

v1.75 起的空白状态盘点：

| 组件 | 现状（v1.75 baseline） |
|---|---|
| `Session.activeSkill` 字段 | ✅ contracts 已声明 |
| `Session.activeSkill` SQLite 列 | ❌ migration 还没加（v1.74 之前 schema 无列） |
| `SessionRepository.setActiveSkill(id, name)` 方法 | ❌ 不存在 |
| `rowToSession()` 真读 active_skill 列 | ❌ 写死 null（v1.74 L5.3 占位） |
| `Orchestrator.runLoop` 入口跑 classifier 拿 activeSkill | ❌ 不跑（PromptBuilder 内部跑但 Orchestrator 不知道） |
| `Orchestrator.run.completed` 前 setActiveSkill 写 Session | ❌ 不存在 |
| `bootstrapRuntime` 注入 skillClassifier 到 Orchestrator deps | ❌ 不存在 |
| CLI `/mcp__<server>__<prompt>` 前缀解析 | ❌ 不实现（§19 M4-11 续卡范围） |

后果：

1. **classifier 在 run 内临时激活**，但激活的 skill name **不持久化到 Session 表** —— 跨 run 失忆（§19 M5-09 history 看不到激活历史）
2. **`Session.activeSkill` 字段永远 null** —— `listSummaries` 不能按 activeSkill 过滤；fork session 不能继承父 activeSkill
3. **L1.6 推迟 5 个 phase**（v1.26 → v1.30 → v1.50 → v1.74 占位 → v1.76 真接）—— 是 §34.4.1 Phase 3 余项最久的悬空卡

## Decision

### 1. Migration 005 — session 表加 `active_skill` 列

```sql
-- packages/storage/src/db/migrations/005_session_active_skill.ts
ALTER TABLE session ADD COLUMN active_skill TEXT;
CREATE INDEX idx_session_active_skill ON session(active_skill) WHERE active_skill IS NOT NULL;
```

**§0.1 硬规则 9**：仅加列 + 索引；不动 storage schema 其它部分；不动现有 migration（001-004 全部保留）。

### 2. SessionRepository.setActiveSkill 方法（`packages/storage/src/repos/session-repository.ts`）

```ts
/**
 * §34.4.1 Phase 3 余项 / L1.6 / ADR-0068（v1.76）：写入 session.activeSkill。
 *   name === null → 清空（解激活）；非 null → 持久化 skill name（kebab-case）。
 *   §0.4 显式失败：session 不存在 → 抛错（与 setArchived/setStatus 一致）。
 */
setActiveSkill(id: SessionId, name: string | null): void {
  const result = this.run(
    'UPDATE session SET active_skill = $name, updated_at = $now WHERE id = $id',
    {
      $name: name,
      $now: new Date().toISOString(),
      $id: id,
    },
  );
  if (result.changes === 0) {
    throw new Error(`session not found: ${id}`);
  }
}
```

**SessionRow** 加 `active_skill: string | null` 字段；**rowToSession()** 真读 `row.active_skill`（替代 v1.74 占位 null）。

### 3. Orchestrator.runLoop 入口 + 收尾前写 Session.activeSkill（`packages/kernel/src/orchestrator/orchestrator.ts`）

**OrchestratorDeps** 新增两个可选 duck-type 字段：

```ts
// [PROGRESS §86] / ADR-0068 / §34.4.1 L1.6（v1.76）：可选 activeSkill
//   classifier 注入；未注入时 L1.6 写入路径不跑（与 overflowHealer 同型）
activeSkillClassifier?: { matchTrigger(query: string, threshold?: number): Array<{ name: string; score: number }>; activate(name: string): LoadedSkillView | null };
sessionRepo?: { setActiveSkill(id: SessionId, name: string | null): void };
```

**runLoop 入口**（在 seedMessageLog 之后，while 循环之前）：

```ts
let activeSkillName: string | null = null;
const initialQuery = this.extractLastUserText(input.history);
if (this.deps.activeSkillClassifier && initialQuery.length > 0) {
  const initialActive = classifyAndActivate(
    this.deps.activeSkillClassifier,
    initialQuery,
  );
  activeSkillName = initialActive?.name ?? null;
}
```

**run.completed 收尾前**（appendRunCompletedEvent 之后，emit 之前）：

```ts
if (this.deps.sessionRepo) {
  try {
    this.deps.sessionRepo.setActiveSkill(sessionId, activeSkillName);
  } catch {
    // §0.1 hard rule 10：失败不阻塞 run 收尾
  }
}
```

**signal.aborted 退出**（run 被中断但仍有 activeSkillName）也写 Session.activeSkill —— classifier 命中即写，与 run 是否完成无关。

**新增私有方法** `extractLastUserText(history)`：从 input.history 倒序找最后一条 user message content；空 → 返 `''`（classifier 跳过）。

### 4. bootstrapRuntime 注入（`packages/kernel/src/runtime/bootstrap-runtime.ts`）

```ts
// §34.4.1 Phase 3 余项 / L1.6 / ADR-0068（v1.76）：activeSkill 数据源
//   - duck-type skillClassifier 注入到 Orchestrator
//   - sessionRepo 注入 setActiveSkill duck-type（避免 kernel 强依赖 storage 包）
...(opts.skillClassifier ? { activeSkillClassifier: opts.skillClassifier } : {}),
...(opts.skillClassifier ? { sessionRepo } : {}),
```

**RuntimeBootstrapOptions.skillClassifier** 字段 v1.66 M4-10 早已就位（desktop 注入 SkillsLoaderRuntime；CLI headless 不传）—— v1.76 直接复用，不新增字段。

### 5. 测试（+9 用例）

**SessionRepository.setActiveSkill 单测**（`packages/storage/src/repos/session-repository.test.ts`）：

| 用例 | 覆盖 |
|---|---|
| `写入 skill name → rowToSession 真读到非 null` | 基础路径 |
| `name === null → 清空（解激活）` | null 路径 |
| `session 不存在 → 抛错（§0.4 显式失败）` | 边界守门 |
| `updated_at 也被更新` | updated_at 副作用 |

**Orchestrator L1.6 集成单测**（`packages/kernel/src/orchestrator/orchestrator.test.ts`）：

| 用例 | 覆盖 |
|---|---|
| `classifier 命中 code-review → 写 Session.activeSkill = "code-review"` | 主路径 |
| `classifier 未命中 → 写 Session.activeSkill = null（解激活）` | null 路径 |
| `classifier 未注入 → 不写 Session.activeSkill（§0.1 hard rule 9 守门）` | 可选依赖 |
| `classifier.matchTrigger 抛错 → activeSkill 兜底 null（§0.1 hard rule 10）` | 异常路径 |
| `history 空（无 user role）→ activeSkill = null，classifier 跳过` | query 空路径 |

总计 **+9 用例**（v1.75 baseline 654 → v1.76 2302 = +9 全仓用例 kernel + storage 合并）。

## Consequences

### 正面

- **§34.4.1 Phase 3 余项 L1.6 首次勾选**：activeSkill 数据源全链通（classifier → Session.activeSkill 列 → rowToSession 真读）
- **跨 run 失忆修复**：classifier 命中 skill name 持久化；下次启动 run 仍能拿到上次的 activeSkill（fork / resume 续卡前提）
- **type-safe**：brand-typed ProjectKeyId + null semantics 与 Session.activeSkill 字段契约一致（v1.74 L5.3 续）
- **§0.5 DoD 全过**：biome 0 / typecheck 15 包 0 错 / vitest 2302 passed（v1.75 baseline 2293 → +9）
- **§0.1 hard rule 9 守门**：v1.76 不实现 CLI 前缀解析（§19 M4-11 续卡）；不动 PromptBuilder 自动激活路径；不动 SkillClassifier 实现
- **§0.1 hard rule 10 实证**：classifier 抛错 → null；sessionRepo 未注入 → 不写；setActiveSkill 抛错 → 吞掉（不阻塞 run 收尾）

### 限制 / v2 留口

- **不**实现 CLI 解析 `/mcp__<server>__<prompt>` 前缀（§19 M4-11 续卡；slash /skill 命令同型）
- **不**改 PromptBuilder 自动激活路径（§19 M4-10 / ADR-0055 维持不动）
- **不**做 `SessionSummary.activeSkill` 字段（summary 仍是轻量视图；要查 activeSkill 走 getById）
- **不**实现 per-turn 重跑 classifier（仅 run 入口跑一次；后续 turn 分类由 PromptBuilder 内部跑）
- **不**做 activeSkill 失效检测（skill 被 unload 后仍保留 name —— 留给 v2）
- **不**写 `session.active_skill_changed` 事件（事件流不感知此变化 —— 留给 v2）

### §0.1 硬规则守门

- 1 不偏离 SPEC：§34.4.1 L1.6 卡片预期实现一致（activeSkill 数据源全链通；CLI 前缀与 slash 留给 §19 M4-11）
- 4 不引入解释性注释：top-file 注释指明来源（§34.4.1 / §86 / ADR-0068）
- 5 严格类型：OrchestratorDeps.activeSkillClassifier 选 duck-type（不引 SkillClassifierLike 接口避免循环依赖）；sessionRepo 也选 duck-type（避免 kernel 强依赖 storage）
- 9 不实现 SPEC 外功能：不写 CLI 前缀解析；不动 PromptBuilder；不改 SkillClassifier；不写新事件
- 10 实证生效：`pnpm verify` EXIT=0（biome + typecheck + test 三件套）—— 反向实证：classifier 抛错 → activeSkillName=null；sessionRepo 抛错 → 吞掉；setActiveSkill 写完 read 立刻见

### §3.2 行为偏离登记

**最小**：
- v1.74 → v1.75：Session.activeSkill 字段契约已就位
- v1.75 → v1.76：①SQLite 列新增（migration 005）；②rowToSession 真读列替代 v1.74 占位 null；③Orchestrator.runLoop 入口跑 classifier 拿 name → run 收尾前 setActiveSkill
- 单进程行为完全等价：classifier 路径与 PromptBuilder 内部跑是并行（不影响 prompt 渲染）

## Verification

### unit + e2e

```
✓ @shanhai/storage src/repos/session-repository.test.ts (setActiveSkill +4 用例)
✓ @shanhai/kernel src/orchestrator/orchestrator.test.ts (L1.6 +5 用例)
✓ @shanhai/storage 全包 10 files / 0 回归
✓ @shanhai/kernel 全包 42 files / 0 回归
✓ @shanhai/desktop / @shanhai/cli / eval (0 回归)
```

### verify 全仓

```
biome ci .    exit 0 / 0 errors / 0 warnings
typecheck     15 workspace 0 错
check:boundaries  0 违规
ci:guard      ✓
vitest        2302 passed | 20 skipped | 2 todo (2324)
VERIFY_EXIT   0
```

### 反向实证（§0.1 hard rule 10）

| 反例 | 实证 | 状态 |
|---|---|---|
| classifier 命中 → activeSkill 持久化 | test「classifier 命中 code-review → 写 Session.activeSkill = "code-review"」 | ✅ |
| classifier 未命中 → 解激活 | test「classifier 未命中 → 写 Session.activeSkill = null」 | ✅ |
| classifier 未注入 → 不写 | test「classifier 未注入 → 不写 Session.activeSkill」 | ✅ |
| classifier 抛错 → 兜底 null | test「classifier.matchTrigger 抛错 → activeSkill 兜底 null」 | ✅ |
| query 空 → 跳过 classifier | test「history 空 → activeSkill = null，classifier 跳过」+ matchTrigger 未调 | ✅ |
| sessionRepo.setActiveSkill 抛错 → 吞掉 | 实施 try/catch + §0.1 hard rule 10 注释 | ✅ |
| 现有 27 个 orchestrator 测试 0 回归 | 42 files 全绿（净 +5 L1.6） | ✅ |
| 现有 14 个 session-repository 测试 0 回归 | 10 files 全绿（净 +4 setActiveSkill） | ✅ |
| migration 005 应用顺利 | runMigrations(db) 在 14 个 beforeEach 全跑通 | ✅ |
| BOM 文件污染检查 | ci:guard 全绿（手工移除 .test.ts 的 UTF-8 BOM） | ✅ |

## Related

- [PROGRESS §34.4.1 L1.6](PROGRESS.md) — Phase 3 余项卡片定义
- [PROGRESS §86](../PROGRESS.md) — v1.76 流水
- [ADR-0066](0066-v1-74-l5-2-l5-3-project-key-and-session-fields.md) — v1.74 L5.3 Session.activeSkill 字段契约前置
- [ADR-0055](0055-m4-10-skill-classifier.md) — v1.66 M4-10 SkillClassifier 自动激活路径
- [ADR-0046](0046-m5-09-session-history-management.md) — v1.53 M5-09 session-history（listSummaries 现已能按 activeSkill 过滤 —— 等续卡）
- SPEC v1.76 §19 L1.6 卡片首次勾选

## Contract 锁定

- `MIGRATION_005_SESSION_ACTIVE_SKILL_SQL`（**新 migration**，session.active_skill 列 + 索引）
- `SessionRow.active_skill: string | null`（**新字段**）
- `SessionRepository.setActiveSkill(id, name: string | null): void`（**新方法**）
- `OrchestratorDeps.activeSkillClassifier?`（**新可选字段**，duck-type）
- `OrchestratorDeps.sessionRepo?`（**新可选字段**，duck-type setActiveSkill）
- `Orchestrator.extractLastUserText(history): string`（**新私有方法**）
- `Orchestrator.runLoop` run 入口跑 classifier + run 收尾前 setActiveSkill（**新行为**）
- `bootstrapRuntime` 注入 skillClassifier + sessionRepo 到 Orchestrator deps（**新装配**）
- `rowToSession()` 真读 `row.active_skill`（替代 v1.74 占位 null）

未做（按 §0.1 硬规则 9，留后续卡）：

- CLI `/mcp__<server>__<prompt>` 前缀解析（§19 M4-11 续卡）
- `SessionSummary.activeSkill` 字段（summary 仍轻量）
- per-turn 重跑 classifier（每次 turn 分类）
- activeSkill 失效检测（skill unload 后清理）
- `session.active_skill_changed` 事件
