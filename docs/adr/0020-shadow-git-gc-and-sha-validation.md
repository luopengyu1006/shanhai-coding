# ADR-0020 · ShadowGit `gc()` 真实现 + `shaFromId` 校验强化（QQ-0006 谱系 · B-03）

- 状态：已采纳
- 日期：2026-09-28
- 关联：`SPEC.md` §11.5 / §19（`M5-01`）、`docs/QUESTIONS.md` QQ-0006、`docs/PROGRESS.md` 快照 §4、`packages/contracts/src/types/snapshot.ts`、`packages/guard/src/shadow-git.ts`

## 背景

审计快照 §4 第 6 行指出：

```ts
async gc(workspaceRoot: string, keepDays: number, keepMax: number): Promise<number> {
  // 真实 GC 需要 ref expire + prune；占位实现只统计
  return stale.length;
}
```

`ShadowGit.gc()` 表面返回 stale 数量，但**从未真正清理**——reflog 中的过期条目继续累积、`git gc --prune=now` 永不触发。后果：
- `~/.shanhai/shadow-git/` 目录只增不减，长期使用磁盘膨胀
- §11.5 默认 keepDays=7 / keepMax=50 的承诺从未被执行
- `shaFromId` 也只是个 `replace(/^ckp_/, '')`，无 hex 校验，恶意/笔误 id 可越权 diff/restore

## 备选项

| 方案 | 评估 |
|---|---|
| (a) `GitExecutor.gc` 语义升级为 `{expiredShas}` 返回值；ShellGitExecutor 跑 `git reflog expire` + `git gc --prune=now`；ShadowGit.gc 计算 stale → 喂给 gitExec → 返回实际清理数（推荐） | 闭环、单测可纯 mock、真实路径二选一都能落地 |
| (b) ShadowGit 直接 spawn git CLI，跳过 GitExecutor 抽象层 | 破 §3.2 DI、单测难度爆炸、与既有 init/add/commit/log/diff/checkout/branch 路径分叉 |
| (c) 砍掉 keepMax 维度，只按 keepDays 清 | 偏离 §11.5 既有契约；M5-04 时间线 UI 期望按「最近 50 个」展示 |

## 决策

人类裁决（2026-09-28）：**采 (a)**。

1. **`GitExecutor.gc(cwd, olderThan)` 语义升级**：
   - 旧：`Promise<string[]>`（「早于 olderThan 的 commit SHA」）
   - 新：`Promise<{ expiredShas: string[] }>`（语义保持但带命名空间），与 ADR-0017 双侧同步纪律一致
   - 唯一权威定义在 [snapshot.ts](file:///d:/Agent/deerflow-local-code/codeL/packages/contracts/src/types/snapshot.ts)
2. **`ShellGitExecutor.gc` 真实现**：三步真清理：
   - `git reflog expire --all --expire=<iso>` —— 把 reflog 中早于 cutoff 的标记为过期
   - `git rev-list --max-age=<iso>` —— 直接列出所有早于 cutoff 的 commit SHA（**bare repo 双保险**：bare repo 无 reflog 时也不漏对象）
   - `git gc --prune=now --quiet` —— 物理删除不可达对象
   - 错误处理：reflog 失败若仅 `no reflogs exist`（bare repo 正常）→ 静默继续；其他失败 → 抛 `Error`；gc 失败 → 抛 `Error`
3. **`ShadowGit.gc` 真实清理**：保留 `keepMax`（数量）+ `keepDays`（时间）双维度，采用 **OR 语义**（任一上限违反即 stale）——比原来的 AND 语义更紧：
   - 旧：`stale = entries.filter(e => !recentShas.has(e.sha) && e.timestamp < cutoff)` —— 如果 4 个 commit 都在最新 50 个，全部受保护，无论是否早于 cutoff 都**不清**
   - 新：`stale = entries.filter(e => !recentShas.has(e.sha) || e.timestamp < cutoff)` —— 即使在 keepMax 内，只要早于 cutoff 仍可清
   - 时间按 `Date.parse` 倒序排序取前 `keepMax` 条作 keepRecent（与既有 Mock 行为对齐）
4. **`shaFromId` 校验强化**：剥离 `ckp_` 前缀后必须匹配 `^[0-9a-f]{7,40}$`，否则抛 `Error`。防止：
   - `'ckp_anything'` 直接当 sha 用（NaN 化 diff/restore 目标）
   - 短 SHA（<7 字符）歧义
   - 非 hex 字符注入
   - 既有用例中 `'ckp_a' as never` 等测试夹具是 §21.4「断言与真实语义矛盾」的典型，已修正为 `'ckp_a000000'` 等合法 7 位 hex 占位

## 后果

- 正面：`~/.shanhai/shadow-git/` 目录可期望按 `keepMax + keepDays` 自动收敛；`git gc --prune=now` 真的跑起来（实测 git binary 在 PATH 时生效，路径探测与 B-01 rg 适配器同源）；`shaFromId` 越权路径被堵。
- 负面 / 边界：
  - `GitExecutor.gc` 签名变化属于**接口变更**（ADR-0017 原则），双侧同步（contracts / ShellGitExecutor / MockGitExecutor / 测试）已在同一 commit 完成；与 ADR-0017「双侧修改必须同步」纪律一致。
  - OR 语义比原 AND 语义更激进——可能与某些用户「保最近 N 个不论时间」的直觉冲突。但这是 §11.5 既有默认 keepDays=7 隐含承诺的体现。
- 约束：未来 §5「STALE 检测阈值」/ §11.5 修订时必须保留 OR 语义（避免静默放宽）；任何 git CLI 参数变动（reflog/gc）需同步更新测试夹具（无 git 环境跳过集成测试）。