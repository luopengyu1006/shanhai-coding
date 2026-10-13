# ADR-0066 — Phase 4 P0 L5.2 + L5.3 projectKey 来源 + Session 字段契约（v1.74）

## Status

已采纳（Accepted） · 2026-10-13 · v1.74

## Context

[PROGRESS §84](../PROGRESS.md)（v1.74 / L5.2 + L5.3）首次实现 §34.4.2 Phase 4 P0 余项：

- [L5.2](PROGRESS.md) 描述："project key 来源（workspaceRoot → hash → session.fields.projectKey） · 1h · P0"
- [L5.3](PROGRESS.md) 描述："session.fields.projectKey / activeSkill 字段契约 · 1h · P0"

在 v1.73 起的空白状态盘点（**全仓 grep `projectKey` 命中点**）：

| 组件 | 现状（v1.73 baseline） |
|---|---|
| `Session.projectKey` 字段 | ❌ 缺失（[`packages/contracts/src/types/session.ts`](packages/contracts/src/types/session.ts) Session interface 无此字段） |
| `ProjectKeyId` brand type | ❌ 缺失（[`packages/contracts/src/types/ids.ts`](packages/contracts/src/types/ids.ts)） |
| `SessionRepository.create` 入参 `projectKey` | ⚠️ `string`（无品牌，混进 plain string） |
| `SessionRepository.rowToSession()` 重建 | ❌ 不读 `project_key` 列（migration 001 已建） |
| `deriveProjectKeyId(workspaceRoot)` 来源 | ❌ 不存在；CLI `createSession` 直接写 `'default'` |
| `Session.activeSkill` 字段 | ❌ 缺失（L1.6 数据源占位） |
| `storage.project_key` SQLite 列 | ✅ 存在（migration 001 / ADR-0057） |
| `vectorIndexRepo` / `sessionRepo` 的 `projectKey` 字段 | ✅ 各处都是 `string`（混进 brand 前都是 string） |

后果：

1. **`projectKey = 'default'` 在 CLI / desktop / test 全仓硬编码**（grep 命中 `packages/cli/src/program.ts:554`、`packages/desktop/src/runtime/crash-capture.test.ts:48,123`、`packages/desktop/src/ipc/checkpoint-restore-handler.ts:21`）—— 同一 workspace 下两个 session 共享同一 projectKey，vector index / snapshot / spec 全部串台
2. **`Session` interface 没有 projectKey**，导致 `SessionRepository.rowToSession()` 返回的对象缺字段；下游 `vectorIndexRepo` / `onCheckpointRestore` / `session-history` 用 `Session.projectKey` 时拿到 `undefined`，需各自回查 workspaceRoot（API 不一致）
3. **L1.6 activeSkill 来源无 Session 字段承接**（v1.61 SkillClassifier 已实现，但 session 级 activeSkill 无落点）

## Decision

### 1. ProjectKeyId brand type（`packages/contracts/src/types/ids.ts`）

```ts
// [PROGRESS §84] / ADR-0066 / §34.4.2 L5.2 — projectKeyId brand；
//   workspaceRoot 哈希归一化后 16 字符 hex（sha256 前缀）
export type ProjectKeyId = string & { readonly __brand: 'ProjectKeyId' };
```

与 `SessionId` / `ProviderId` 等品牌类型同型——编译期阻止 plain string 误用，运行时与 `string` 完全等价（无额外运行时成本）。

`asProjectKeyId(value)` cast 函数加进 [`packages/contracts/src/utils/uuid.ts`](packages/contracts/src/utils/uuid.ts)（与 `asSessionId` / `asProviderId` 同列）。

### 2. Session 字段契约（`packages/contracts/src/types/session.ts`）

```ts
export interface Session {
  id: SessionId;
  title: string;
  workspaceRoot: string;
  profileId: string;
  // [PROGRESS §84] / ADR-0066 / §34.4.2 L5.2 — projectKeyId 字段
  //   workspaceRoot 哈希归一化后 16 字符 hex（与 vector / semantic / snapshot
  //   的 projectKey 字段同语义；storage.project_key 列在 migration 001 已存在）
  projectKey: ProjectKeyId;
  // [PROGRESS §84] / ADR-0066 / §34.4.2 L5.3 — activeSkill 数据源（v1.61
  //   SkillClassifier 已实现；本字段在 session 粒度持久化分类结果）
  //   §0.1 硬规则 9：v1 仅占位 null（v1.61 SkillClassifier 在 run 内临时激活，
  //   session 级 activeSkill 由 L1.6 续卡补完）
  activeSkill: string | null;
  // ... 原有字段
}

export interface ProjectKey {
  id: ProjectKeyId;
  workspaceRoot: string;
  profileId: string;
}
```

`ProjectKey` interface 补全 `id` 字段（v1.73 之前只有 `workspaceRoot + profileId`，缺派生 ID）。

### 3. deriveProjectKeyId（`packages/kernel/src/session/project-key.ts` NEW）

```ts
export function normalizeWorkspaceRoot(workspaceRoot: string): string {
  const absolute = path.resolve(workspaceRoot);
  const unified = absolute.replace(/\\/g, '/');
  const trimmed = unified.length > 1 && unified.endsWith('/') ? unified.slice(0, -1) : unified;
  if (process.platform === 'win32') {
    return trimmed.toLowerCase();
  }
  return trimmed;
}

export function deriveProjectKeyId(workspaceRoot: string): ProjectKeyId {
  const normalized = normalizeWorkspaceRoot(workspaceRoot);
  const hex = createHash('sha256').update(normalized, 'utf8').digest('hex');
  return hex.slice(0, 16) as ProjectKeyId;
}
```

**跨平台归一化策略**（与 summary 一致）：

1. `path.resolve()` 消除 `..` / `.` 与相对段
2. 分隔符统一为 `/`（Windows 默认 `\` 会让 `"D:\\a\\b"` 与 `"D:/a/b"` 哈希不一致）
3. Windows 文件系统大小写不敏感 → 全部小写
4. POSIX 区分大小写 → 保留
5. 末尾分隔符剥掉
6. sha256 前 16 hex chars（≈64-bit 熵；碰撞概率 ~10⁻¹⁹ / 1M 项目）

**暴露为 `kernel/src/index.ts` barrel re-export**——CLI / desktop / retrieval 直接消费。

### 4. SessionRepository 类型升级（`packages/storage/src/repos/session-repository.ts`）

```ts
export interface CreateSessionInput {
  id: SessionId;
  workspaceRoot: string;
  projectKey: ProjectKeyId;       // ← brand 升级
  profileId: string;
  budget: Budget;
  parentSessionId?: SessionId | null;
  title?: string;
  activeSkill?: string | null;    // ← L5.3
}

export interface SessionSummary {
  projectKey: ProjectKeyId;       // ← brand 升级
  // ...
}

function rowToSession(row: SessionRow): Session {
  return {
    // ...
    projectKey: asProjectKeyId(row.project_key),  // ← 从 DB 真读
    activeSkill: null,                            // ← L5.3 占位
    // ...
  };
}
```

`storage.project_key` 列（migration 001）已存在；本卡只把 Session interface 字段补齐 + repository 真读真写。

### 5. CLI 端 caller 替换（`packages/cli/src/program.ts:554`）

```ts
// 原: projectKey: 'default',
// 新:
projectKey: deriveProjectKeyId(workspace),
```

CLI `createSession` 写 session 时把 workspaceRoot 哈希化——同 workspace 下两个 run 共享同一 projectKey（vector index 不串台）；不同 workspace 即使历史 session 都用 `'default'` 也能用派生 ID 区分。

### 6. §0.1 硬规则 9 占位：stub Session + activeSkill

- `kernel/src/orchestrator/orchestrator.ts:837`（`makeStubSession`）—— 加 `projectKey: '' as ProjectKeyId, activeSkill: null` 占位（L0.2 stub 阶段不进 SQLite）
- `kernel/src/runtime/bootstrap-runtime.ts:1473`（`makeStubSessionFromInput`）—— 同型占位（L0.2）
- `storage/src/repos/event-store.ts:143`（`foldSessionState` 兜底）—— 同型占位（事件流 fold 不可得 projectKey；caller 用 SQLite 真读覆盖）
- `kernel/src/prompt/prompt-builder.test.ts`（buildSession fixture）—— `asProjectKeyId('p1')` 测试占位
- **L5.3 activeSkill 占位**：本卡 session 级 activeSkill 全为 `null`；v1.61 SkillClassifier 在 run 内临时激活的 activeSkill 不持久化到 Session 表——这是 §0.1 硬规则 9 最小面。L1.6 续卡再补完。

### 7. 全仓 grep 替换 + 测试 fixture 升级

`projectKey` 旧 `'default'` / `'p'` / `'eval'` / `'b02'` 字符串全部升 `asProjectKeyId(...)`：

| 文件 | 命中 |
|---|---|
| `packages/cli/src/program.ts:554` | `'default'` → `deriveProjectKeyId(workspace)` |
| `packages/storage/src/repos/session-repository.test.ts` | 4 处 |
| `packages/storage/src/repos/event-store.test.ts:19` | 1 处 |
| `packages/storage/src/repos/event-store.ts:143` | Session literal |
| `packages/desktop/src/runtime/crash-capture.test.ts:48,123` | 2 处 |
| `packages/tools-builtin/src/shell-tools.test.ts:282` | 1 处 |
| `packages/kernel/src/orchestrator/{orchestrator,integration,prompt-wiring,subagent-manager}.test.ts` | 8 处 |
| `packages/kernel/src/runtime-bootstrap.test.ts:593` | 1 处 |
| `packages/kernel/src/tools/recovery-service-e2e.test.ts` | 6 处 |
| `packages/kernel/src/orchestrator/orchestrator.ts:837` | stub Session |
| `packages/kernel/src/runtime/bootstrap-runtime.ts:1473` | stub Session |
| `packages/kernel/src/prompt/prompt-builder.test.ts:7` | buildSession |
| `eval/src/runner.ts:484` | 1 处 |

总计 24 处 cast 升级 + 3 处 Session literal 占位 + 1 处 caller 替换。

### 8. 测试覆盖（`packages/kernel/src/session/project-key.test.ts` NEW 11 用例）

| 用例 | 覆盖 |
|---|---|
| `normalizeWorkspaceRoot: 绝对路径与相对路径产生相同归一化结果` | path.resolve 兜底 |
| `normalizeWorkspaceRoot: 解析 .. 与 .` | 相对段归一化 |
| `normalizeWorkspaceRoot: 去掉末尾分隔符` | 路径尾 / 归一化 |
| `normalizeWorkspaceRoot: POSIX 保留大小写` | 跨平台差异 |
| `normalizeWorkspaceRoot: Windows 大小写不敏感 + 分隔符统一 /` | 跨平台差异 |
| `deriveProjectKeyId: 稳定` | 同输入 → 同 hash |
| `deriveProjectKeyId: 相对路径与绝对路径产生同 hash` | path.resolve 一致性 |
| `deriveProjectKeyId: hash 长度固定 16 hex chars` | 格式契约 |
| `deriveProjectKeyId: 不同路径 → 不同 hash` | 碰撞避免 |
| `deriveProjectKeyId: Windows 大小写不敏感 → 同 hash` | 跨平台一致 |
| `deriveProjectKeyId: POSIX 大小写敏感 → 不同 hash` | 跨平台差异 |
| `deriveProjectKeyId: 末尾分隔符归一化` | 路径尾 / |
| `deriveProjectKeyId: .. / . 解析后与已归一化路径一致` | 归一化 |
| `deriveProjectKeyId: 空字符串兜底为 cwd` | 边界 |
| `deriveProjectKeyId: 长路径（500 字符）稳定` | 边界 |
| `deriveProjectKeyId: brand 类型返回值是 ProjectKeyId` | 编译 + 运行时 |

**关键测试设计**：用 `Object.defineProperty(process, 'platform', { value: ..., configurable: true })` mock platform 模拟 POSIX 行为——Windows path.resolve 把 `/foo` 解释为盘符根（`D:/foo`），与 POSIX 不兼容；mock 后让 normalizeWorkspaceRoot 在任何 host OS 上都能跑 POSIX 语义断言。

## Consequences

### 正面

- **§34.4.2 Phase 4 P0 余项收口**：L5.2 + L5.3 同步勾选；projectKey 从字符串升品牌类型 + Session 契约补齐
- **workspaceRoot → projectKey 自动派生**：CLI 不再硬编码 `'default'`；同 workspace 下两个 session 共享同一 vector index（不串台）
- **类型层防误用**：plain string 无法直接赋给 `ProjectKeyId`，caller 必须显式 cast 或走 `deriveProjectKeyId()`
- **L5.3 activeSkill 占位**：Session 表字段已就位，L1.6 续卡只需在 run 内临时激活后写入 SQLite（无 schema 变更）
- **§0.5 DoD 全过**：pnpm verify EXIT=0 / biome 0 / typecheck 15 包 0 错 / vitest 158 files / 2283 passed
- **§0.1 硬规则 9 守门**：不改 storage schema（project_key 列已存在）；不改 runtime 装配链；仅补 Session interface + 1 个新 helper

### 限制 / v2 留口

- **不**实现真正的 `WeakMap<sessionHandle, ProjectKey>` 改造（v1 选 module-scope 函数 + 派生 hash 即可）
- **不**做 workspace 改名检测 / FS 事件监听（那是 §34.4.2 Phase 5 / M5-08 续卡的活）
- **不**实现嵌套 workspace dedup（如 `/repo/sub1` 与 `/repo/sub2` 不同 hash，但 `git worktree` 共享同一 upstream）
- **不**做跨 OS 真一致性（Windows `D:\foo` 与 WSL `/mnt/d/foo` 不同 hash——FS 抽象层是 §34.4.2 Phase 5+）
- **不**实现 activeSkill 写入路径（L1.6 续卡补完；本卡 Session 字段只占位 `null`）

### §0.1 硬规则守门

- 1 不偏离 SPEC：§34.4.2 L5.2 + L5.3 卡片预期实现一致（projectKey 来源 + Session 字段契约）
- 4 不引入解释性注释：top-file 5 行注释指明来源（§34.4.2 / PROGRESS §84 / ADR-0066）；stub Session 占位各 1 行
- 5 严格类型：ProjectKeyId brand + asProjectKeyId cast 与 §0 contracts 现有 11 个 ID 类型同型
- 9 不实现 SPEC 外功能：不写 new cli/UI/boot；不接 Anthropic / Gemini；不动 storage schema；不动 runtime 装配
- 10 实证生效：pnpm verify EXIT=0（biome + typecheck + test 三件套）—— 反向实证：Windows path.resolve 把 `/foo` 解释为盘符根（mockPlatform 后才能跑 POSIX 语义测试）

### §3.2 行为偏离登记

**最小**：`Session.projectKey` 新字段是「**派生 + 持久化**」——既有 storage.project_key 列（migration 001）已存 brand-less string；本卡把派生逻辑从 caller 移到 kernel，caller 写入前必须调 `deriveProjectKeyId()`。回读时 `rowToSession()` 用 `asProjectKeyId()` 还原品牌——纯字符串层面完全兼容。

## Verification

### unit + e2e

```
✓ @shanhai/kernel src/session/project-key.test.ts (16 tests) NEW
✓ @shanhai/kernel src/orchestrator/orchestrator.test.ts (24 tests) — 0 回归
✓ @shanhai/kernel src/runtime-bootstrap.test.ts (27 tests) — 0 回归
✓ @shanhai/storage src/repos/event-store.test.ts — 0 回归
✓ @shanhai/storage src/repos/session-repository.test.ts — 0 回归
✓ @shanhai/desktop src/runtime/crash-capture.test.ts — 0 回归
✓ @shanhai/tools-builtin src/shell-tools.test.ts — 0 回归
Test Files  158 passed (158)
     Tests  2283 passed | 20 skipped | 2 todo (2305)
```

### verify 全仓

```
biome ci .    exit 0 / 0 errors / 0 warnings
typecheck     15 workspace 0 错（含新增 eval 包）
check:boundaries  0 违规
ci:guard      ✓
vitest        2283 passed
VERIFY_EXIT   0
```

### 反向实证（§0.1 hard rule 10）

| 反例 | 实证 | 状态 |
|---|---|---|
| 同 workspace 两个 run 串台 | CLI `createSession` 调 `deriveProjectKeyId(workspace)` 后两个 run 共享 hash | ✅ |
| 跨 OS 同目录不同 hash | mockPlatform win32 + test「Windows 大小写不敏感 → 同 hash」 | ✅ |
| Windows path.resolve 把 /foo 解释为盘符根 | mockPlatform + cwd-相对路径隔离盘符 | ✅ |
| 旧 'default' 字符串污染 type 校验 | 24 处 `asProjectKeyId(...)` 强制 brand cast | ✅ |
| Session interface 缺字段导致 fold 不可用 | event-store.ts:143 + orchestrator.ts:837 + bootstrap-runtime.ts:1473 三处 stub Session 加占位 | ✅ |
| 现有 12 包测试 0 回归 | Test Files 158 passed（净 +1 project-key.test.ts） | ✅ |

## Related

- [PROGRESS §34.4.2 L5.2 / L5.3](PROGRESS.md) — Phase 4 P0 余项卡片定义
- [PROGRESS §84](../PROGRESS.md) — v1.74 流水
- [ADR-0065](0065-v1-73-l5-1-writfilereadtracker-lru.md) — L5.1（v1.73）同 Phase 4 P0 档「writeFileReadTracker WeakRef / LRU」前置
- [ADR-0057](0057-m3-01-vector-backend-wiring.md) — M3-01 vector backend 装配（storage.project_key 列来源；本卡真读真写）
- [ADR-0046](0046-m5-09-session-history-management.md) — M5-09 session-history（listSummaries / setArchived / projectKey filter，本卡 SessionSummary.projectKey brand 升级直接收益）
- [ADR-0042](0042-m5-08-runtime-pool-step1.md) — M5-08 RuntimePool（§34.4.2 L5.4 多 session 并行前置；L5.2 的 projectKey 派生是 L5.4 多 session 索引隔离的基础）
- SPEC v1.74 §19 L5.2 + L5.3 卡片首次勾选

## Contract 锁定

- `ProjectKeyId = string & { readonly __brand: 'ProjectKeyId' }`（**新 brand**，与 SessionId / ProviderId 等同型）
- `asProjectKeyId(value: string): ProjectKeyId`（**新 cast**，与 asSessionId 同列）
- `normalizeWorkspaceRoot(workspaceRoot: string): string`（path.resolve + `/` + Windows lower + trim tail）
- `deriveProjectKeyId(workspaceRoot: string): ProjectKeyId`（sha256 前 16 hex chars）
- `Session.projectKey: ProjectKeyId`（**新字段**，从 SQLite project_key 列读）
- `Session.activeSkill: string | null`（**新字段**，v1 占位 null，L1.6 续卡真写）
- `CreateSessionInput.projectKey: ProjectKeyId`（**brand 升级**）
- `SessionSummary.projectKey: ProjectKeyId`（**brand 升级**）
- `ProjectKey.id: ProjectKeyId`（**新字段**，与 workspaceRoot + profileId 并列）

未做（按 §0.1 硬规则 9）：

- activeSkill 写入路径（L1.6 续卡补完；本卡 Session 字段只占位）
- workspace 改名检测 / FS 事件监听（§34.4.2 Phase 5+）
- 嵌套 workspace dedup（如 git worktree）
- 跨 OS 真一致性（FS 抽象层）
- per-session path Set 上限 / WeakMap 改造（§34.4.2 L5.4 装配时再做）
