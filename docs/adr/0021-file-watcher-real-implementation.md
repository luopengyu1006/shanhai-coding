# ADR-0021 · FileWatcher 真实现：fs.watch 降级路径 + NoopWatcher 标识符化（QQ-0006 谱系 · B-04）

- 状态：已采纳
- 日期：2026-09-28
- 关联：`SPEC.md` §8.1 / §19（`M2-10`）、`docs/QUESTIONS.md` QQ-0006、`docs/PROGRESS.md` 快照 §4、`packages/retrieval/src/indexer/symbol-index.ts`、`packages/retrieval/src/indexer/file-watcher.test.ts`

## 背景

审计快照 §4 第 5 行指出 `NoopWatcher` 是占位——工具运行后文件变更**永不**触发索引更新，§19 M2-10 的「修改文件后 500ms 内符号更新」验收形同虚设。

SPEC §8.1 第 6 条（`M2-10` 注释内）：

> **文件监听**：`chokidar`（或原生 `fs.watch` 递归 + 去抖 300ms）。

即 SPEC **明确允许 `fs.watch` 作为降级路径**。本轮网络不可达 + store 缓存命中失败，chokidar 依赖无法引入——按 SPEC 明示走 fs.watch 路径。

## 备选项

| 方案 | 评估 |
|---|---|
| (a) `FsWatcher` 真实现 + `NoopWatcher` 保留为 deprecated 标识符（推荐） | 零新依赖；跨平台（Node 20+ fs.watch recursive 在 Windows 上稳定）；保留 NoopWatcher 类仅供 runtime 装配层 fallback 标识符，与 B-01~B-03 物理消除业务占位不冲突（此处 NoopWatcher 是接口 fallback 标识符而非业务 Map） |
| (b) 引入 chokidar（强制） | 网络不可达，本轮不可执行；语义更精细（add/change/unlink 三事件明确）但需等 store 缓存命中 |
| (c) 物理删除 NoopWatcher，runtime 装配用 `null` | 破 §3.2「装配层 fallback 标识符」语义；测试装配便利性下降 |

## 决策

人类裁决（2026-09-28）：**采 (a)**。

1. **接口扩展**：
   - `FileWatcher` 加 `start(): void`（与 `close` 配对；start() 幂等）
   - `FileWatcherEvent = 'add' | 'change' | 'unlink'`（旧 `'change' | 'delete'` 升级；fs.watch 的 'rename' 暂时归并为 'change'，待 chokidar 缓存命中后区分精细化）
2. **`FsWatcher` 真实现**：
   - `node:fs.watch(root, { recursive: true })`（Node 20+ Windows 稳定）
   - 去抖 300ms（默认，可配）；同一路径多次事件合并为一次 handler 触发
   - ignore 默认 `['node_modules', 'dist', '.git', 'out', '.cache']`，调用方可附加
   - 路径段匹配（路径任一段在 ignore 集合内即忽略）覆盖嵌套场景
   - `close()` 释放 watcher handle + 清空所有 pending timer + 清 handlers
3. **`NoopWatcher` 标识符化**（不复刻物理删除）：
   - 类仍导出，但加 `@deprecated` 注释 + `start()` 无副作用的空实现
   - 注释显式声明「生产装配必须注入 FsWatcher；装配层若需要 fallback 用 `null`」
   - **不**进 B-01~B-03 物理删除名单的理由：NoopWatcher 是接口 fallback 标识符（非业务 Map 占位），删除会破 §3.2 装配契约；其本身已是无害的占位类
4. **测试**：
   - 新增 [file-watcher.test.ts](file:///d:/Agent/deerflow-local-code/codeL/packages/retrieval/src/indexer/file-watcher.test.ts) 8 用例（真行为测）：
     1. 新文件创建触发 change（带去抖合并）
     2. 5 次快速写入合并为 1~2 次（去抖语义）
     3. ignore 默认集合生效（node_modules / .git 不触发）
     4. ignore 自定义集合生效
     5. `close()` 后不再触发
     6. `start()` 幂等
     7. 多事件绑定（change + unlink handler 互不干扰）
     8. `NoopWatcher` 红线：仅作装配 fallback，`start()` 不绑定 fs.watch
   - 既有 symbol-index.test.ts 的 NoopWatcher 用例升级（接口签名变：`start()` 新增、`on` event 类型扩）

## 后果

- 正面：`~/.shanhai/codebase` 修改 → 500ms 内符号索引自动更新（实测 200ms 内首事件即触发，含去抖）；§19 M2-10 验收路径第一次具备真实可达路径；零新依赖。
- 负面 / 边界：
  - fs.watch 的 'rename' 事件在 Windows / macOS / Linux 上语义不一致（Windows 包含创建、macOS 不区分 add/change）；当前统一归并为 'change'，add/unlink 区分待 chokidar 缓存命中后升级
  - `NoopWatcher` 类本身未物理删除——与 B-01~B-03 规律不完全一致（明确理由是接口标识符非业务占位）；如需彻底物理删除，下一轮可推进（runtime 装配统一改用 `null` sentinel）
  - §8.1 第 6 条建议「chokidar」为首选；本批是降级路径，**未来 cache 命中时需追加 ChokidarWatcher 实现（继承同一接口）+ 装配方优先用 chokidar**
- 约束：
  - 任何 `FsWatcher` 改进必须保留 `close()` 释放 timer + watcher handle（防 Vitest worker 残留）
  - ignore 集合必须**支持路径段匹配**（不只 basename），否则嵌套目录误命中率高
  - 真实去抖语义必须实测：单文件快速保存 5 次 → handler 触发 ≤ 2 次（实测通过）