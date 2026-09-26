# ADR-0017 · §11.5 采纳 `SnapshotPort` 宽版与 `ShadowGit` 参数化签名（QQ-0008 裁决：回写规格采纳现状）

- 状态：已采纳
- 日期：2026-09-26
- 关联：`SPEC.md` §11.5 / §19（`M5-01`/`M5-03`/`M5-04`）、`docs/QUESTIONS.md` QQ-0008、`packages/contracts/src/types/snapshot.ts`

## 背景

两处实现与规格的漂移（§21.4 必须消除的不一致）：

1. **`SnapshotPort`**：§11.5 规范定义是窄版四成员（`backend`/`isReady`/`capture`/`restore`）；contracts 现版本多出 `list(workspaceRoot, limit?)` 与 `diff(from, to, workspaceRoot)`（注释标注为 M5-04 `checkpoint_list` / `checkpoint_diff` 工具所需）。FIX-08 为消除 kernel 内嵌窄版双定义，已把 contracts 宽版确立为唯一权威定义（kernel `tool-pipeline.ts` 仅转发）。
2. **`ShadowGit`**：contracts 现版本相对 §11.5 规范块，为 `diff`/`restore`/`gc` 全部追加了 `workspaceRoot` 参数，且 `snapshot()` 返回完整 `Checkpoint` 而非 `CheckpointId`——与快照库按 `<userData>/shadow-git/<projectKey>/` 隔离的存储布局一致。

宽版在两个后端上都**非纯占位**：`FileBackupSnapshot.list()` 是真实实现（扫描 `_manifest.json`）、`diff()` 是显式降级实现；FIX-08~FIX-15 期间 guard 84/84、kernel 全绿的测试均基于宽版。

## 备选项

| 方案 | 评估 |
|---|---|
| (a) 回写 SPEC 采纳现状 | 规格与实现、测试基线三方一致；M5-04 验收（快照时间线 UI + diff 预览）本就需要查询面；改动为零行代码 |
| (b) 改回窄版 + 另立 `CheckpointQueryPort` | 接口隔离更纯粹（写工具不背查询面、`DisabledSnapshotPort` 少两个空方法），但需重构 contracts/guard/kernel/desktop 四包的实现与装配链，且 M5-04 仍要另立端口 |

## 决策

人类裁决采 **(a)**（2026-09-26）：

1. §11.5 的 `SnapshotPort` 规范块替换为 contracts 现版本（含 `list`/`diff`，`backend` 用 `SnapshotBackend` 别名）。
2. §11.5 的 `ShadowGit` 规范块替换为 contracts 现版本（`diff`/`restore`/`gc` 含 `workspaceRoot` 参数，`snapshot()` 返回 `Checkpoint`）。
3. 与 QQ-0003（ADR-0014）、vitest.workspace 漂移（PROGRESS §12.5 第 3 条）合并为**同一批 SPEC 回写**（v1.9），一次递增版本号，减少抖动。

## 后果

- 正面：§21.4 不一致消除；M5-01/M5-03/M5-04 的设计基线与代码、测试三方对齐；`workspaceRoot` 参数化使多项目快照隔离在接口层面显式化。
- 负面：写操作工具依赖的端口面变宽（多两个查询成员），`DisabledSnapshotPort` 需携带空 `list`/`diff`（现实现返回空数组，语义为「无后端则无可查」，可接受）。
- 约束：`SnapshotPort` 的唯一权威定义在 `packages/contracts/src/types/snapshot.ts`；SPEC §11.5 代码块是其规范镜像，任何一侧修改必须同步另一侧并在 §21.4 记行。若未来查询面继续膨胀（如时间线分页、按 reason 过滤），届时再评估拆出 `CheckpointQueryPort`（本 ADR 不阻止后续新增 ADR 推翻）。
