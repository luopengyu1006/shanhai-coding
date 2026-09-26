# ADR-0015 · Eval runner 迁出 telemetry、进驻顶层 `eval/` 项目；入口守卫统一 `isMainModule()`（QQ-0005(b) 裁决）

- 状态：已采纳
- 日期：2026-09-26
- 关联：`SPEC.md` §0.1 硬规则 10 / §3.1 / §3.2 / §19（`M1-34`/`M2-21`/`M3-20`/`M3-21`）、`docs/QUESTIONS.md` QQ-0005、`scripts/check-boundaries.ts`、`scripts/is-main-module.ts`

## 背景

`telemetry/src/eval/runner.ts` 为跑离线评测直接 `import` 了 `@shanhai/kernel`（`makeNoopSnapshot`）、`@shanhai/providers`（`MockProvider`）、`@shanhai/storage`（`openDb` 等）、`@shanhai/tools-builtin`（`readFileTool`/`writeFileTool`）。而 §3.2 把 telemetry 定位为基础设施层（只可依赖 contracts）且允许 `kernel → telemetry`，故 `telemetry → kernel` 构成**真实循环依赖**。`check:boundaries` 修复入口守卫假绿后如实报出 13 条违规（telemetry 12 条 + `retrieval → providers` 测试文件 1 条），并被棘轮基线锁定，成为 `pnpm verify` 全绿的最后阻塞。

同期发现三处 Node 入口脚本（`check-boundaries.ts` / `ci-guard.ts` / `download-binaries.ts`）的 `import.meta.url` 守卫在 Windows 路径形态下永不匹配，主逻辑从未执行——本项目第三次踩「退出码 0 ≠ 检查生效」（前两次为 ADR-0007、ADR-0011）。

## 备选项

Eval runner 归属：

| 方案 | 评估 |
|---|---|
| 留在 telemetry，放宽其依赖白名单 | 破坏分层，telemetry↔kernel 循环合法化，基础设施层被评测装配污染 |
| 移入 kernel | kernel 已允许依赖 telemetry，但评测是测试基建，进内核职责不纯且加重内核依赖面 |
| **新建顶层 `eval/` workspace 项目** | §3.1 本就规划了 `eval/{datasets,reports}` 目录；评测项目允许依赖任意内部包且不参与分层图；telemetry 回归纯日志/trace/metrics |

`retrieval → providers`（仅 `semantic-indexer.test.ts` 一处，借用 `MockLocalEmbeddingAdapter`）：放宽白名单（破坏同层隔离）vs 测试文件改用本地测试替身（保持 §3.2 严格性）。

## 决策

人类裁决（2026-09-26）：

1. **新建顶层 `eval/` workspace 项目（`@shanhai/eval`）**：`telemetry/src/eval/{runner,memory-fixtures,runner.test}.ts` 以 `git mv` 迁入 `eval/src/`（保留历史）；`pnpm-workspace.yaml` 增补 `'eval'`；根 `vitest.config.ts` 的 `test.projects` 增补 `'eval'`；根 `package.json` 的 `eval` script 改指 `@shanhai/eval`；telemetry 删除 `eval` script 与 barrel 转出，回归 `contracts`-only。
2. **`eval` 的边界规则**：允许依赖装配所需的任意内部包（当前显式声明 contracts / kernel / providers / storage / tools-builtin，`ALLOWED_DEPS.eval` 与 `tsconfig.references`、`package.json.dependencies` 三处一致）；**任何包不得反向依赖 eval**。§3.2 增补对应文字。
3. **`retrieval → providers` 以测试替身消除**：`semantic-indexer.test.ts` 改用本地 `DeterministicEmbeddingDouble`（复刻 Mock 的 FNV-1a → LCG → L2 归一化确定性语义，仅覆盖 `SemanticIndexer` 消费面），`DEFAULT_LOCAL_EMBEDDING_SPEC` 直接取自 contracts。同层禁止互依在 §3.2 显式写明。
4. **棘轮基线清零**：`check-boundaries.test.ts` 的 `KNOWN_VIOLATIONS` 置空，恢复「任何违规立即失败」的零基线语义。
5. **入口守卫升级为 §0.1 硬规则 10 子条款**：所有 Node 入口脚本的 `import.meta.url` 守卫必须走统一的 `scripts/is-main-module.ts` 的 `isMainModule()`（内部用 `pathToFileURL` 语义），禁止就地拼 `file://` 字符串；且必须有覆盖 Windows 路径形态的单测。

## 后果

- 正面：`pnpm check:boundaries` 实测 EXIT=0（13 → 0），`pnpm verify` 的 boundaries 步不再阻塞；分层图恢复严格（同层零互依）；telemetry 依赖面收敛回 contracts；入口守卫缺陷类型被制度性防住。
- 负面：workspace 项目数 13 → 14，`eval` 不在 `packages/*` 下，根 `build` script 的过滤器（`./packages/**`）不覆盖 eval（评测项目不需要进产品构建，属预期）；§19 中 M1-34/M2-21/M3-20/M3-21 四张卡的「· telemetry ·」包标注成为历史记录，载体已迁移（按 ADR-0014 不重写历史，以 §19 前言脚注说明）。
- 约束：未来向 eval 添加依赖时，`ALLOWED_DEPS.eval`、`eval/tsconfig.json references`、`eval/package.json dependencies` 三处必须同步（`check-boundaries` 会分别校验）；任何新入口脚本必须复用 `isMainModule()`。
