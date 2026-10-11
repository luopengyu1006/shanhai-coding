# ADR-0040 · §19 M5-06 SPEC §19 勾选漏掉同步（v1.43 已落地 / v1.48 SPEC 收口）

- 状态：采纳（2026-10-11）
- 触发方：🟢 第一波推 M5-10 → M5-12 路径中，发现 M5-06 卡片漏勾选（QQ-0003 教训触发）
- 关联卡：`M5-06`（§19 / §10.4 规则 3 / §47 强杀恢复）
- 受影响章节：[SPEC §19 M5-06](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md#L4506) / [§47](file:///d:/Agent/deerflow-local-code/codeL/docs/PROGRESS.md) / [§51](file:///d:/Agent/deerflow-local-code/codeL/docs/PROGRESS.md)

## 1. 背景

v1.43 / §51（commit `4dd09ee`）已完整落地：
- `packages/desktop/src/runtime/crash-capture.ts` + `crash-watcher.ts` —— CrashWatcher 接 process.uncaughtException / unhandledRejection → 写 `<dataDir>/crashes/crash-<ts>.json` → 连续 count++ → 达 `MAX_CRASH_STRIKES=3` 拒重启 + emit 'stop' / 'recovered'
- `packages/desktop/src/main/main.ts:130-148` —— bootstrapRuntime 后 attach CrashWatcher + markColdStartSucceeded + onBeforeRestart='restart'
- 25 用例全绿（`crash-watcher.test.ts` 13 + `crash-capture.test.ts` 12）

但 commit `4dd09ee` 后只更新了 PROGRESS §51，**漏勾 SPEC §19 M5-06 卡片**。这是 QQ-0003 / ADR-0014 教训的反复出现：「commit 与 SPEC 不同步」。

承接 v1.47 §57 🟢 第一波顺序推进时，PROGRESS §57.7 §M5-06 列为「下一步」候选，但实际 §M5-06 代码早已落地 —— 本卡纯做 SPEC 同步收口（QQ-0003 教训的第二次命中）。

## 2. 决策

### 2.1 §19 M5-06 卡片勾选（QQ-0003 同步收口）

`[ ]` → `[x]`，加 v1.48 卡级注记（按 v1.46 / v1.47 同型）。

注记完整记录 v1.43 落地内容 + 25 用例证据 + CLI daemon 端的边界（详见 §2.2）。

### 2.2 CLI daemon 端不做 3 次上限重启

承接 v1.47 §M5-12（[PROGRESS §57](file:///d:/Agent/deerflow-local-code/codeL/docs/PROGRESS.md)）daemon 端：daemon 进程在 `runDaemon` 中已挂 `uncaughtException` + `unhandledRejection` 兜底（删 state file + exit(1)），但**不做**自动重启（onBeforeRestart 不接 `restart`）。

理由：
- **CLI 是 headless，无 UI 弹窗告知用户「3 次崩溃」**——desktop 端有 renderer 接收 `runtime.crash_limit_reached` IPC 弹提示；CLI 端无人值守，自动重启会让用户根本不知道 daemon 死了
- **无限重启循环风险** —— daemon 进程若每次崩溃都自动重启，crash count 不会归零（CrashWatcher 的 `markColdStartSucceeded` 不会被任何代码调），下次必再触发崩溃 → 资源浪费
- **CLI 是 app 层 + CrashWatcher 在 desktop 包**（§3.2 不允许 CLI → desktop）—— 让 CLI daemon 端复用 desktop 的 CrashWatcher 需要把 CrashWatcher 提到 kernel 包（新增 ADR 范围）或单独写一份精简版（增加维护成本）
- **生产环境惯例** —— headless daemon 通常由 systemd / pm2 / k8s 守护（用户级），应用层不做应用内自愈循环

结论：CLI daemon 端保持「uncaughtException 兜底 + exit(1)」语义，让 M5-12 user 手动重启（或生产环境由 systemd 守护）。如未来需要 headless daemon 自愈，可单独开 ADR 把 CrashWatcher 提到 kernel 包。

### 2.3 范围严格守 §0.1 硬规则 9

本卡 **不改代码**（commit `4dd09ee` 已实现 + 25 用例全绿），只做：
1. SPEC.md §19 M5-06 `[ ]` → `[x]` + 卡级注记
2. SPEC.md §21.4 v1.48 变更行（按 ADR-0014 纪律）
3. PROGRESS.md §58 流水登记
4. docs/adr/0040-m5-06-spec-sync.md 本 ADR
5. PROGRESS.md §20.2 ADR-0040 索引行
6. git commit 提交（纯文档 + ADR）

不动代码的原因：commit `4dd09ee` + PROGRESS §51 已落地；若改代码反而引入回归风险（QQ-0003 同步纪律是双向的：「SPEC 与 commit 不同步」需要补勾选，不需要重写实现）。

## 3. 影响

### 3.1 §0.5 DoD 收口

- §0.5 DoD 第 1 条 `pnpm verify` 全绿：✅ v1.43 起即全绿（commit `4dd09ee` + 后续 v1.46/v1.47 持续维护）
- §0.5 DoD 第 2 条 deliverable 真能用：✅ desktop main 端 CrashWatcher 真接（25 用例 + IPC 推 renderer）
- §0.5 DoD 第 3 条 §19 卡片全部勾选：v1.48 收口后 **5 张未勾**（M3-01 / M3-03 / M5-08 / M5-09 / M5-11）+ UI 族（M5-16/17/18）+ M5-20 + 整个 M6 16 张

### 3.2 §19 勾选进度（v1.48 收口后）

| 里程碑 | 总数 | 已勾选 |
|---|---|---|
| M0 / M1 / M2 | 76 + 8 | 76 + 8 |
| M3 记忆+语义 | 21 + 6 | 17 + 5 |
| M4 扩展+视觉 | 20 + 7 | 3 + 0 |
| **M5 沙箱+调度** | 22 + 7 | **17 + 5** ⬆️（M5-06 同步收口） |
| M6 打包+打磨 | 16 + 6 | 0 + 0 |

## 4. 风险与缓解

| 风险 | 缓解 |
|---|---|
| CLI daemon 进程无人值守时崩溃导致 cron 中断 | §M5-12 PROGRESS §57 文档明确：生产环境由 systemd/pm2 守护；用户级 restart 命令由 `shanhai daemon start` 提供 |
| QQ-0003 教训反复出现（commit 与 SPEC 不同步） | 本卡是「QQ-0003 第二次命中」的显式登记：ADR-0014 v1.9 纪律要求新工作一律以「全绿 DoD」执行，但历史 commit 不回头补勾选；本 ADR 登记这一类同步收口的标准做法 |

## 5. 落地证据

```text
$ pnpm -F @shanhai/desktop exec vitest run src/runtime/crash-capture.test.ts src/runtime/crash-watcher.test.ts
  ✓ src/runtime/crash-watcher.test.ts (13 tests) 220ms
  ✓ src/runtime/crash-capture.test.ts (12 tests) 262ms
  Test Files  2 passed (2)
       Tests  25 passed (25)

$ git log --oneline 4dd09ee
4dd09ee feat(desktop): §19 M5-06 崩溃现场捕获 + 自动重启（3 次上限）— §51
```

## 6. 与既有 ADR 的关系

- **QQ-0003 / ADR-0014**（[ADR-0014](file:///d:/Agent/deerflow-local-code/codeL/docs/adr/0014-checklist-semantics-and-stub-annotations.md) §19 勾选口径）：本 ADR 是其教训的第二次显式应用（第一次是 v1.33 M3-04 §19 验收回退）
- 承接 [ADR-0032](file:///d:/Agent/deerflow-local-code/codeL/docs/adr/0032-i-line-headless-approval-yolo-and-multi-round-e2e.md) I-2：v1.41 M5-13 CLI 真端到端跑通已落地，v1.43 M5-06 补崩溃保护
- 承接 [ADR-0039](file:///d:/Agent/deerflow-local-code/codeL/docs/adr/0039-m5-12-shanhai-daemon.md) M5-12：daemon 端与 M5-06 desktop 端的边界明确（CLI 不做无限重启循环）

## 7. 下一步

🟢 第一波还剩 **2 张卡**：
- **`M5-07` session_lock 会话级互斥 + 心跳 + 过期锁清理**（v1.43 已 commit 但 SPEC 未勾选——同一 QQ-0003 模式需要类似同步收口）
- **`M5-08` 多会话并行（Runtime 进程池，上限可配）**（未开工，需要 desktop utilityProcess 真正落地 + renderer 会话切换 UI）

🟡 第二波（M6 桌面打包）5 张卡仍未开工——依赖 🟢 第一波完成（特别是 M5-08 utilityProcess + 后续 electron-builder 配置）。
