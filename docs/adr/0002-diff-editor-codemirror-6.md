# ADR-0002 · Diff 与代码视图组件选用 CodeMirror 6

- 状态：已采纳
- 日期：2026-09-23
- 裁决来源：`SPEC.md` §20.3 Q01（人类于 2026-09-23 裁决）
- 关联：`SPEC.md` §3.5、§14.1、§14.2.1、§19 `M1-23`/`M1-27`/`M2-20`；取代无

## 背景

Diff 审阅是 `SPEC.md` §14.2.1 定义的核心面板，承担「用户逐块接受/拒绝 Agent 改动」这一关键安全阀职能。同时 §14.2.4 的文件树、§21.3 的冷启动红线（首屏可交互 ≤ 2.5s，> 4s 阻断发布）与 §18.1 的安装包体积红线（≤ 250 MB，> 300 MB 阻断）都对前端资产体积敏感。Monaco 与 CodeMirror 6 是两个主流候选，原规格标记为「二选一，M1 决策并写入 ADR」。

## 备选项

| 维度 | Monaco Editor | CodeMirror 6（选定） |
|---|---|---|
| 打包体积 | ~3–5 MB（含 worker、语言服务） | ~300–600 KB（按需组合扩展） |
| 冷启动 | 需初始化 web worker，Electron 下首屏明显偏慢 | 同步初始化，无 worker 依赖 |
| 架构 | 单体、面向对象、扩展点固定 | 函数式、扩展即数据（`Extension[]`），可按需组合 |
| Diff 能力 | 内置 `DiffEditor`，仅整体只读对比 | `@codemirror/merge` 提供 `unifiedMergeView` 与 `MergeView`，**原生支持逐块接受/拒绝与可编辑合并** |
| 虚拟滚动 | 内置，超长文件表现好 | 内置 viewport 渲染，长文件表现足够 |
| React 集成 | `@monaco-editor/react` | `@uiw/react-codemirror` |
| Tree-shaking | 差 | 优 |
| 无障碍 / 移动端 | 一般 | 良好，输入模型更可预测 |
| 生态成熟度 | VS Code 同源，IntelliSense 体验最佳 | 广泛使用（Obsidian、Sourcegraph、Chrome DevTools 部分面板） |
| LSP/智能提示 | 内置强 | 需自行接 `@codemirror/lint` |

## 决策

采用 **CodeMirror 6**，通过 `@uiw/react-codemirror` 做 React 绑定，Diff 视图使用 `@codemirror/merge`。

决定性理由（按权重排序）：

1. **`@codemirror/merge` 的 `unifiedMergeView` 原生支持「逐块接受/拒绝且文档可编辑」**，与 §14.2.1 的 hunk 级审阅需求完全对齐；Monaco 的 `DiffEditor` 本质是只读对比视图，实现同等交互需自行拼装，反而更复杂。
2. **体积与冷启动**：CodeMirror 6 约为 Monaco 的 1/8，直接服务于 §21.3 两条发布红线。Electron 应用中 Monaco 的 worker 初始化还会与 `utilityProcess` 拉起竞争主线程，冷启动风险更高。
3. **扩展模型契合本项目架构**：§1.4 原则 4「一切可插拔」，CodeMirror 6 的 `Extension[]` 组合式扩展与内核的注册表/插件思路一致，未来做「Agent 改动高亮」「未审阅块标记」「快照对比条」等自定义装饰（`StateEffect` + `Decoration`）成本远低于改 Monaco。
4. 本项目**不需要** IDE 级 IntelliSense —— 代码智能由内核侧 tree-sitter + `codeintel_*` 工具（§9.3.3）提供，编辑器只承担展示与审阅职责。Monaco 最强的部分在此场景是冗余成本。

接受的代价：
- 超长文件（> 5 万行）的滚动性能弱于 Monaco，缓解措施是 Diff 视图默认按 hunk 折叠、单文件 diff 超过 `ui.diffMaxLines`（默认 5000）时降级为纯文本 unified diff + 分页。
- 无内置 LSP 客户端，`diagnostics_get` 走内核工具而非编辑器内联；如后续需要内联诊断，用 `@codemirror/lint` 接内核结果即可，不构成阻塞。

## 后果

### 依赖固化（写入 `SPEC.md` §3.5 白名单）

```
@uiw/react-codemirror        React 绑定
codemirror                   基础 bundle（state/view/commands/language/search/autocomplete/lint）
@codemirror/merge            Diff 与合并视图（核心）
@codemirror/lang-javascript  JS/TS/JSX/TSX
@codemirror/lang-json
@codemirror/lang-python
@codemirror/lang-html @codemirror/lang-css
@codemirror/legacy-modes     其余语言经 StreamLanguage 适配（go/rust/java/yaml/shell/md 等）
@lezer/highlight             语法高亮 token 定义
```

**明确排除**：`monaco-editor`、`@monaco-editor/react`、`react-diff-viewer*`（体积大且不支持可编辑合并）。

### 对实现的具体约束

1. `apps/renderer/src/features/diff/` 必须封装为**与 CodeMirror 解耦**的组件契约：对外只暴露 `{ original, modified, path, hunks, onAcceptHunk, onRejectHunk, onAcceptFile, onRejectFile }`，CodeMirror 仅作为内部实现细节。这样未来若要换实现，不影响 §13 IPC 契约与 §14.2.1 行为规范。
2. 主题必须走 Tailwind CSS 变量注入 CodeMirror（`EditorView.theme`），与 §14.2 的 light/dark/system 三态联动，不得引入独立主题文件。
3. 所有 CodeMirror 扩展须以 `Extension[]` 常量形式集中定义，便于按需裁剪（大文件模式下卸载 `search`、`autocomplete`）。
4. `M1-27` 验收新增：单个 2000 行文件、40 个 hunk 的 diff 视图，逐块接受/拒绝操作响应 < 50ms，首帧渲染 < 200ms。

### 文档同步

`SPEC.md` 需更新：§3.5 依赖白名单、§14.2.1 Diff 审阅、§19 `M1-23`/`M1-27`、§20.2/§20.3、§21.4 变更表。
