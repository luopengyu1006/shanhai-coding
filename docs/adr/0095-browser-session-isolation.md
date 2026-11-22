# ADR-0095 · 浏览器资源按会话隔离（预览面板 + 标签页 + 投屏帧路由）

- 状态：已采纳（Accepted）
- 日期：2026-11-19
- 决策者：Desktop / Kernel Team
- 关联：ADR-0092（浏览器预览面板 · 投屏通道）、ADR-0094（终端镜像 · 会话级资源的同型先例）、ADR-0090（raw-CDP 浏览器主线）、ADR-0093（严格工具 schema）、ADR-0001（ADR 制度）
- 标签：browser / session / desktop / renderer / mcp / ipc

## 1. 背景

用户报告：**在会话 A 启动浏览器预览后，切到会话 B，右栏仍显示 A 的浏览器画面。**

追查下来，这不是单点 bug，而是一整条链路上「浏览器没有会话概念」：

| 层 | 现状 |
|---|---|
| renderer | `useBrowserPreview` 把帧 / 投屏开关 / 下载记录放在组件 `useState`；右栏**不随会话切换重挂载** → 旧会话状态直接泄漏到新会话 |
| IPC | `shanhai.browser.preview` 参数只有 `{action, device}`，无 sessionId |
| 推送 | `BrowserPreviewFramePayload` / `BrowserDownloadEventPayload` **没有 sessionId 字段** |
| browser host | `private page: BrowserPage` —— 全应用**只有一个** Chrome 标签页；`originMemory` 也按 origin 全局共享 |

最有害的不是「看到旧帧」，而是**跨会话污染**：切到会话 B 后点「让 Agent 看这一屏」，会把 **A 的屏幕截图注入 B 的对话**——违背 ADR-0092 决策 4「用户意图保持可审计」的前提。

更深一层：browser host 单例意味着**两个并发会话的 Agent 在抢同一个标签页**（A 点链接，B 的页面就没了）。这个比"看到旧帧"隐蔽得多，但危害更大。

**关键对照**：同栏的**终端镜像**（ADR-0094）做了会话隔离 —— `TerminalEventPayload` 带 sessionId，`useTerminalMirror.ts` 明确过滤 `if (payload.sessionId !== activeSessionId) return;`。浏览器预览（ADR-0092）**漏了**。本 ADR 就是补齐这个缺口。

## 2. 备选项

| 方案 | 评估 |
|---|---|
| A. 仅 renderer 清状态 | 消除「看到旧帧」与截图注入，但底层仍全局：A 开投屏看到的还是「全局那个浏览器」 |
| B. **预览通道会话化**（帧/下载带 sessionId，renderer 过滤） | 消除正确性问题（跨会话污染），但浏览器本身仍共享 —— 属「记账式隔离」 |
| C. **完整隔离**：browser host 按会话维护标签页，模型侧工具也按会话路由 | 真隔离，并发会话各用各的浏览器；但要动 19 个 `browser_*` 工具与 host 的核心状态模型 |

选 **B + C**（分层实施，B 先止血、C 补物理隔离）。理由见 §3。

## 3. 决策

### 3.1 会话 id 的传输方式：MCP 请求 `_meta`，**不进工具入参 schema**

会话 id 走 MCP 请求的 `_meta` 字段（键名 `shanhai/sessionId`）：

- **模型看不见它** → 模型无法伪造别人的会话 id（若放进入参 schema，模型就能填任意值）；
- **不挤占工具预算**（ADR-0093 严格 schema 纪律：schema 里多一个字段就是多一份 token）；
- MCP SDK 原生支持：`RequestHandlerExtra._meta` 会把请求 `params._meta` 透传给 tool handler（已实测验证）。

调用链：`McpBridge.buildTool` 的 `execute(input, ctx)` 此前**丢弃**了 `ctx`（命名 `_ctx`）——`ToolExecutionContext.sessionId` 本来就存在（`contracts/types/tool.ts:665`），只是没用。现在把它注入 `_meta`。

### 3.2 browser host：用 `AsyncLocalStorage` 传会话上下文，不改 20+ 个方法签名

host 内部有 36 处 `this.page` 引用、20+ 个 public 方法。逐个加 `sessionKey` 参数改动面大一个数量级。改用 `AsyncLocalStorage`：

- MCP handler 用 `runInSession(key, fn)` 包住真正的 host 调用；
- host 内部 `this.page` / `this.lastProbe` / `this.lastStateId` / `this.frames` 等改为**访问器**，映射到「当前会话」的 `SessionState`；
- ALS 随 async 上下文传播，**并发不串会话**（已单测锁定）。

`SessionState` = 该会话独占的：主标签页、探针、当前状态 id、OOPIF 子 frame、投屏开关。

### 3.3 每个会话独占一个标签页；浏览器进程仍全局共享

- **进程共享**：一个 Chrome（登录态、profile 都共享）—— 换进程等于换用户浏览器，无法接受；
- **标签页独占**：旧实现 `findOrCreatePageTarget` 会**复用任意已存在的 page target**，那是「抢同一个标签页」的根因。现在每个会话**新建**自己的 target。

配套约束：

- **孤儿标签页清理**：`enforceSingleTab` 原来会关掉「除主页面外所有 tab」——并发下会把别的会话的标签页当垃圾清掉。现在只关**无主**的 target，且跳过**其它会话占用的**与**刚建好尚未接管的**（`reservedTargets` 防竞态）。
- **LRU 驱逐**：同时存活会话上限 4（`MAX_LIVE_SESSIONS`），超出按 LRU 关掉最老会话的标签页。attach 模式下标签页开在**用户的真实浏览器**里，不设上限就会在用户浏览器里无限堆标签页。
- **OOPIF 路由**：flatten 模式下 `Target.attachedToTarget` 事件走在**父 target 的 session 通道**上 —— 据此反查归属会话，把子 frame 记到那个会话名下（否则 A 会话的跨域 iframe 会跑到 B 会话的 frame 列表里）。

### 3.4 记忆与程序缓存**不**按会话隔离（跨会话共享）

`originMemory`（状态机记忆）与 `programCache` 仍按 origin **全局共享**。理由：那是**站点知识**，不是会话状态 —— 隔离它等于每个会话重新学一遍同一个站，缓存回放（ADR-0092 决策 6「零 LLM 回放」）的收益基本报废。

这与 ADR-0092 的程序 IR 语义一致：程序里的 `ref` 锚点**本来就是会话级**的（server.ts:96 明确「ref targets are session-scoped」），含 ref 的程序本来就不进缓存（`cache=not-stored`）。所以「记忆共享 + ref 不共享」是自洽的。

### 3.5 预览面板按会话过滤 + 切换即清空

- `BrowserPreviewFramePayload` / `BrowserDownloadEventPayload` 增加 `sessionId`（必填）；
- renderer 只接受 `payload.sessionId === activeSessionId` 的推送（对齐 `useTerminalMirror.ts` 的既有范式）；
- **会话切换时清空**帧 / 投屏开关 / 下载记录 / 预设 —— 面板不该显示「正在投屏」但画面是空的；
- 投屏控制请求带上 `sessionId`；无活动会话时拒绝控制并给明确文案。

### 3.6 预览帧的 sessionId 与「让 Agent 看这一屏」

帧带会话 id 后，「让 Agent 看这一屏」注入的截图**必然属于当前会话** —— 因为面板只显示当前会话的帧，且无帧时不提供该按钮。跨会话污染路径被彻底关闭。

## 4. 后果

- 正面：
  - 切会话不再看到别的会话的浏览器画面；「让 Agent 看这一屏」不再跨会话注入截图（**正确性问题**）；
  - 并发会话各用各的标签页 —— 消除「两个 Agent 抢同一个页面」；
  - 浏览器预览与终端镜像（ADR-0094）行为对齐：都是会话级资源；
  - 记忆与程序缓存跨会话共享，站点知识不重复学习。
- 负面：
  - 每个活跃会话占一个标签页（attach 模式下在用户浏览器里可见）—— LRU 上限 4 约束；
  - 浏览器 host 的 `this.page` 等字段从普通字段变为访问器（每次读写经一次 map 查找）—— 可忽略；
  - `browser-agent` 包不依赖 `contracts`（边界纪律），`MCP_SESSION_META_KEY` 在两边各有一份**同名常量** —— 两处必须保持一致（已单测锁定键名）。
- 约束：
  - 会话 id **不得**进入工具入参 schema（模型可伪造）；
  - 任何新增的浏览器工具都必须在 host 侧走 ALS 上下文（不能绕过 `runInSession`）；
  - 预览帧 / 下载事件的 `sessionId` 为必填 —— 旧版 desktop preload 推的帧无此字段时，renderer 直接丢弃（显式降级，不显示错画面）。

## 5. 验证

- `pnpm -r run typecheck`：17 包全绿；
- `@shanhai/browser-agent`：159 passed（含新增 session-context 7 项 + MCP `_meta` 透传 1 项 + 投屏帧带 sessionId 断言）；
- `renderer` `BrowserPreviewPanel.test.tsx`：11 passed；
- `@shanhai/desktop` `ipc-router.test.ts -t "browser.preview"`：3 passed；
- 单测锁定：ALS 并发不串会话、`_meta` 脏输入降级、缺 `_meta` 回落默认会话（单会话语义，向后兼容）。

> 未做端到端实跑（真实 Chrome + 双会话并行）—— 需人工验收，见交付说明。
