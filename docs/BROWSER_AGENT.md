\# CodeL Browser Agent —— 应用状态机记忆与程序化执行方案



\*\*版本\*\*：2.0  

\*\*范式\*\*：应用状态机记忆 + 程序化合成执行 + 增量行动性感知 + raw CDP  

\*\*范围\*\*：本地单机、单用户、macOS / Windows / Linux。不覆盖云端多租户与远程浏览器农场。





\## 0. 设计前提



\### 0.1 核心命题



CodeL 的浏览器能力不应建立在“每一步让 LLM 看页面、猜动作”的连续循环上。连续循环的成本和延迟随步骤数线性增长，且没有跨任务的知识积累——每次访问同一应用，都在重新学习同一份知识。



本方案的核心命题是：\*\*CodeL 第一次访问一个 origin 时，学习“这个应用如何工作”，将其固化为可更新的状态机记忆；之后的任务基于这份记忆做单次程序合成与确定性执行，LLM 只负责“合成”和“修复”，不负责“每一步决策”。\*\*



\### 0.2 不可妥协的约束



| 编号 | 约束 | 理由 |

|---|---|---|

| C-01 | \*\*执行层走 raw CDP over WebSocket，不以 Playwright 作为默认驱动\*\* | 持久化 raw CDP 连接的命令延迟可低至毫秒级，而经过驱动层的路径通常在数十到数百毫秒 |

| C-02 | \*\*动作后的感知输出“增量 + 行动性判定”，不输出全量快照\*\* | 全量 a11y 快照缺少几何信息和视口过滤，会把“存在但不可点”的元素误报为可交互 |

| C-03 | \*\*跨域 iframe 必须使用 per-frame CDP session，不能从父 session 跨安全边界取 AX Tree\*\* | `Accessibility.getFullAXTree({frameId})` 对 OOPIF 会返回 `Frame not found` |

| C-04 | \*\*程序执行阶段不调用 LLM\*\*（主干路径） | 程序化执行的核心收益来自确定性回放，运行时的每次 LLM 调用都会抵消这一收益 |

| C-05 | \*\*凭证不进入 LLM 上下文、程序 IR、trace 或日志\*\* | 凭证是本地开发场景中风险最高的数据；安全边界必须在架构层固化 |

| C-06 | \*\*State-Machine Memory 的写入必须原子化，并保留可回滚版本\*\* | 图文件是跨任务资产，损坏会导致所有后续任务降级到探索模式 |

| C-07 | \*\*Crawling 与 Execution 使用不同的 BrowserContext 或至少不同 tab\*\* | 探索产生的临时状态不能污染实际执行环境 |

| C-08 | \*\*循环检测覆盖动作、语义指纹、程序步进度三个维度\*\* | 单维度会漏判“程序在两个 step 之间振荡”和“页面有微动画但目标未达成”两类死循环 |





\## 1. 顶层架构



\### 1.1 进程与模块拓扑



```

┌──────────────────────────────────────────────────────────────────┐

│  CodeL Agent Core（现有进程）                                      │

│  - 接收用户任务 / 决定走 Crawling 还是 Execution                    │

└───────────────┬──────────────────────────────────────────────────┘

&#x20;               │ MCP (STDIO，长连接)

┌───────────────▼──────────────────────────────────────────────────┐

│  Browser Host 子进程                                               │

│                                                                    │

│  ┌────────────────┐   ┌────────────────┐   ┌──────────────────┐ │

│  │ MCP Tool Layer │   │ Crawling Agent │   │ Execution Agent  │ │

│  │ (核心工具面)    │   │ (离线探索/补图) │   │ (程序合成/执行)   │ │

│  └───────┬────────┘   └───────┬────────┘   └────────┬─────────┘ │

│          │                    │                      │           │

│          │           ┌────────▼──────────────────────▼────────┐  │

│          │           │    State-Machine Memory Store          │  │

│          │           │  (per-origin 图 + 操作模板 + 版本)       │  │

│          │           └────────┬──────────────────────────────┘  │

│          │                    │                                  │

│  ┌───────▼────────────────────▼──────────────────────────────┐  │

│  │  Perception（MutationObserver + AX + Actionability）       │  │

│  │  Program Executor（raw CDP） │ Loop Guard │ Vault │ Security│  │

│  └────────────────────────────┬──────────────────────────────┘  │

└───────────────────────────────┼──────────────────────────────────┘

&#x20;                               │ raw CDP WebSocket

┌───────────────────────────────▼──────────────────────────────────┐

│  Chrome（managed profile）或 attach 的用户 Chrome                  │

└──────────────────────────────────────────────────────────────────┘

```



\### 1.2 关键设计决策



\*\*双 Agent 不一定是两个独立模型。\*\* Crawling Agent 和 Execution Agent 可以共享 CodeL 的同一个底层 LLM，通过\*\*不同的 system prompt 和输出约束\*\*区分角色：Crawling Agent 输出探索性动作序列（“前往这个状态，枚举这些操作”），Execution Agent 输出完整程序 IR（“一次性合成可执行程序”）。本地单机场景下，没有必要为两个角色分别部署模型。



\*\*State-Machine Memory 是 Browser Host 管理的持久资产，不属于任何单次任务的生命周期。\*\* 它存储在 `\~/.codel/browser-memory/<origin-hash>.json`，按 origin 隔离。Crawling 写入初始图，Execution 在修复时回写更新。跨任务、跨会话复用。



\*\*Browser Host 必须是独立子进程。\*\* CDP WebSocket 的阻塞读写、浏览器崩溃、页面 `alert()` 阻塞都不能影响 CodeL 主进程的事件循环。主进程与 Browser Host 保持 MCP 长连接，Browser Host 退出即 MCP 断开，主进程感知后重启。





\## 2. State-Machine Memory



\### 2.1 数据结构



```typescript

type StateMachineMemory = {

&#x20; origin: string;

&#x20; version: number;                  // 每次写入递增

&#x20; updatedAt: string;

&#x20; partial: boolean;                 // Crawling 是否因限制未完成

&#x20; states: Record<StateId, AppState>;

&#x20; transitions: Transition\[];

};



type StateId = string;              // 由 urlPattern + semanticFingerprint 联合确定



type AppState = {

&#x20; id: StateId;

&#x20; urlPattern: string;               // "/login", "/dashboard/:tab"

&#x20; semanticFingerprint: string;      // prune 后 AX 树规范化 hash

&#x20; operations: OperationTemplate\[];

&#x20; destructiveOps: string\[];         // 标记为不可逆的 opId，Crawling 不自动执行

};



type OperationTemplate = {

&#x20; opId: string;                     // 稳定标识，如 "login.email"

&#x20; action: "click" | "type" | "select" | "scroll" | "wait";

&#x20; target: {

&#x20;   role: string;

&#x20;   name: string;

&#x20;   fallbackSelectors: string\[];

&#x20; };

&#x20; preconditions: string\[];          // 如 "Email field is empty"

&#x20; secretRef?: string;               // 凭证占位符，执行时由 Vault 解析

};



type Transition = {

&#x20; from: StateId;

&#x20; opId: string;

&#x20; to: StateId;

&#x20; observedCount: number;            // 置信度

&#x20; lastObservedAt: string;

};

```



\*\*状态识别必须联合两个维度。\*\* 仅用 URL 不够：SPA 可以在同一 URL 下呈现登录前/登录后两种完全不同的语义结构。仅用语义指纹也不够：两个不同 URL 的页面可能在 prune 后碰巧相似。`urlPattern + semanticFingerprint` 联合做 key，URL pattern 中保留路径参数占位符（`/user/:id`）。



\*\*`opId` 是程序的锚点，而不是 ref 或 selector。\*\* 程序 IR 引用的是 `opId`，`OperationTemplate.target` 中的 `role + name` 和 `fallbackSelectors` 只在该 op 的执行时刻用于定位。页面局部变化不会使整个程序失效，只会触发对应 op 的局部修复。



\### 2.2 持久化：原子写入与版本回滚



每次 Memory 更新必须执行：



1\. 将新图序列化为临时文件 `<origin>.json.tmp.<pid>`；

2\. `fsync` 临时文件；

3\. `rename` 到正式文件（原子替换）；

4\. 旧版本复制到 `<origin>.v<n>.json`，保留最近 5 个版本。



\*\*禁止直接写正式文件。\*\* Browser Host 在写入过程中崩溃会导致图文件损坏，使该 origin 的所有后续任务降级到全量探索。原子写入是本地状态持久化的标准实践。



加载时如果正式文件解析失败，自动回退到最新的有效版本，并在日志中记录 `MEMORY\_CORRUPTED\_FALLBACK`。



\### 2.3 Crawling Agent 的探索策略



Crawling 的目标是\*\*用尽可能少的探索成本覆盖一个 origin 的主要交互状态\*\*，不是爬全站。



\*\*入口选择\*\*：从用户任务实际涉及的页面开始，不从首页全量 BFS。如果用户任务是“在 dashboard 创建新项目”，Crawling 的起点是 `/dashboard`，而不是 `/`。



\*\*BFS over SMG（State Machine Graph）\*\*：对当前状态，通过感知层拿到所有经过行动性判定的可交互操作，按语义类别分组（导航 / 表单 / 展开折叠 / 提交），逐类执行并记录转移。ActionEngine 的实践表明，BFS 在状态图上的路径查找对几乎所有调用都能成功，链接阶段主要用于验证保证。



\*\*硬限制\*\*：



\- `crawlMaxDepth: 3`：从入口状态最多向外探索 3 跳；

\- `crawlMaxStates: 30`：单个 origin 最多记录 30 个状态；

\- 超过限制时停止，标记 `partial: true`。Execution 遇到缺失边时触发\*\*按需局部补图\*\*，而不是重新全量探索。



\*\*Destructive 操作排除\*\*：Crawling 阶段\*\*不执行\*\*删除、支付、发送消息、提交订单等不可逆动作。感知层在枚举操作时，如果检测到操作语义涉及这些类别（通过 `name` / `aria-label` 关键词 + 目标元素的上下文），将其标记为 `destructive`，写入 `destructiveOps`，但不执行。这些操作的转移由 Execution 在用户任务中实际触发时记录。



\*\*隔离要求\*\*：Crawling 必须使用独立的 BrowserContext 或至少独立 tab，任务结束后关闭。探索过程中的表单填写、临时登录态不能污染 Execution 环境。



\### 2.4 注意点汇总



| 风险 | 处置 |

|---|---|

| SPA 同 URL 多状态 | URL + 语义指纹联合 key |

| 图文件损坏 | 原子写入 + 版本回滚 |

| Crawling 探索成本失控 | 深度/状态数硬限制 + 入口裁剪 |

| 探索触发不可逆操作 | destructive 标记 + 不自动执行 |

| 探索状态污染执行环境 | 独立 BrowserContext / tab |





\## 3. Execution Agent：程序合成



\### 3.1 合成时机与输入



Execution Agent 在以下时机被调用：



\- \*\*无缓存程序\*\*：用户任务在当前 origin 没有可复用的合成程序；

\- \*\*缓存程序失效\*\*：程序执行触发 `REPAIR` 且修复后步骤结构发生实质变化。



输入：用户任务描述 + 当前 origin 的 State-Machine Memory + 当前页面状态。



\*\*单次规划\*\*：Execution Agent 在一次 LLM 调用中输出完整的程序 IR，不做“每一步问一次”的交互。ActionEngine 在 Reddit 任务上的实测表明，程序化合成可以将平均 LLM 调用降至约 1 次，同时达到高任务成功率。



\### 3.2 程序 IR 的形态



程序 IR 是结构化指令序列，不是自然语言步骤，也不是一段自由形式的代码。



```json

{

&#x20; "programId": "...",

&#x20; "origin": "https://app.example.com",

&#x20; "steps": \[

&#x20;   { "op": "ensureState", "targetState": "state:/login:fp\_abc" },

&#x20;   { "op": "fill", "opId": "login.email", "secretRef": "{{EMAIL}}" },

&#x20;   { "op": "fill", "opId": "login.password", "secretRef": "{{PASSWORD}}" },

&#x20;   { "op": "invoke", "opId": "login.submit" },

&#x20;   { "op": "branch", "condition": "state is /dashboard", "onFalse": "REPAIR" },

&#x20;   { "op": "invoke", "opId": "dashboard.createNew" }

&#x20; ]

}

```



\*\*合成原则\*\*：



\- `ensureState` 从当前状态导航到目标状态，合成器利用图中最短路径，不生成“先点这里再点那里”的逐步指令。

\- 确定性步骤\*\*不包含任何 LLM 调用\*\*。执行器逐条翻译为 CDP 动作。

\- `branch` 只在控制流\*\*真正依赖运行时页面返回值\*\*时出现。如果分支条件在合成时可以确定（例如“总是先登录再操作”），合成器直接展开，不生成运行时分支。

\- `secretRef` 占位符在 IR 中存在，但实际值由 Vault 在执行时注入，\*\*不进入 IR 的可读字段\*\*。



\### 3.3 合成约束



| 约束 | 说明 |

|---|---|

| 只引用 Memory 中存在的 `opId` | 合成器不得编造操作；缺失转移应触发局部补图，而不是猜测选择器 |

| 不嵌入自由文本选择器 | target 定位使用 `role + name` 为主锚点，`fallbackSelectors` 为辅 |

| 不包含明文凭证 | `secretRef` 只能引用 Vault 中已注册的变量 |

| 步数上限 | `maxProgramSteps: 40`，超出说明任务粒度太粗或 Memory 覆盖不足 |

| 不允许无限循环结构 | IR 是线性序列 + 有限 branch，不生成 while/for |



\### 3.4 程序缓存



合成程序按 `(origin, taskSignature)` 缓存，`taskSignature` 是任务描述归一化后的 hash（去除参数值、保留操作意图）。缓存命中时\*\*跳过合成阶段的 LLM 调用\*\*，直接执行。



\*\*缓存失效策略比轨迹级编译宽松\*\*：程序引用的是 `opId`，页面局部变化不会导致整体失效。只有以下情况使缓存程序失效：



\- Memory 中对应 `opId` 被删除或 `target` 发生结构性变更；

\- 程序执行连续两次触发 `REPAIR` 且修复改变了步骤序列；

\- 用户显式清除。



\### 3.5 注意点汇总



| 风险 | 处置 |

|---|---|

| 合成器编造不存在的操作 | 只允许引用 Memory 中已有 `opId` |

| 任务粒度过粗导致 IR 过长 | `maxProgramSteps` 限制 + 拒绝并提示拆分任务 |

| 缓存程序与 Memory 漂移 | 失效检查绑定 `opId` 版本 |

| 凭证进入 IR | `secretRef` 占位符 + Vault 独立注入 |





\## 4. 感知层：动作作用域增量 + 行动性判定



\### 4.1 核心原则



感知层输出的不是“页面上有什么”，而是“\*\*刚才那个动作改变了什么，以及变化后的节点是否真的可操作\*\*”。



传统的 a11y 快照有两个系统性缺陷：缺少几何信息（layout-independent），且列出视口外的全部 DOM 元素，导致被 overlay 覆盖、在视口外或 `pointer-events: none` 的元素“看起来可交互”，实际点击失败。感知层必须补上\*\*几何\*\*和\*\*行动性\*\*这两个维度。



\### 4.2 双通道管线



每次动作执行后，感知层并行产出两个通道，合并为一条紧凑反馈。



\#### 通道 A：MutationObserver 驱动的增量



\*\*武装时机\*\*：动作执行\*\*之前\*\*注册 `MutationObserver`，监听 `childList`、`attributes`、`subtree`、`characterData`。



\*\*批处理\*\*：mutated nodes 的处理批量化到\*\*双 `requestAnimationFrame`\*\* 中，避免在 DOM 密集变更时对每个 mutation 逐一处理。



\*\*Settle 算法\*\*：



| 参数 | 默认值 | 含义 |

|---|---|---|

| `quietMs` | \*\*120 ms\*\* | DOM 连续静默超过该时长即判定 settled |

| `maxWaitMs` | \*\*2000 ms\*\* | 硬上限，超时后即使不静默也返回，并标记 `hitMaxWait: true` |

| CSS 动画等待 | 最多 3 个活跃动画 | 等待 `animationend` 或超时，保证几何信息是最终值而非动画中间态 |



deltawright 的实测中，一个带延迟插入和 CSS 入场动画的 popup，settle 在约 \*\*340 ms\*\* 完成，2 条原始 MutationRecord 合并为 4 个报告节点，输出仅 \*\*101 tokens\*\*。



\*\*输出\*\*：只包含变化的节点，每个节点携带：



\- 变化类型（`+` added / `-` removed / `\~` modified）；

\- 角色和可访问名称；

\- \*\*bounding box\*\* `(x, y, width, height)`；

\- \*\*行动性判定\*\*（见通道 B）。



\#### 通道 B：行动性判定



对增量中涉及的每个交互节点，给出 `ACTIONABLE` 或 `NOT\_ACTIONABLE` 及原因。判定维度：



| 维度 | 检测方法 | 判定为 NOT\_ACTIONABLE 的条件 |

|---|---|---|

| \*\*可见性\*\* | `getBoundingClientRect()` + 计算样式 | 宽或高为 0，或 `visibility: hidden`，或 `display: none` |

| \*\*pointer-events\*\* | 计算样式的 `pointer-events` | 值为 `none`（注意：`pointer-events: none` 的元素仍可能有几何尺寸，但不会被 hit-test 命中） |

| \*\*遮挡\*\* | `document.elementsFromPoint(cx, cy)` | 返回列表的第一个元素不是目标节点或其祖先/后代 |

| \*\*禁用状态\*\* | `disabled` 属性 / `aria-disabled` | 原生表单控件 `disabled` 为 true，或 `aria-disabled="true"` |

| \*\*视口位置\*\* | bounding box 与视口矩形求交 | 完全在视口外（部分可见仍视为 ACTIONABLE，但标注 `partially-visible`） |



\*\*关键实现细节\*\*：



\- 遮挡检测必须使用 `elementsFromPoint`（复数），而不是 `elementFromPoint`（单数）。复数版本返回重叠元素栈，便于判断“目标是否在栈中但被覆盖”，单数版本只返回最顶层元素，无法区分“被遮挡”和“完全不在该点”。

\- `pointer-events: none` 需要在遮挡检测\*\*之前\*\*判定。一个元素可能几何上处于顶层，但因为 `pointer-events: none` 而实际不可点击；如果先做遮挡检测，会误判为 ACTIONABLE。

\- `NOT\_ACTIONABLE` 节点\*\*仍然出现在输出中\*\*，附带原因。过滤掉它们会让 LLM 误以为元素不存在，从而做出错误推断。



\### 4.3 输出格式



紧凑缩进文本，不使用 JSON：



```

\+ dialog "Session expired" \[e1] @(320,160 380x154) ACTIONABLE

\+ button "Renew" \[e2] @(341,213 79x35) ACTIONABLE

\+ button "Cancel" \[e3] @(430,213 79x35) ACTIONABLE

\+ textbox "Password" \[e4] @(341,260 338x33) ACTIONABLE

\~ button "Submit" \[e5] @(350,400 100x30) NOT\_ACTIONABLE(covered-by div.overlay)

```



\- `@(x,y wxh)` 是视口坐标和尺寸，用于程序执行器的坐标点击。

\- 状态属性（`disabled`、`checked`、`expanded`）以附加标记形式出现在节点行末尾，因为它们是动作决策的关键依据。

\- 单节点 `name` 超过 200 字符截断并标注。



\### 4.4 AX Tree 的角色与 OOPIF 处理



\*\*AX Tree 不是动作后增量的主路径\*\*，但用于：



\- Crawling 阶段枚举一个状态的可用操作；

\- 计算 `semanticFingerprint`（prune 后 AX 树规范化 hash）；

\- MutationObserver 不可用（CSP 限制注入）时的降级感知路径。



\*\*跨域 iframe（OOPIF）必须使用 per-frame session\*\*。在页面 setup 阶段、`Page.navigate` \*\*之前\*\*，对 root session 发送：



```json

Target.setAutoAttach({

&#x20; "autoAttach": true,

&#x20; "waitForDebuggerOnStart": false,

&#x20; "flatten": true

})

```



`flatten: true` 使所有 attached target 共享同一条 WebSocket，通过命令中的 `sessionId` 字段路由。收到 `Target.attachedToTarget` 事件后，维护 `iframeTargetId → { sessionId, url }` 映射。对跨域 iframe 调用 `Accessibility.getFullAXTree` 时，\*\*使用 iframe 自己的 sessionId 发送，不传 `frameId`\*\*；对同源 iframe 仍用父 session 传 `frameId`。



\*\*`waitForDebuggerOnStart` 设为 `false`\*\*。设为 `true` 会暂停新 target 直到 `Runtime.runIfWaitingForDebugger`，在本地开发中如果漏发会导致 iframe 内容永远不加载。除非明确需要拦截 iframe 初始化，否则用 `false`。



\*\*Lazy frame fetching\*\*：不在每次全页 snapshot 时展开所有 OOPIF。只在任务实际进入某个 iframe（通过点击或 `ensureState` 到达该 frame 内状态）时，才对该 frame 建立感知。避免多个 iframe 同时展开带来的 CDP session 开销。



\### 4.5 注意点汇总



| 风险 | 处置 |

|---|---|

| Settle 过早，几何信息是动画中间态 | 等待活跃 CSS 动画完成 + `quietMs` 静默 |

| Settle 过晚，长轮询页面永远不静默 | `maxWaitMs` 硬上限 + `hitMaxWait` 标记 |

| 遮挡检测漏判 `pointer-events: none` | 先判 `pointer-events`，再做 `elementsFromPoint` |

| OOPIF AX Tree 取不到 | `Target.setAutoAttach({ flatten: true })` + per-frame session |

| MutationObserver 被 CSP 阻止 | 降级到 AX Tree 全量 + diff |

| 过滤 NOT\_ACTIONABLE 导致 LLM 误判元素不存在 | 保留节点，标注原因 |





\## 5. 执行层：raw CDP + 程序化执行



\### 5.1 执行模型



Program Executor 确定性执行 IR，逐条翻译为 CDP 命令，\*\*执行期间不调用 LLM\*\*。



\*\*`ensureState`\*\*：



1\. 计算当前状态的 `urlPattern + semanticFingerprint`；

2\. 匹配目标 `StateId` → 跳过；

3\. 不匹配 → 在状态图中查找从当前状态到目标状态的最短转移路径；

4\. 逐边执行 `OperationTemplate`，每步后重新计算指纹并验证到达预期状态；

5\. 图中没有可用路径 → 返回 `NO\_KNOWN\_PATH`，触发\*\*局部 Crawling 补图\*\*，不猜测。



\*\*`fill` / `invoke`\*\*：



1\. 从 Memory 解析 `opId` 对应的 `OperationTemplate`；

2\. 在当前状态的可交互节点中查找 `role + name` 唯一匹配；

3\. 多个匹配时用 `fallbackSelectors` 消歧；

4\. 执行前做\*\*行动性判定\*\*（复用感知层逻辑）；

5\. 执行 CDP 动作；

6\. 触发感知增量，验证是否发生预期转移。



\### 5.2 CDP 连接与命令



\- 通过 `http://127.0.0.1:<port>/json/version` 获取 `webSocketDebuggerUrl`，不使用裸 `devtools/browser` endpoint。

\- \*\*串行命令队列\*\*：本地单用户场景下，并发 CDP 命令不会带来吞吐收益，只会让错误归因复杂化。每条命令按顺序发送和等待，全局超时 `actionTimeoutMs: 5000`，导航单独 `navigationTimeoutMs: 30000`。

\- 连接断开时，所有 pending 命令立即 reject，标记 session 为 `disconnected`，主进程重启 Browser Host。



\### 5.3 动作执行策略



\*\*点击优先坐标点击\*\*（`Input.dispatchMouseEvent` 的 `mousePressed` + `mouseReleased`），使用感知层输出的 bounding box 中心坐标。坐标点击更接近真实用户行为，对依赖 `mousedown`/`mouseup` 的组件更可靠。



\*\*Fallback 顺序\*\*：



1\. 坐标点击；

2\. 坐标不可用（尺寸为零）→ `Runtime.evaluate` 执行 `element.click()`；

3\. 1 和 2 都失败且 role 支持键盘激活 → `Input.dispatchKeyEvent` 发送 `Enter` / `Space`。



\*\*点击前必须 `Page.bringToFront`\*\*。非 active tab 的坐标点击可能被浏览器忽略或触发意外行为。



\*\*输入\*\*：`Input.dispatchKeyEvent` 逐字符或短字符串发送，不要一次 `Input.insertText` 发送长文本（受控组件可能丢失中间状态）。清空用 `Meta+A` / `Ctrl+A` + `Backspace`。`textarea` 中的 `Enter` 是换行，提交需用 `Ctrl+Enter` / `Meta+Enter`。



\### 5.4 注意点汇总



| 风险 | 处置 |

|---|---|

| 非 active tab 坐标点击失效 | 点击前 `Page.bringToFront` |

| 受控组件丢失输入 | 逐字符 `dispatchKeyEvent` |

| 图中无路径时猜测选择器 | 返回 `NO\_KNOWN\_PATH`，触发局部补图 |

| 执行中调用 LLM 抵消收益 | 主干路径零 LLM 调用 |





\## 6. 失败修复与记忆更新



\### 6.1 修复触发



IR 中的 `branch` 标记 `onFalse: "REPAIR"`，或任一步执行返回不可恢复错误（`NO\_KNOWN\_PATH`、`REPLAY\_TARGET\_NOT\_FOUND`、行动性判定连续失败）。



\### 6.2 修复流程



1\. 对失败步骤的\*\*当前页面状态\*\*做一次感知（含行动性判定）；

2\. \*\*语义重定位优先\*\*：在当前状态的 AX 树 / 可交互节点中，按 `role + name` 重新查找目标；

3\. 语义重定位失败 → \*\*视觉兜底\*\*：对目标区域截图，裁剪到相关区域，返回文件路径给修复逻辑；仅在语义不可达时启用；

4\. 修复成功后：

&#x20;  - 更新 `OperationTemplate.target` 的 `fallbackSelectors` 或 `name`；

&#x20;  - 如果失败原因是图中缺少中间转移，将该转移补入图；

&#x20;  - 递增相关 `Transition.observedCount`；

5\. 修复动作写入 trace，但\*\*不生成孤立的一次性 skill\*\*——知识归入状态机图。



ActionEngine 的修复机制正是“execution failures trigger a vision-based re-grounding fallback that repairs the failed action and updates the memory”，视觉仅作为修复兜底，不是主感知路径。



\### 6.3 记忆更新的原子性



沿用 2.2 节的原子写入流程。每次修复后的更新递增 `version`，旧版本保留。修复失败（无法重新定位目标）时，\*\*不修改 Memory\*\*，返回 `REPAIR\_FAILED` 让上层决定是否降级到全量探索。



\### 6.4 注意点汇总



| 风险 | 处置 |

|---|---|

| 修复时直接跳到视觉，成本过高 | 语义重定位优先，视觉仅兜底 |

| 修复失败仍写入错误记忆 | 失败时不修改 Memory |

| 修复产生孤立 skill | 知识写入图，不另起产物 |





\## 7. 循环检测与停滞控制



\### 7.1 三维度检测



| 维度 | 检测对象 | 触发条件 | 动作 |

|---|---|---|---|

| \*\*动作哈希\*\* | 同一动作重复 | 连续 3 次相同 → 警告；5 次 → 中止 | 注入恢复提示 |

| \*\*语义指纹\*\* | 页面无实质变化 | 连续 2 次动作后 `semanticFingerprint` 不变 | `PAGE\_STALLED` |

| \*\*程序步进度\*\* | IR 执行位置 | 同一 `stepIndex` 重复执行 3 次仍未推进 | `PROGRAM\_STUCK` |



\*\*动作哈希归一化\*\*：`hash(toolName + "|" + normalize(input))`，去除时间戳，ref 中只保留角色部分，text 做前缀匹配。



\*\*程序步进度是状态机模式下的关键补充\*\*。纯动作哈希无法区分“在两个 step 之间反复振荡”和“真正卡在一个 step 上”。`PROGRAM\_STUCK` 触发时，修复策略是\*\*回退到该 step 之前的最后一个已验证状态\*\*，而不是盲目重试。



\### 7.2 恢复提示注入



触发后，Browser Host 构造结构化恢复建议，而不是把原始错误直接抛回：



```json

{

&#x20; "code": "PROGRAM\_STUCK",

&#x20; "message": "step 4 'login.submit' 连续 3 次执行后未推进",

&#x20; "recoverable": true,

&#x20; "suggestion": "检查是否有验证错误提示、提交按钮是否 disabled、是否有 modal 遮挡。建议先感知当前状态，再决定是否回退到 step 3 之前。"

}

```



\*\*建议必须是通用且安全的\*\*，不包含对具体网站业务逻辑的猜测。



\### 7.3 注意点汇总



| 风险 | 处置 |

|---|---|

| 阈值过激进，误伤正常确认动作 | 默认 3/5/2，可配置 |

| 只看动作哈希漏判程序振荡 | 增加程序步进度维度 |

| 恢复建议包含业务猜测 | 只给通用检查项 |





\## 8. 安全边界



\### 8.1 凭证：Vault 独立 CDP 注入



\*\*核心原则：密码和 token 永远不出现在 LLM 上下文、程序 IR、trace、日志或错误信息中。\*\*



实现方式：



1\. 凭证注册时由用户交互式输入，存入 OS keychain（macOS Keychain / Windows Credential Manager / Linux Secret Service）；

2\. 执行登录时，\*\*Vault 组件自己建立独立的 CDP 连接\*\*到浏览器；

3\. Vault \*\*从页面读取当前 origin\*\*，不信任 Agent 提供的 origin；

4\. 从 keychain 查找对应凭证，直接填入表单并提交；

5\. Agent 只收到 `"success"` 或 `"failed"`。



\*\*Vault 使用独立 CDP 连接，不复用 Agent 的 session\*\*。这保证即使 Agent 的上下文被完全暴露，凭证仍然安全。



`OperationTemplate` 中的 `fill` 动作使用 `secretRef: "{{VAR}}"`，Vault 解析实际值后直接注入 CDP 命令，\*\*不经过程序 IR 的可读字段，不进入 trace\*\*。



日志中所有 secret 替换为 `\[REDACTED]`，CDP 命令的 `text` 参数在 debug 日志中也必须 redact。



\### 8.2 URL 校验



本地开发场景\*\*不能一刀切封禁 localhost 和私网\*\*。采用 denylist + allow 覆盖：



| 类别 | 默认行为 |

|---|---|

| `localhost` / `127.0.0.1` / `\[::1]` | \*\*允许\*\* |

| 私有 IP（RFC 1918） | \*\*允许\*\*，记录 warn |

| `169.254.169.254` 等云元数据端点 | \*\*硬阻断\*\* |

| `file://` | 默认阻断，`allowFileUrls: true` 可开启 |

| `chrome://` / `devtools://` / `about:` | \*\*硬阻断\*\* |

| `javascript:` / `data:` | \*\*硬阻断\*\* |

| 非 HTTP(S) scheme | \*\*硬阻断\*\* |



\*\*校验必须在每次导航和每个子框架请求处执行\*\*。`Page.frameNavigated` 事件监听重定向和 iframe 加载，对每个新 URL 重新校验。



\### 8.3 下载与上传



默认禁止 Agent 触发下载（`Page.setDownloadBehavior: deny`）。上传路径限制在用户配置的 `allowedUploadDirs` 中。如果 Memory 中的某个操作会触发下载，Crawling 阶段标记 `destructive: true`，不自动执行。



\### 8.4 注意点汇总



| 风险 | 处置 |

|---|---|

| 凭证进入 LLM 或日志 | Vault 独立 CDP + `secretRef` + redact |

| Vault 信任 Agent 提供的 origin | 从页面读取 origin |

| SSRF 仅校验顶层导航 | 每个 frame/重定向重新校验 |

| 下载触发不可控 | 默认 deny + Crawling 标记 |





\## 9. 配置项



所有配置集中在 `\~/.codel/browser.json`，支持环境变量覆盖（`CODEL\_BROWSER\_\*`）。



```json

{

&#x20; "browser": {

&#x20;   "mode": "managed",

&#x20;   "browserPath": null,

&#x20;   "headless": false,

&#x20;   "cdpEndpoint": null,

&#x20;   "profileDir": "\~/.codel/browser-profile",

&#x20;   "viewport": { "width": 1280, "height": 800 }

&#x20; },

&#x20; "perception": {

&#x20;   "quietMs": 120,

&#x20;   "maxWaitMs": 2000,

&#x20;   "maxActiveAnimations": 3,

&#x20;   "maxNameLength": 200,

&#x20;   "actionability": {

&#x20;     "checkPointerEvents": true,

&#x20;     "checkOcclusion": true,

&#x20;     "checkDisabled": true,

&#x20;     "checkViewport": true

&#x20;   }

&#x20; },

&#x20; "execution": {

&#x20;   "actionTimeoutMs": 5000,

&#x20;   "navigationTimeoutMs": 30000,

&#x20;   "clickStrategy": "coordinate-first",

&#x20;   "maxProgramSteps": 40

&#x20; },

&#x20; "crawling": {

&#x20;   "maxDepth": 3,

&#x20;   "maxStates": 30,

&#x20;   "excludeDestructive": true

&#x20; },

&#x20; "memory": {

&#x20;   "dir": "\~/.codel/browser-memory",

&#x20;   "keepVersions": 5

&#x20; },

&#x20; "loopGuard": {

&#x20;   "repeatActionWarn": 3,

&#x20;   "repeatActionAbort": 5,

&#x20;   "stallSnapshotCount": 2,

&#x20;   "programStepStuck": 3

&#x20; },

&#x20; "security": {

&#x20;   "allowLocalhost": true,

&#x20;   "allowPrivateIP": true,

&#x20;   "allowFileUrls": false,

&#x20;   "allowDownloads": false,

&#x20;   "allowedUploadDirs": \[]

&#x20; }

}

```





\## 10. 实施顺序



\### Phase 1：可运行骨架 + 基础感知



1\. `config` + 跨平台 Chrome 路径解析（环境变量 → 平台默认路径 → `which`）；

2\. `session-manager`：启动 Chrome、`/json/version` 获取 ws URL、raw CDP 连接、`Page.enable` / `Runtime.enable` / `Accessibility.enable`；

3\. `perception` 基础版：`Accessibility.getFullAXTree` + prune + ref 分配 + 紧凑序列化；

4\. MCP Server 骨架：`browser\_navigate` + `browser\_snapshot`。



\*\*验收\*\*：Agent 能导航并拿到可读的页面语义快照。



\### Phase 2：双通道感知 + 动作执行



5\. `perception` 增量通道：MutationObserver 注入 + settle（`quietMs` / `maxWaitMs` / CSS 动画等待）+ 增量输出；

6\. `perception` 行动性判定：五维判定（可见性 / pointer-events / 遮挡 / disabled / 视口）；

7\. `executor`：`browser\_click` / `browser\_type` / `browser\_scroll` / `browser\_wait`，坐标点击优先；

8\. OOPIF 支持：`Target.setAutoAttach({ flatten: true })` + per-frame session + lazy frame fetching。



\*\*验收\*\*：动作后返回带行动性标记的增量；跨域 iframe 内可感知和操作。



\### Phase 3：State-Machine Memory + 双 Agent



9\. `state-memory`：图数据结构、per-origin 持久化、原子写入、版本管理；

10\. `crawling-agent`：入口裁剪 + BFS 探索 + 操作枚举 + destructive 排除 + 深度/状态数限制；

11\. `execution-agent`：单次合成程序 IR + `ensureState` 路径查找 + 确定性执行；

12\. `repair`：语义重定位优先 → 视觉兜底 → 记忆回写。



\*\*验收\*\*：同一 origin 第二次任务跳过 Crawling，合成阶段单次 LLM 调用；回放零规划调用。



\### Phase 4：安全 + 循环控制 + 缓存



13\. `vault`：OS keychain 集成 + 独立 CDP 连接 + origin 从页面读取；

14\. `loop-guard` 三维度：动作哈希 + 语义指纹 + 程序步进度；

15\. 合成程序缓存：`(origin, taskSignature)` → IR，命中跳过合成。



\*\*验收\*\*：登录流程中凭证不进入任何 Agent 可见上下文；缓存命中时端到端延迟在亚秒级。



\### Phase 5：跨平台加固



16\. Windows / Linux 启动路径、进程清理（`tree-kill` / `taskkill /T` / `pkill -P`）；

17\. Attach 模式（`cdpEndpoint`）：`/json/version` 获取 ws URL，禁止连接裸 browser endpoint；

18\. WSL 检测：Windows 侧 Chrome CDP 端口不可达时，提示用户配置端口转发或在 Windows 侧运行 Browser Host。



\*\*验收\*\*：三平台 CI 通过；Attach 模式可复用用户已有 Chrome 登录态，但不在其日常 tab 上直接操作。





\## 11. 实现时优先检查的 10 个点



1\. \*\*ref 或 selector 作为跨会话锚点\*\*：程序 IR 必须引用 `opId`，不是 ref 或 CSS selector。

2\. \*\*状态识别只用 URL\*\*：SPA 同 URL 多状态会混淆，必须联合语义指纹。

3\. \*\*图文件直接写正式文件\*\*：Browser Host 崩溃会导致 Memory 损坏，必须原子写入 + 版本回滚。

4\. \*\*OOPIF 从父 session 取 AX Tree\*\*：跨域 iframe 必须 per-frame session，`flatten: true`。

5\. \*\*`waitForDebuggerOnStart: true` 但漏发 `runIfWaitingForDebugger`\*\*：iframe 内容永远不加载，本地场景用 `false`。

6\. \*\*遮挡检测不做 `pointer-events` 预判\*\*：`pointer-events: none` 的顶层元素会被误判为可点击。

7\. \*\*`elementsFromPoint` 写成单数\*\*：复数版本才能区分“被遮挡”和“不在该点”。

8\. \*\*过滤 NOT\_ACTIONABLE 节点\*\*：LLM 会误判元素不存在，必须保留并标注原因。

9\. \*\*程序执行中调用 LLM\*\*：主干路径零 LLM 调用是收益来源，任何运行时调用都会抵消收益。

10\. \*\*Vault 信任 Agent 提供的 origin\*\*：必须从页面读取当前 origin，防止凭证被导向错误站点。





\*\*一句话总结本方案的设计意图\*\*：第一次访问一个 origin 时，Crawling Agent 学习“这个应用如何工作”，固化为可更新的状态机记忆；之后的任务由 Execution Agent 在单次规划中合成确定性程序，Program Executor 零 LLM 调用执行；感知只报告“动作改变了什么、变了的东西能不能点”；凭证从 keychain 经独立 CDP 直连浏览器，LLM 全程不接触明文。

