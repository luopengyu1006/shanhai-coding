# scripts/codemods/ — 一次性 codemod 脚本（§P1-E）

本目录存放"已经执行过"的一次性代码改造脚本。保留它们是出于：

1. **可审计**：后续 reviewer 可以看 git history + 对照 codemod 知道当年是怎么拆出来的。
2. **可重放**：如果需要 reset 到 A.4 之前的状态再重新跑，命令在文件头注释里。
3. **不会自动重跑**：所有 codemod 都已经执行过；不应被任何 CI / hook / lint 触发。

## 当前文件

| 文件 | 状态 | 用途 |
|---|---|---|
| [`split-layout.mjs`](./split-layout.mjs) | A.4 已执行 | 把 `apps/renderer/src/app/layout.tsx` 按 export 块拆到 `src/components/` 子目录 |
| [`split-styles.mjs`](./split-styles.mjs) | A.4 已执行 | 把 `apps/renderer/src/styles.css` 按字节 offset 切分为多个子文件 |

## §0.1 硬规则 9：loud-fail 保护

- 所有 codemod 文件头都有"一次性"的明确注释 + `biome-ignore lint/complexity/noExcessiveCognitiveComplexity`（因为它们是短脚本，加抽象不划算）
- 如果未来需要新增 codemod，请：
  1. 文件头加 `§P1-E codemod` 注释
  2. 用 git mv（不要 `cp` 留旧文件）
  3. 在本 README 加一行
  4. 不引入 `git mv` 之外的依赖（保持单文件可独立运行）
