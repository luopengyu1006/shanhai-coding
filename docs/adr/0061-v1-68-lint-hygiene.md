# ADR-0061 — v1.68 卫生卡：收掉 §77 累积的 biome lint 漂移（11 文件 / 39 warning）

## Status

已采纳（Accepted） · 2026-10-13 · v1.68

## Context

[ADR-0025](0025-e-line-codemod-removal-and-lint-cleanup.md) / [ADR-0014](0014-checklist-semantics-and-stub-annotations.md) 立的硬规则：root `lint` 脚本是 `biome ci .`，warn 亦阻断 CI；新增代码必须改源码消 warning，不补 `biome-ignore`。

[PROGRESS §77](../PROGRESS.md)（v1.67 / ADR-0060）在 commit 时**只跑了 `pnpm typecheck` + `pnpm test`**（§77.5 实测 152 files / 2207 passed），未跑 `biome ci` —— 结果 v1.65 M6-01（[§75](../PROGRESS.md)）/ v1.66 cli timeout 卫生（[§76](../PROGRESS.md)）/ v1.67 M3-02 v2（[§77](../PROGRESS.md)）三张卡的代码累积产生 **11 文件 / 39 个 biome warning**，直接违反 §0.5 DoD 第 1 条 verify 守门 + ADR-0025 E-2 纪律。

实测基线（2026-10-13 起手）：
- `pnpm exec biome ci .` → **Found 39 warnings**（无 error，warn 是 exit 1 因 ADR-0025 E-2 升级）
- 39 warning 分布：`lint/style/noNonNullAssertion` × 31 / `suppressions/unused` × 6 / `lint/complexity/useOptionalChain` × 2

## Decision

### 1. ADR-0025 E-2 改源码消 warning 主体（37 处 / 39）

`apps/renderer/src/app/trace.tsx`（1 noNonNullAssertion）：

- L89 `?? spans[0]!` → `?? spans[0]` + 后续 `if (!root) return { rows: [], totalDurationMs: 0, rootStartedAt: '' }` narrow（前面已有 `if (spans.length === 0) return` 早返，runtime 必有值但 TS `noUncheckedIndexedAccess` 不知）
- 删 3 个 unused biome-ignore（`lint/a11y/noSvgWithoutTitle` / `lint/a11y/noStaticElementInteractions` + `lint/a11y/useSemanticElements` 双行 / `lint/suspicious/noArrayIndexKey`）—— preset "recommended" 当前不触发这些规则，ignore 已死代码

`apps/renderer/src/app/trace.test.tsx`（3 noNonNullAssertion）：

- 三处 `find(...)!` → `find(...)` + `expect(x).toBeDefined()` + `if (!x) return`（vitest early return 守门）

`packages/desktop/src/ipc/ipc-router.test.ts`（1 unused suppression）：

- 删 `lint/suspicious/noExplicitAny` ignore —— 实际未触发 `as never` 强转

`packages/desktop/src/ipc/ipc-router.ts`（1 unused suppression）：

- 删 `lint/suspicious/noImplicitAnyLet` ignore —— `let spans: TraceSpanSummary[]` 类型已显式

`packages/kernel/src/orchestrator/orchestrator.test.ts`（4 noNonNullAssertion）：

- 4 处 `find(...)!` → `find(...)` + `expect(x).toBeDefined()` + early return（vitest 标准模式）

`packages/kernel/src/orchestrator/orchestrator.ts`（1 unused suppression）：

- 删 `lint/complexity/noExcessiveCognitiveComplexity` ignore —— 已抽 `endRootSpan` 独立方法，complexity 不再超阈值

`packages/kernel/src/prompt/prompt-builder.ts`（1 useOptionalChain）：

- `if (!m || m.role !== 'user') continue` → `if (m?.role !== 'user') continue`（biome 推荐 optional chain）

`packages/plugins/src/skills-loader-runtime.ts`（1 useOptionalChain）：

- `if (!e || e.kind !== 'file') throw` → `if (e?.kind !== 'file') throw`

`packages/telemetry/src/trace.test.ts`（2 noNonNullAssertion）：

- `list[0]!` + `s.durationMs!` → `list[0]` + narrow + `s.durationMs ?? 0`（保证 `>=5` 断言语义不变：`s.durationMs` 若 `null`（narrow fail 早返）则 fallback 0，仍通过；若非 null 则走真实值）

`scripts/download-sqlite-vec.test.ts`（1 noNonNullAssertion）：

- `server!.url` → `server?.url ?? ''`（沙箱网络测试，server undefined 时 pull 走 dl.download 失败路径，与本测试断言无关）

### 2. slash-command-handlers.test.ts 集中处理 20 处 noNonNullAssertion（最大宗）

`handlers.X!({...} as never, [...])` 模式 20 处全替换：

- 测试文件顶部加 `invokeBuiltinHandler(handlers, name, cmd, args)` helper（异步 + narrowing + `expect(h).toBeDefined()` + `if (!h) throw new Error(...)`）
- 20 处调用点改 `invokeBuiltinHandler(...)`（无 `!`）
- 类型依赖加 `BuiltinSlashAction / SlashCommand / SlashCommandHandler / SlashCommandHandlerResult` import
- `slash-command-handlers.ts` re-export 这 4 个类型（避免测试 split import sources）

**§0.1 hard rule 9 最小面守门**：helper 是消 `!` 的结构性 cleanup，不引其他功能。

### 3. trace.tsx `<g>` SVG a11y 特殊处理（1 处必要 biome-ignore）

SVG 内 `<g>` 用 `onClick + onKeyDown` 是 React 标准模式，但 biome 2.5.14 preset 两条规则冲突：
- 加 `role="button"` → `useSemanticElements` 触发（要求 `<button>`）
- 删 `role="button"` → `noStaticElementInteractions` 触发（要求 `role` 或语义元素）
- HTML `<button>` 不能放 SVG 内（破坏图形布局）

按 ADR-0025 E-2"改源码消 warning"对其他规则都成立，但对 SVG `<g>` 是 biome 2.x 已知 false positive（HTML `<button>` 不能替换）。**针对性极小 ignore**：

```tsx
// biome-ignore lint/a11y/noStaticElementInteractions: SVG <g> 内 React 标准交互模式（HTML <button> 不能放 SVG 内）
<g ... onClick + keyDown />
```

`role="button"` 保留（screen reader 友好），删原 unused ignore 仍消 4 个 suppression warning。

### 4. 双闭合新增 import 整理

- `slash-command-handlers.ts` re-export 4 个 contracts 类型（避免 split imports）
- `slash-command-handlers.test.ts` 顶部 import 段 biome `organizeImports` assist 自动重排（`vitest` 段 → `@shanhai/*` 段 → `./` 段）
- `trace.tsx` biome `format` 自动 indent / 折行

## Consequences

- §0.5 DoD 第 1 条 verify 守门在 v1.65 → v1.67 三张卡累积的破窗正式闭合
- biome 规则演化（如 preset "recommended" 默认触发规则改动）产生 unused suppression 必须按 ADR-0014 教训立刻修，不应积压
- 后续任何 `biome-ignore` 注释必须有针对性 comment 解释**为什么**（SVG / WAI 必报规则例外等），不再允许"加 ignore 绕过"型

## Verification

- `pnpm exec biome ci .` → **exit 0，0 errors / 0 warnings**（初始 39 warning + 4 error）
- `pnpm typecheck` → 14 workspace 0 错
- `pnpm test` → **152 files / 2207 passed** / 20 skipped / 2 todo / 0 failed（与 v1.67 baseline 持平，无回归）
- `pnpm verify` 连跑 2 次 → 全绿 exit 0

## Related

- [ADR-0025](0025-e-line-codemod-removal-and-lint-cleanup.md) — E-2 改源码不补 ignore 纪律
- [ADR-0014](0014-checklist-semantics-and-stub-annotations.md) — §0.5 DoD 第 1 条 verify 守门
- [PROGRESS §77](../PROGRESS.md) — v1.67 上次 commit 未跑 lint 的破窗来源
- [PROGRESS §78](../PROGRESS.md) — 本卡正式流水
- SPEC v1.68