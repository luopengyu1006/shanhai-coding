# ADR-0041 · §19 M5-07 SPEC §19 勾选漏掉同步收口（v1.43 已落地 / v1.49 SPEC 收口）

- 状态：采纳（2026-10-11）
- 触发方：🟢 第一波推 M5-06 → M5-07 路径中，发现 M5-07 卡片漏勾选（QQ-0003 教训三次命中累积）
- 关联卡：`M5-07`（§19 / §10.4 规则 1）
- 受影响章节：[SPEC §19 M5-07](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md#L4507) / [§10.4 规则 1](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md)

## 1. 背景

v1.43 / §50（commit `35fef66`）已完整落地：
- `packages/storage/src/repos/session-lock-repository.ts` — `session_lock` 表（session_id PK / owner_pid / acquired_at / heartbeat_at）+ `acquire(heartbeatSec)` 返 ESUC 错误（pid 已被占用）+ `heartbeat(sec)` 自动检测过期 + `release()`
- `packages/storage/src/repos/session-lock-repository.test.ts` 17 用例全绿

但 commit `35fef66` 后只更新了 PROGRESS §50，**漏勾 SPEC §19 M5-07 卡片**。这是 QQ-0003 / ADR-0014 教训的**第三次**命中（前两次：M5-06 v1.48 / ADR-0040、M5-04 v1.46 / ADR-0022 雏形）。

承接 v1.48 §58 「QQ-0003 教训显式登记」后，本 ADR 把该教训的累积形态明确：

## 2. QQ-0003 教训累积记录

| 卡 | commit | SPEC 同步 | ADR | 状态 |
|---|---|---|---|---|
| M5-04 Runtime wiring | `f1bcc8b` v1.38 | 同步 | ADR-0022 | ✅ |
| M5-06 崩溃现场 + 自动重启 | `4dd09ee` v1.43 | **漏勾**（v1.48 收口） | ADR-0040 | ✅ 已修复 |
| M5-07 session_lock | `35fef66` v1.43 | **漏勾**（v1.49 收口） | ADR-0041（本 ADR） | ✅ 本次修复 |

**结论**：v1.49 后 QQ-0003 教训在 M5 章节已**全部收口**。剩余 v1.50+ 若再有同类漏勾，按本 ADR 模式处理。

## 3. 决策

按 ADR-0001 + ADR-0014 流程，**纯 SPEC 同步收口，不动代码**（commit `35fef66` 已实现 + 17 用例全绿）：

1. SPEC §19 M5-07 `[ ]` → `[x]` + 卡级 v1.49 注记
2. SPEC §21.4 v1.49 变更行
3. PROGRESS §59 流水登记
4. docs/adr/0041-m5-07-spec-sync.md（本 ADR）
5. PROGRESS §20.2 ADR-0041 索引行
6. git commit 提交（纯文档 + ADR）

## 4. §19 勾选进度（v1.49 收口后）

| 里程碑 | 总数 | 已勾选 |
|---|---|---|
| M0 / M1 / M2 | 76 + 8 | 76 + 8 |
| M3 记忆+语义 | 21 + 6 | 17 + 5 |
| M4 扩展+视觉 | 20 + 7 | 3 + 0 |
| **M5 沙箱+调度** | 22 + 7 | **18 + 5** ⬆️（M5-07 同步收口） |
| M6 打包+打磨 | 16 + 6 | 0 + 0 |

🟢 第一波 5 张卡：**4/5 已落地**（M5-10 / M5-12 / M5-06 / M5-07；剩 M5-08）。

## 5. 落地证据

```text
$ pnpm -F @shanhai/storage exec vitest run src/repos/session-lock-repository.test.ts
  ✓ src/repos/session-lock-repository.test.ts (17 tests) 56ms
  Test Files  1 passed (1)
       Tests  17 passed (17)

$ pnpm verify
  ✓ biome ci .                                    0 errors / 0 warnings
  ✓ check:boundaries                               EXIT=0
  ✓ ci:guard                                       EXIT=0
  ✓ typecheck (14 workspace)                       EXIT=0
  ✓ vitest run
    Test Files  134 passed (134)
         Tests  1874 passed | 5 skipped | 2 todo (1881)
                                              EXIT=0
```

## 6. 与既有 ADR 的关系

- 承接 [ADR-0040](file:///d:/Agent/deerflow-local-code/codeL/docs/adr/0040-m5-06-spec-sync.md) M5-06 SPEC 同步收口：QQ-0003 教训二次命中模式
- 承接 [ADR-0014](file:///d:/Agent/deerflow-local-code/codeL/docs/adr/0014-checklist-semantics-and-stub-annotations.md) §19 勾选口径：保留历史勾选 + 实际接真后勾选
- 承接 [ADR-0022](file:///d:/Agent/deerflow-local-code/codeL/docs/adr/0022-rg-adapter-runtime-assembly.md) M5-04 Runtime wiring：QQ-0003 教训首次命中（已同步收口）

## 7. 下一步

🟢 第一波最后一张：`M5-08` 多会话并行（Runtime 进程池，上限可配）+ 会话切换保持各自流式状态。这是第一波中**唯一真正未开工**的卡（依赖 desktop utilityProcess + renderer 会话切换 UI；commit 链路无对应实现）。预计需：
- desktop 包 utilityProcess 真正落地（§2.2 进程隔离）
- renderer SessionList UI 增强
- 测试 4 会话并行不串流

🟡 第二波（M6 桌面打包）依赖 🟢 第一波完成。