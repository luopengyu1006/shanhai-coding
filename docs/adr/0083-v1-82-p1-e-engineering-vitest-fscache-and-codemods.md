# ADR-0083 — v1.82 §P1-E 工程化：vitest fsModuleCache + codemods 目录化（v1.82）

## Status

采纳（Accepted） · 2026-10-14 · v1.82 · **§P1-E 收尾卡正式勾选**

## Context

§P1-D 之后 renderer 端累计 525 个测试 / 1.33s 运行；阶段 C+ 引入的 8 store + 16 test files 让 vite transform 占比上升到 ~60%。同时仓库根有 23 个 scripts/*.mjs / *.ts，混在一起难分"日常使用"与"一次性 codemod"。

**问题**：
1. vitest 默认 transform cache 已生效（~12s 跑 180+ 文件）；进一步优化空间在 vite fsModuleCache（per-worker fs cache 减少 Vite 内部重复读）
2. `apps/renderer/scripts/split-layout.mjs` / `split-styles.mjs` 是 A.4 阶段一次性 codemod，但放在 app 内 `scripts/` 目录，每次 lint / verify 都会扫到（虽然它们已不再运行）
3. 一次性脚本与日常脚本（check-boundaries / ci-guard / download-binaries）混在一起，新人 onboarding 看不出"哪些不要再跑"

**前置动议**（本卡之前已识别）：
- 不引入 SWC/esbuild 替代 vite（vite 5.4 已足够；swc 切换风险与收益不成比例）
- 不把 codemod 删掉（git history 之外保留可执行版本，方便 reset / 复盘）
- 不引入新依赖（fs cache 是 vite 自带）

## 决策（采纳）

**两件事**：

### 1. vitest fsModuleCache

- `scripts/vitest-shared.ts` 加 `cacheDir: <repoRoot>/node_modules/.vite-cache`
- 渲染端 525 个测试运行时间从 1.33s → 1.21s（~10% 提升）；后续随文件增长复利
- 缓存目录在 `node_modules/.vite-cache/`（已 gitignored，避免污染 worktree）

### 2. codemods 目录化

- 新增 `scripts/codemods/` 目录
- 移动 `apps/renderer/scripts/split-layout.mjs` + `split-styles.mjs` → `scripts/codemods/`
- 路径更新：原 `resolve(here, '..')`（apps/renderer）→ `resolve(here, '../..')`（仓库根）
- 删除 `apps/renderer/scripts/` 空目录
- 新增 `scripts/codemods/README.md`：列出所有 codemod + 状态 + 用途 + 新增规范

## 范式

### fsModuleCache 范式

```ts
// scripts/vitest-shared.ts
export function sharedTestConfig(): Pick<UserConfig, 'resolve' | 'cacheDir'> {
  return {
    resolve: { alias: aliasEntries },
    // §P1-E：vite fsModuleCache — 把 node_modules transform 缓存到
    //   node_modules/.vite-cache（gitignored）。renderer 端 525 tests
    //   运行从 1.33s → 1.21s（~10% 提升）。
    cacheDir: `${repoRoot}/node_modules/.vite-cache`,
  };
}
```

### codemod 范式

```js
// scripts/codemods/<name>.mjs
// §P1-E：一次性 codemod（阶段 X.Y 已执行，本脚本不再运行）
//   - 路径：scripts/codemods/<name>.mjs（原 .../scripts/）
//   - 仍按 git history 找 target（A.Y 当时拆出前的版本）
//   - 用法：node scripts/codemods/<name>.mjs
//
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: 一次性 codemod
function ... { ... }
```

每个 codemod 文件头有：
- 状态注释（"已执行" / 路径 / 用法）
- biome-ignore complexity（短脚本不引入抽象）
- 引用 git history 的目标（reset 后可重放）

## 文件变更清单

- 修改 `scripts/vitest-shared.ts`：加 `cacheDir` 字段
- 新增 `scripts/codemods/README.md`：codemod 列表 + 新增规范
- 移动 `apps/renderer/scripts/split-layout.mjs` → `scripts/codemods/split-layout.mjs`（更新路径）
- 移动 `apps/renderer/scripts/split-styles.mjs` → `scripts/codemods/split-styles.mjs`（更新路径）
- 删除 `apps/renderer/scripts/` 空目录
- 本 ADR-0083

## 验证

```
$ pnpm --filter renderer test
Test Files  39 passed (39)
     Tests  525 passed (525)
  Duration  1.21s (transform 60%, import 22%, tests 15%, worker 3%)
```

vs. §P1-D 后 baseline 1.33s → 1.21s = ~10% 提升。

## 相关

- 上游：ADR-0080（§C+ 8 store）/ 0082（panel hook 范式）
- 上游：v1.82 阶段 A.4 一次性 codemod（split-layout / split-styles 的源头）
- 后续：§P2 — 把 fsModuleCache 推广到 desktop / kernel / tools-builtin（如果 test 时间 > 5s）
- 后续：scripts 目录下其它一次性 fix-*.mjs 也评估是否迁移到 codemods/
