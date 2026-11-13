# ADR-0088 — 声明式 UI：ViewSpec 契约与三端渲染

- 状态：已采纳（Accepted）
- 日期：2026-11-13
- 决策者：Runtime Team
- 关联：ADR-0087（飞书远程控制层）、ADR-0024（工具服务类型收紧）
- 标签：ui / view-spec / contracts / plugin / renderer / remote

## 1. 问题陈述

工具返回值当前在**产出瞬间**就被拍平成字符串，无法再还原结构：

- `packages/kernel/src/tools/tool-pipeline.ts:624` 的 `stringifyResult` 对非字符串结果一律
  `JSON.stringify`；整个 runtime 只有这一种形态。
- `packages/contracts/src/types/message.ts:56` 的 `ToolResultContent` 只有 `inline` / `externalized`
  两个分支；`AgentEvent`（`types/agent-event.ts:44`）与 `SessionEvent`（`types/session-event.ts:81`）
  的 `tool.call.completed` 同样只有这两态，且两份定义需同步维护。
- 桌面端 `apps/renderer/src/components/chat/ToolCard.tsx` 只能渲染「工具名 + 参数摘要 + 纯文本
  preview」；`ChatMessage.tsx:310` 的 `RunToolCallLite` 也只有 `resultPreview` / `resultFull` 两个字符串字段。
- 飞书端 `packages/remote/src/cards.ts` 为每个场景手写一份卡片 builder
  （`buildLauncherCard:105` / `buildEntryCard:178` / `buildAskCard:194`），互不复用；
  `remote-service.ts:1054` 甚至显式忽略 `tool.call.completed` 以避免刷屏。

结果是：同一份工具数据在三个出口各自降级为纯文本，各写各的渲染逻辑。想让某条工具结果
"显示成一张真表格"或"带一排可点按钮"，需要在 kernel、contracts、renderer、remote 四处分别改造，
且没有任何机制让第三方插件贡献自己的面板。

## 2. 设计目标

1. 工具结果能以**结构化数据**跨进程传递，能被渲染成表格 / 字段表 / 差异 / 操作按钮等。
2. 桌面 renderer、CLI、飞书三端共享**同一份真相源**，各自只写「ViewSpec → 目标平台」的映射器。
3. 插件可注册自己的渲染器（自定义面板），宿主负责兜底降级，插件缺失时不产生空白。
4. 结构化视图**不污染模型上下文**：模型看到的仍是受控的文本，UI 看到的是结构化数据。
5. 可落库、可回放：历史会话重放与实时流渲染出**完全一致**的结果。

## 3. 非目标（明确不做）

- **不做全应用 DSL**。本卡只覆盖"工具结果 + 插件面板"，不描述整个界面布局。
  若日后要做布局 DSL，需另开一卡，且应复用本卡的 ViewSpec 基础类型。
- **不在 ViewSpec 里放函数或 JSX**。ViewSpec 必须是纯 JSON 数据（见 §4.1）。
- **不让 ViewSpec 参与模型决策**。view 不进 prompt。
- **不改 MCP / 插件的进程模型与权限模型**。

## 4. 核心决策

### 4.1 决策一：ViewSpec 是纯数据契约，放在 `contracts` 包

新增 `packages/contracts/src/types/view.ts`：

```ts
/** 视图版本号：渲染器按此选择降级策略；不识别的高版本走兜底链。 */
export const VIEW_SPEC_VERSION = 1;

export type ViewSpec =
  | { kind: 'markdown'; source: string }
  | { kind: 'code'; language: string; source: string }
  | {
      kind: 'table';
      columns: Array<{ key: string; label: string; align?: 'left' | 'right' | 'center' }>;
      rows: Array<Record<string, string | number>>;
      caption?: string;
    }
  | { kind: 'keyvalue'; items: Array<{ label: string; value: string }> }
  | { kind: 'list'; ordered?: boolean; items: string[] }
  | { kind: 'diff'; path: string; hunks: string[] }
  | { kind: 'actions'; actions: Array<{ id: string; label: string; primary?: boolean }> }
  | { kind: 'custom'; component: string; props: Record<string, unknown> };

export interface ViewEnvelope {
  /** 视图协议版本（当前恒为 1）。 */
  version: number;
  /** 该视图对应的工具名（用于渲染器做工具级特化与审计）。 */
  tool?: string;
  /** 结构化视图。 */
  view: ViewSpec;
}
```

**为什么放 `contracts`**：CLI、飞书、桌面 renderer 三个进程边界都要读它；
`contracts` 是当前唯一被三端共同依赖的包（`packages/contracts/src/index.ts` 统一 export 全部类型）。
放在 renderer 里会让 CLI / remote 无处可指。

**为什么必须是纯数据**：

- 可 JSON 序列化 → 能进 `SessionEvent`、能跨进程、能在飞书侧被 `canonicalStringify` 规范化；
- 可审计 → 落库后能还原"当时用户看到的是什么"；
- 可回放 → 历史会话重放与实时流走同一条渲染路径；
- 可被非前端宿主消费 → CLI / 飞书只需写映射器，不需要 React 运行时。

约束（写进类型注释与 lint 规则）：

- `props` / `rows` 内不得出现函数、`undefined`、`Date`、循环引用；
- 所有字符串必须能被目标平台转义（飞书侧有 6000 字符上限，见 §6.3）；
- `kind: 'custom'` 的 `component` 只能取自注册表白名单。

### 4.2 决策二：结果分支新增 `view`，与 `text` 并存而非替换

```ts
// packages/contracts/src/types/message.ts
export type ToolResultContent =
  | { kind: 'inline'; text: string }
  | { kind: 'externalized'; artifactId: ArtifactId; summary: string; preview: string; totalBytes: Bytes }
  | {
      kind: 'view';
      /** 给模型看的文本（受控、可截断）。 */
      text: string;
      /** 给人看的结构化视图。 */
      envelope: ViewEnvelope;
    };
```

`AgentEvent['tool.call.completed']` 与 `SessionEvent['tool.call.completed']` 同步加同构分支
（两份定义必须一起改，否则实时流与历史回放会渲染出不同结果——这是本设计最容易踩的坑）。

**为什么 `text` 与 `view` 必须并存、不能二选一**：

- 只留 `view` → 模型看不到结果，无法基于结果做下一步决策；
- 只留 `text` → UI 只能显示纯文本，回到原点；
- 两者都留 → 模型上下文大小由 `text` 决定（可截断、可摘要），UI  richness 由 `view` 决定（可很大）。

**token 不失控的关键**：`text` 沿用现有 `stringifyResult` 行为与截断策略，**不因新增 `view` 而变长**。
`view` 独立走一条不进入 prompt 的通道。

### 4.3 决策三：两条产出路径

**路径 A — 声明式 manifest（静态描述）**

`ToolManifest`（`packages/contracts/src/types/tool.ts:100`）新增：

```ts
ui?: {
  /** 该工具结果的默认视图（静态骨架，运行时可被覆盖）。 */
  view?: ViewSpec;
  /** 前端可识别的渲染器名（配合 kind:'custom'）。 */
  componentHint?: string;
};
```

这与现有 manifest 上 `examples` / `failureRecovery` / `effects` 的风格一致——manifest 已经是
"工具自述"的事实来源（ADR-0024 的 `effects` 就是同一思路：让 Guard 不再猜 args 键名）。
`makeManifest`（`packages/tools-builtin/src/manifest.ts:524`）与 `inlineResult` / `externalizedRef`
（同文件 `:581` / `:585`）同步加对应入口。

**路径 B — 运行期产出（动态数据）**

工具 `execute` 返回值里携带 view，或通过 `ctx` 新增的 `ctx.emitView(view)` 推送。
后者支持长任务多次推送，实现流式刷新（如构建进度表逐行增长）。

路径 A 是"这个工具通常长什么样"，路径 B 是"这次调用具体长什么样"。
运行期产出**优先**于 manifest 默认值。

### 4.4 决策四：渲染器注册表 + 强制兜底链

新建 `apps/renderer/src/components/views/`：

```
views/
  view-renderer.tsx     # ViewSpec → ReactNode 的总入口
  registry.ts           # kind → 组件 映射表 + 插件注册入口
  table.tsx  keyvalue.tsx  list.tsx  code.tsx  diff.tsx  actions.tsx
  fallback.tsx          # 纯文本兜底（复用现有 .tool-preview 样式）
```

**兜底链（必须完整，任何一环缺失都会导致插件面板变空白）**：

```
kind:'custom' 找不到注册组件
   → 降级为 kind:'markdown'（用 props.source 或 props.text）
   → 仍无内容 → 退回该 tool call 的 resultPreview 纯文本
   → 最终兜底：渲染「该工具返回了一个当前版本无法展示的视图（kind=xxx）」
```

内置 kind 的渲染器缺失时同样走这条链。样式一律复用 `apps/renderer/src/styles/tokens.css`
的 CSS 变量，不新增硬编码色值。

### 4.5 决策五：插件面板扩展点

`PluginHost`（`packages/contracts/src/types/plugin.ts:143`）新增注册方法：

```ts
registerViewComponent(
  component: string,
  renderer: (props: Record<string, unknown>) => unknown,
): void;
```

`PluginManifest`（同文件 `:83`）新增声明：

```ts
ui?: {
  /** 本插件提供的渲染器名清单（宿主据此在受信任状态下预注册）。 */
  components?: string[];
};
```

`DefaultPluginHost`（`packages/plugins/src/plugin-host.ts:44` 附近）实现该注册，
与既有 `registerTool` / `registerHook` / `registerSkill` 风格一致。

插件渲染器的**信任前提**：只有处于 `trusted` 状态的插件（`PluginTrustState`，见
`types/plugin.ts:95`）其 `components` 才被预注册；`untrusted` / `revoked` 一律走兜底链。
插件渲染器运行在 renderer 进程，**不得直接访问文件系统**——`props` 中若含路径，
必须经由已有的 path-guard 通道取数，不得由渲染器自行读取。

### 4.6 决策六：CLI 与飞书是"映射器"，不是"渲染器"

**CLI**（`packages/cli/src/program.ts:317` 已订阅 `tool.call.*`）：
在 `printEvent`（`:209`）旁新增 `printView(envelope)`，把 ViewSpec 降级为终端友好输出：

- `table` → 等宽对齐表格（复用 `packages/tools-builtin/src/artifact-view.ts:62`
  的 `renderArtifactTable` 思路，但需支持对齐与数值右对齐）；
- `keyvalue` → `key: value` 行；
- `list` → `- ` / `1. ` 前缀；
- `code` → 缩进代码块；
- `custom` → 打印 `props` 的 JSON（可 `--json` 全量输出）。

CLI **不执行**任何插件渲染器（插件渲染器是 React 组件，CLI 无运行时），
`custom` 一律走 JSON 打印。

**飞书**（`packages/remote/src/cards.ts`）：新增**通用映射器**
`viewToCardElements(envelope): CardElement[]`，把 ViewSpec 映射到飞书卡片 2.0 元素：

| ViewSpec kind | 飞书元素 |
|---|---|
| `markdown` | `markdown` |
| `code` | `markdown` + 代码块围栏 |
| `table` | `markdown` 表格（飞书 markdown 支持有限表格，需裁剪列数） |
| `keyvalue` | 多条 `markdown` 行（`text_size:'notation'` 降级为小字） |
| `list` | `markdown` 列表 |
| `diff` | `markdown` + `diff` 代码块 |
| `actions` | `button` 元素（`behaviors.callback`，value 携带 `k: 'view.action.<id>'`） |
| `custom` | 降级为 `markdown`（JSON 摘要），**不执行插件渲染器** |

飞书侧必须遵守既有约束：所有内容走 `clip()`（`cards.ts:98`）裁剪，整卡不超过 30KB；
`MAX_MARKDOWN = 6000`（`:18`）。

**推送时机**：飞书端当前显式忽略 `tool.call.completed`（`remote-service.ts:1054`）以避免刷屏。
引入 view 后，规则为：

- 只有携带 `view` 的结果才推送（无 view 的工具调用仍不推）；
- 同一 run 内同一 `tool` 只推**最后一条** view（中间态通过 patch 原地更新，`update_multi: true`）；
- 失败结果推错误 view；成功结果推结果 view。

## 5. 数据流

```
工具 execute 返回 { view, text }
        │
        ├─► ToolPipeline ─► ToolResultContent{kind:'view', text, envelope}
        │                      │
        │                      ├─► AgentEvent['tool.call.completed']  ──► IPC 'shanhai.event'
        │                      │        (packages/desktop/src/ipc/ipc-router.ts:3009)
        │                      │              └─► renderer reducer (session-store.ts:830)
        │                      │                    └─► store-to-props.ts:336
        │                      │                          └─► ChatMessage.tsx → ViewRenderer
        │                      │
        │                      └─► SessionEvent['tool.call.completed']（落库）
        │                               └─► 历史回放 → 同一条渲染路径
        │
        └─► ctx.emitView(...)  ──► 增量推送（长任务流式刷新）
```

CLI 订阅 `rt.pool.subscribe`（`packages/cli/src/program.ts:317`）拿同一份 `AgentEvent`；
飞书 `remote-service.ts:1050` 的 `switch (event.kind)` 同样消费它。**三端零重复传输**。

## 6. 关键约束与风险

### 6.1 体积：view 必须能走 externalize

大表格（几百行）的 view 若原样进 `SessionEvent`，会把事件表撑爆。
规则：

- `view` 的序列化结果超过阈值（建议 16KB）时，走现有 externalize 机制——
  spec 存 artifact，事件里只留引用（复用 `ArtifactReadParams`，
  `packages/contracts/src/types/ipc.ts:384`，已有 `shanhai.artifact.read` 通道）；
- 渲染器遇到外部化的 view → 走 `artifact.read` 通道拉取 → 失败则退回纯文本；
- `text` 字段始终是**已截断**的摘要，不受此规则影响。

### 6.2 版本兼容

- `ViewEnvelope.version` 恒为 1；渲染器遇到不认识的高版本 → 走兜底链，不报错。
- 历史会话（view 引入前）没有 `view` 字段 → 现有纯文本路径完全不受影响，**零迁移成本**。
- `AgentEvent` 与 `SessionEvent` 两份同构定义必须同步修改并同步加测试，
  否则会出现"实时有 view、历史回放没 view"的不一致。

### 6.3 安全

- `kind:'custom'` 的 `component` 必须在注册表白名单内，否则降级；
- `props` 中的路径类字符串由渲染器交回主进程经 path-guard 取数，渲染器不得自行 `fs` 读取；
- 插件渲染器只在插件 `trusted` 时注册；
- 飞书侧 `viewToCardElements` 的所有输出必须过 `clip()`，防超限被整卡拒收；
- `actions` 的 `id` 会进飞书 callback value，必须做字符集白名单校验
  （只允许 `[a-z0-9_.-]`），防止注入。

### 6.4 幂等与一致性

- `view` 是结果的**投影**，不参与业务判定；同一次 tool call 的 `text` 与 `view`
  必须来自同一次执行，不得二次调用工具生成 view（会引入副作用与不一致）。
- view 的规范化用既有 `canonicalStringify`（`packages/contracts/src/utils/json.ts:23`），
  保证落库与 hash 稳定。

## 7. 分阶段落地

| 阶段 | 内容 | 可独立发布 | 验收 |
|---|---|---|---|
| **P1** | `contracts` 加 `types/view.ts` + `ToolResultContent.view` 分支 + `AgentEvent`/`SessionEvent` 同步；`ToolPipeline` 识别工具返回的 view 并装入结果；renderer 加 `views/` 与 `ViewRenderer`；`ToolCard`/`ChatMessage` 检测到 view 改走新路径 | 是 | `artifact_find` 在桌面端显示真表格；历史回放与实时一致 |
| **P2** | `manifest.ui` 声明 + `makeManifest` 入口；`ctx.emitView` 增量推送；CLI `printView` 降级输出 | 是 | CLI 端输出对齐表格；长任务 view 增量刷新 |
| **P3** | 飞书 `viewToCardElements` 通用映射器 + 推送时机规则；`actions` 按钮回调 | 是 | 飞书收到结构化结果卡；点击 action 有回执 |
| **P4** | 插件扩展点：`PluginHost.registerViewComponent` + `PluginManifest.ui.components` + 信任校验 | 是 | 受信任插件可贡献面板；未信任 / 缺失组件均降级不空白 |

每阶段都满足**可独立发布**与**旧路径零影响**。

## 8. 影响与边界

- 不改变模型上下文构成（`text` 行为不变），不新增 prompt token 开销；
- 不改变桌面 IPC envelope 形状（`shanhai.event` 仍是 `AgentEvent`，只是联合类型多一个分支）；
- 不改变权限模型（`effects` / Guard 判定路径完全不动）；
- 不改变 MCP 工具的接入方式（MCP 工具本轮不产出 view，后续可经 `manifest.ui` 声明默认视图）；
- `view` 永远不进 prompt；模型看不到 UI 形态。

## 9. 验证

新增测试：

- `packages/contracts/src/types/view.test.ts`：ViewSpec 序列化稳定性、`canonicalStringify` 幂等；
- `packages/kernel/src/tools/tool-pipeline.test.ts`（新增用例）：工具返回 view 时
  `ToolResultContent.kind === 'view'`，且 `text` 长度与改造前一致；
- `packages/contracts/src/types/agent-event.test.ts`：`AgentEvent` 与 `SessionEvent`
  的 `tool.call.completed` 对同一 fixture 产出**结构相同**的结果（防两处漂移）；
- `apps/renderer/src/components/views/view-renderer.test.tsx`：每种 kind 渲染快照 +
  **兜底链全路径**（custom 未注册 → markdown → 纯文本 → 提示文案）；
- `packages/cli/src/program.view.test.ts`：table / keyvalue / list / custom 的终端输出；
- `packages/remote/src/cards.view.test.ts`：`viewToCardElements` 对每种 kind 的元素结构 +
  30KB / 6000 字符裁剪边界。

手工验收：桌面端跑 `artifact_find` → 表格渲染 → 切走再切回（历史回放）→ 表格一致；
CLI 同一次运行输出对齐表格；飞书收到同一结果的结构化卡片。
