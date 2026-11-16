# 山海烛龙 · 项目演进复盘（面试版）

> 本文从**仓库自身留下的证据**（260 次提交、85 篇 ADR、872 个 TS/TSX 文件、354 个测试文件）反向重建项目的建立过程、关键问题与解法。
> 用途：面试自述、复盘答辩、"这个项目你到底做了什么"的追问弹药。
> 生成时间：2026-11-14（对齐最后一次提交 `763d8ec`）。

---

## 0. 一句话定位

**山海烛龙**是一个**完全本地、零云端依赖**的桌面级 AI 编码 Agent（Electron 33 桌面端 + CLI + 守护进程），
由 **15 个 workspace 包**组成（`kernel / storage / contracts / cli / desktop / guard / providers / tools-builtin /
retrieval / plugins / telemetry / remote / browser-agent / config` + `apps/renderer`）。

自研部分（不是套壳）：Agent 编排内核、多通道混合检索、工具治理、权限守卫、上下文治理、记忆系统、
快照回退、MCP 接入、声明式 UI 协议、飞书远程控制层、浏览器智能体。

---

## 1. 项目是怎么"长"出来的：六个阶段

时间线来自 `git log --reverse --date=short`（首条提交 2026-09-25，最后一条 2026-11-14，约 7 周）。

### 阶段 0 · 地基审计（09-25 ~ 09-26）——"先把地基砸实"

起点不是"写功能"，而是一次**全面审计**（`AUDIT-01`）后的偿债。

| 问题 | 解法 | 证据 |
|---|---|---|
| Windows 下 CI 门禁**假绿**（脚本出错却通过） | 修脚本 + 清零全仓 BOM | `FIX-01 / P0` |
| barrel 重复导出、registry 错位转出 | 收敛导出面 | `FIX-02` |
| 跨包导入漂移 `TS2305` 70 → 0 | 分批按错误码清零 | `FIX-03 / P1-a` |
| `import type` 被当值使用 `TS1361` 33 → 0 | 同上 | `FIX-04 / P1-b` |
| 缺失导入 `TS2304` 102 → 0、`TS2339` 46 → 1 | 同上 | `FIX-05 / P1-c` |
| index-signature 点访问 `TS4111` **301 → 0** | 同上 | `FIX-06 / P1-d` |
| 测试失败 35 → 0、lint errors 78 → 0 | 六包 268/268 绿 | `FIX-14 / FIX-15` |

**里程碑**：`pnpm verify` 历史首次全绿（`DEC-01` / `8cd3acd`）。

> 面试可讲的点：**不是先造功能再补质量，而是先量化债（按 TS 错误码分类、按包统计测试失败），再按"能立刻解锁后续工作"排序偿还**。301 条 `TS4111` 一次性清零，直接让跨包类型契约变成可用地基。

### 阶段 1 · 决策制度化（09-26 ~ 09-28）——让项目"可被 AI 协作"

最大胆的一步：**给自己上 ADR 制度**。

- `ADR-0001` 定义了 ADR 规范：编号永不复用/重排、五段式（背景/备选项/决策/后果/关联）、**已采纳即不可变**（推翻只能新增 ADR 并改旧条状态）、决策必须回写 `SPEC.md` 并递增版本号。
- 配套 `docs/QUESTIONS.md`（QQ-0001~QQ-0008 人类裁决登记）与 `PROGRESS.md`（逐节进度快照）。
- 关键论证在 ADR-0001 里写得很清楚：**项目由 LLM 参与实现**，没有决策溯源，后来者（模型/人）无法判断"当前代码为什么是这样"。

**这一步的价值被后续反复兑现**：整个项目 85 篇 ADR 成了唯一可信的"为什么"，成为面试时最硬的细节弹药。

### 阶段 2 · 铲除"静默假实现"（09-27 ~ 09-29）——本项目最亮的技术价值观

`ADR-0018` 是我认为最能体现工程判断力的一条。

**问题**：审计发现两处被标记为 done 的能力其实是占位，而且**占位方式是静默产出错误结果**（比抛错危险得多）：
1. `ApiEmbeddingAdapter.embed()` 恒返回常量向量 `1/√dims` —— 所有向量余弦相似度恒为 1，语义检索返回"看似合理但完全无关"的结果且**零报错**；
2. `NOOP_RG_ADAPTER_FACTORY.search()` 是空 generator —— 三通道检索实际只剩语法通道一路。

**人类裁决**：`(a) 现在就接真 + (b) 占位改显式抛错 + (c) 负向断言测试` 三条全采纳。

**落地手法**：
- `RgAdapter`：真实 `spawn`（无 shell 直连二进制）、`rg --json` NDJSON 流式解析（`StringDecoder` 增量解码 + 跨 chunk 残行拼接 + bytes base64 形态）、**字节偏移→字符列号换算（中文行不错位）**、退出码语义（0 命中 / 1 无命中 / ≥2 抛错）、`maxResults` 达上限 kill 提前终止、三层二进制定位（env → well-known → PATH 扫描，激活 `'fallback'` 枚举）。`NOOP_*` 工厂**物理删除**。
- `ApiEmbeddingAdapter`：真实 `POST /v1/embeddings` + 响应校验 + **维度不匹配抛 `EmbeddingDimMismatchError`，严禁零填充/截断** + L2 归一化 + `maxBatch=100` 串行分批保序 + HTTP 状态到错误分类映射。
- **红线**：三条负向断言——无 transport 必须抛错；不同输入的输出向量余弦相似度必须 < 1−1e-9；输出不得等于 `1/√dims` 常量形态。

> 面试可讲的点：**"静默失败"比崩溃更危险**。行业常见做法是包一层 fallback 让它"看起来能用"，我选的是"删掉假路径 + 用负向断言把它变成不可回归的可执行契约"。

同期还有一整条"装配缺口谱系"被逐个接真（`B-01~B-04` / `A-1~A-3`，ADR-0020~0024）：`ShadowGit.gc()`、`FileWatcher`、`RG_ADAPTER_FACTORY` 进 runtime bootstrap、semantic 通道 runtime 装配、`retrieval_search` 工具落地、`ToolServices` 类型守门。

### 阶段 3 · 端到端打通（09-29 ~ 10-13）——从"模块存在"到"软件能用"

一条典型的 **V 线**：

| 提交 | 意义 |
|---|---|
| `F-1/F-2` | `pnpm build` 真出 JS、`bootstrapRuntime` 提到 kernel、`shanhai run` 真接 Orchestrator/Provider —— **"让软件真能用"** |
| `G-1` | `~/.shanhai/config.json` 持久化 + `config` 命令组 + `session list/show` 真接 SQLite |
| `H-1~H-3` | MCP 三层接真：stdio 真接 → HTTP(SSE/streamable_http) 真接（引入官方 SDK + `McpSdkAdapter` 抽象）→ prompts → SlashCommand 映射 |
| `J 线` | PromptBuilder 接线、工具 schema 复活、working memory、memory.recall、stageDetector + loopGuard、**多轮 LLM-tool 消息回填**、context overflow 保护、usage 真值化、cacheControl 透传、Anthropic Messages API 真接、HTTP-recording E2E |

同期完成 M5 系列 20+ 张卡：会话历史管理、任务面板 UI、权限规则 UI、Dashboard v2、Trace 浏览器（火焰图 + span 下钻）、skills loader、slash commands、skill classifier、semantic indexer、chunker、daemon、taskqueue/croner 调度、全局费用熔断、崩溃现场捕获 + 自动重启、session_lock 会话级互斥 + 心跳。

### 阶段 4 · 桌面端与渲染重构（10-13 ~ 10-14）——工程深度最高的一段

**4.1 better-sqlite3 双 ABI 隔离（ADR-0073 → ADR-0074）**

Electron 33（ABI 130）与 Node（ABI 127）的 `.node` 二进制不兼容，直接 `ERR_DLOPEN_FAILED`。

- ADR-0073 先做**阻塞发现**：prebuild-install 无 Electron prebuilt、node-gyp 12 + VS BuildTools NPE、pnpm 11 symlink 漂移；给出 a/b/c 三路径。
- 用户实测**推翻了原判断**（"v12.x 也不发 electron prebuilt"，误判撤回）→ 改走装 VS Community 2022。
- ADR-0074 定案**双轨方案**：
  - `rebuild-electron.cjs` 切 `@electron/rebuild` 真本地编译；
  - **关键修复**：@electron/rebuild 实际把 `.node` 覆盖到 **`.pnpm` 共享目录**（pnpm 11 isolated linker 决定，desktop 包根本没有独立物理副本）——v1.81 假设的路径是错的；
  - **双 ABI 隔离守门**：拷 Electron ABI 到 `.cache/` 永久缓存 + 从 backup 还原 Node ABI，否则 `pnpm --filter @shanhai/storage test` 全挂；
  - `restore-node-abi` 子命令兜底 SIGKILL（不触发 exit 监听器）；
  - `electron-main.cjs` IIFE swap hook（`process.type === 'browser'` 守卫）+ 五路信号恢复。

**4.2 Renderer 阶段 A→C+ 渐进重构**

A（tokens 抽离 / styles 拆 7 个职责文件 / 共享组件抽取 / AppProps 拆 8 个 hook / 布局自适应 3 档断点）
→ B（IPC envelope 统一 + preload 白名单 + `RouterSink` 抽象 + runtime session 事件真接 `IpcRouter.route()`）
→ C（vanilla store 接入）
→ C+（**8 域 domain store**：session / task / mcp / permission / history / skills / dashboard / trace）
→ **e2e pipeline 验证**（虚拟 webContents + 8 store 全链路，ADR-0080）

**4.3 一条典型的"复杂度治理"链**：`dispatchRendererEvent` 抽离使 e2e 复杂度 **23 → 15**；panel hooks 抽到 `hooks/panels/`（ADR-0082）；`biome lint` 全清 **166 → 0** + 认知复杂度重构。

### 阶段 5 · 质量治理与记忆系统（10-15 ~ 10-22）

**5.1 工具调用治理（ADR-0085）—— 全项目最"有数据支撑"的一条**

上下文是：用户在 desktop 端做长任务/软件开发，发现 **LLM 选工具不准、调用乱、失败率高**。
没有靠感觉拍脑袋，而是**直接查生产 DB 拉指标**：

| Session | LLM 调用次数 | 累计 prompt tokens | 现象 |
|---|---|---|---|
| "哈哈哈"（闲聊） | 1 | 9,910 | 健康 |
| "试 run_command" | **30** | **443,464** | 反复盲调，30 次 0 成功 |
| "你好" | 6 | 62,037 | 反复尝试 `read_file` |
| "有什么作用" | 7 | 78,944 | 反复 `ask_user` + thinking 失败 |

诊断出三个痛点：**准确性差**（每次 LLM 都看到 38 个工具，实际只需 6-8 个，靠 name 字符串相似度挑）、**成功率低**（参数填错 → 工具拒绝 → 模型看不到自救路径 → 盲试，每次烧 2000+ tokens）、**合理性弱**（LoopGuard 只能事后拦截，不能事前引导）。

方案是**6 层叠加**，每层独立可上线、独立可度量：
> Layer 1 阶段门控（read-before-write 前置不变量）→ Layer 2 schema 瘦身 + `whenToUse` 摘要 → Layer 3 上下文感知工具子集 → Layer 4 工作流模板注入 → Layer 5 失败自救库 → Layer 6 任务后自评反馈下一轮

**5.2 上下文治理的持续演进**（这几轮是典型的"用数据驱动迭代"）

- `Cache Prefix` **单断点策略**改造（`P0-1 ~ P0-4b`）
- **ADR-0086 缓存前缀诊断插桩 + 「前缀命中率」口径修正** —— 承认此前指标算错了，重定义口径
- **剥离内联思维链**，避免历史推理反复注入上下文
- 工具结果**头尾截断** + grep 大结果**外置**并聚合摘要
- 落盘裁剪从"硬裁"改为**锚点式折叠**，保留全部 user 消息与最近轮次
- 上下文窗口按模型卡解析 + **CJK 感知 token 估算**（中文场景不能按 4 字符/token 估）

**5.3 记忆系统 V2**（`docs/DESIGN-MEMORY-V2.md`）：召回引擎 / 记忆包 / 归因治理 / 独立守护进程。
配套修掉一个很有代表性的误判：**中文长句被高熵检测误判为密钥**，改为 `memory_write` 补 `__raw` 兜底并收紧 schema。

### 阶段 6 · 权限、快照回退与远程控制（10-23 ~ 11-14）——从"能跑"到"敢用"

- **权限审批三档**（放开 / 平衡 / 严格）：引入**灰色区分类器**（LLM 判定）+ 操作类别键 + run 级放行 + 权限决策审计；放开模式零弹窗，平衡模式**按目录沉淀越界授权**。
- **checkpoint 快照与回退**：三方合并基线改为"目标点之后的最近完整轮"；支持**回退到 `ask_user` 提问点并重新作答**；修复回退点误列他处文件、提问点越界回退。
- **`ask_user` 生命周期**：超时放宽到 **24h** + 挂起记录**跨重启恢复** + 卡片最小化 + "其他（自行输入）"。
- **上下文与并发**：运行中输入支持**插话与排队恢复**（不再静默丢弃）+ 同会话串行化 + 会话级待发送队列；多会话并行后台执行 + 侧栏运行徽标。
- **ADR-0087 飞书远程控制层（v1）**：手机下发任务 / 远程 `ask_user` / 远程权限审批 / 任务书审核。工程细节值得讲：飞书审批**幂等回放**，并**改为先 ack 后释放挂起调用**（避免回调重入导致重复释放）。
- **ADR-0088 声明式 UI（ViewSpec 契约与三端渲染）**：资源卡 / 结构化视图 / 本地资源协议。
- **浏览器智能体包**：raw CDP + 状态机记忆 + 确定性执行（不走 Playwright 高层 API，为可控性）。

---

## 2. 我认为最值得讲的 8 个技术亮点

| # | 亮点 | 一句话讲法 | 佐证 |
|---|---|---|---|
| 1 | **ADR 决策制度** | 85 篇不可变 ADR + SPEC 回写 + PROGRESS 快照，让"为什么"可审计 | `ADR-0001` |
| 2 | **静默假实现治理** | 占位不包 fallback，而是删路径 + 抛错 + 负向断言红线 | `ADR-0018` |
| 3 | **多通道混合检索** | lexical / syntax / semantic 三通道 + RRF 融合 + 权重可配，检索基座自建 | `ADR-0022/0023/0057` |
| 4 | **双 ABI 隔离工程** | pnpm isolated linker 下 `.node` 物理路径真相 + swap hook + 缓存 + 还原命令 | `ADR-0073/0074` |
| 5 | **工具调用六层治理** | 用生产 DB 指标定位问题，用 6 层独立可度量方案治理 | `ADR-0085` |
| 6 | **上下文治理纵深** | 口径修正 / 思维链剥离 / 头尾截断 / 外置 / 锚点折叠 / CJK token 估算 | `ADR-0086` + 多轮提交 |
| 7 | **权限三档 + 灰色区分类** | 规则可解释、可启停、可试算；LLM 只判灰区，其余走确定性规则 | 2026-11-02/11-07/11-13 |
| 8 | **声明式 UI + 三端渲染** | ViewSpec 契约统一 CLI / Renderer / 远程三端展示 | `ADR-0088` |

---

## 3. 面试问答准备（Q → A）

**Q1：这个项目你最大的技术难点是什么？**
答：不是某个功能，而是**"让一个由 AI 参与实现的大型代码库保持可信"**。具体落成三件事：
(1) 用 ADR 把每次架构裁决固化成不可变历史；
(2) 用**负向断言测试**消灭"静默假实现"——发现 embedding 恒返回常量向量后，我没有包 fallback，而是删掉占位路径并加三条断言（余弦相似度 < 1−1e-9、不得等于 `1/√dims`）让它不可回归；
(3) 用 `pnpm verify` 做统一门禁（ABI / boundaries / biome / test），并在 Windows 上专门修过一次"门禁假绿"。

**Q2：你怎么保证大重构不塌方？**
答：分阶段 + 每阶段独立可验证。Renderer 重构是 A→B→C→C+ 的递进：先纯重构（抽 tokens/样式/组件/hook）不改行为，再统一 IPC envelope，再接 store，再分域接 store，最后用**虚拟 webContents + 8 域 store 的 e2e pipeline** 全链路验证（ADR-0080）。并且把 `main.tsx` 里 13 个渲染断言下沉到 `panels.test.tsx`，让测试跟着职责走。

**Q3：说一个你判断失误、被实证推翻的技术决策。**
答：ADR-0073 里我曾判断"升级 better-sqlite3 到 12.x 就能拿到 Electron prebuilt"，用户实测发现 **v12.x 也不发 electron prebuilt**，这个误判被撤回，改走装 VS Community 2022 本地编译（ADR-0074）。也是这次踩坑让我拿到了真正的认知：**pnpm 11 的 isolated linker 下，@electron/rebuild 的产物落在 `.pnpm` 共享目录，desktop 包根本没有自己独立的 better-sqlite3 物理副本**——这个路径真相是靠实证撞出来的，不是靠推断。

**Q4：为什么要写 85 篇 ADR，不嫌重吗？**
答：因为这个项目的实现方包含 LLM。ADR-0001 里我明确写了动机：**没有决策溯源，后来者无法判断"当前代码为什么是这样"**。实践上 ADR 确实在起作用——ADR-0025 的"卫生卡"模式（codemod 物理清除 + lint warning 物理消除）被复用了十几次；ADR-0086 甚至专门用来"修正此前算错的前缀命中率口径"，承认错误本身就是资产。

**Q5：这个项目有什么技术上的"未完成"？**
答：诚实讲三处：
(1) ripgrep 二进制三平台随包下载仍未完成（当前靠 env / well-known / PATH 三层定位兜底，已激活 `'fallback'` 枚举）；
(2) 本地 ONNX embedding 通道未接真（bootstrap 优雅降级到 Mock，语义通道 degraded，词法+语法正常）；
(3) `pnpm dev` 与 `pnpm verify` 因 ABI 互斥，需串行封装。

**Q6：如果给你两周继续做，你会先做什么？**
答：先做 **CI 卡固化 rebuild + 桌面端首启流水线**（目前只在本地手工跑通），再把 ADR-0085 的 6 层治理的**度量口径自动化**（现在基线是推断值，目标是一次挑对 >85%、成功率 >92%、<8 调/任务），最后是本地 ONNX embedding 落地以摘掉语义通道降级。

---

## 4. 面试自述模板（60 秒版）

> 我做了一个完全本地、零云端的桌面级 AI 编码 Agent，叫**山海烛龙**，Electron + CLI + 守护进程三端，15 个 workspace 包，872 个 TS 文件、354 个测试文件、260 次提交、85 篇架构决策记录。
>
> 这个项目最有价值的部分不是功能清单，而是**工程治理**。举三个例子：
> 第一，审计时我发现两处被标记完成的能力其实是**静默假实现**——语义 embedding 恒返回常量向量、检索通道是空 generator，都不报错。我没有包一层 fallback，而是删掉占位路径、改显式抛错，并加了三条**负向断言测试**（向量余弦相似度必须 < 1−1e-9 等），把"不允许退化回占位"变成可执行契约。
> 第二，我用 ADR 制度管理了 85 次架构裁决，每条不可变、必须写清备选项与代价。这解决的是一个具体问题：**这个项目的实现方包含 LLM**，没有决策溯源就无法判断"当前代码为什么是这样"。
> 第三，我做过多通道混合检索（词法+语义+向量融合）、Electron/Node 双 ABI 隔离、工具调用的六层治理、审批三档权限 + 灰色区 LLM 分类、checkpoint 快照回退、飞书远程控制、声明式 UI 协议。
>
> 我个人最有成就感的点，是把**"看起来能用"和"真的能用"**这条线划清楚，并且用可执行的断言把它守住。

---

## 5. 证据索引（供追问时当场翻）

| 想讲的主题 | 去看 |
|---|---|
| 决策制度怎么定的 | `docs/adr/0001-record-architecture-decisions.md` |
| 静默假实现怎么处置 | `docs/adr/0018-eliminate-silent-placeholder-implementations.md` |
| Electron/Node ABI 隔离 | `docs/adr/0073-*`、`docs/adr/0074-*` |
| 工具调用治理（带实测数据） | `docs/adr/0085-tool-accuracy-success-reasonableness.md` |
| 缓存指标口径修正 | `docs/adr/0086-cache-diag-prefix-diagnosis-and-metric-fix.md` |
| 远程控制层 | `docs/adr/0087-remote-feishu-bridge.md` |
| 声明式 UI | `docs/adr/0088-declarative-ui-viewspec.md` |
| 浏览器智能体 | `docs/BROWSER_AGENT.md` |
| 记忆系统 V2 | `docs/DESIGN-MEMORY-V2.md` |
| 界面设计语言 | `DESIGN_SPEC.md` |
| 未完成项与多会话方案 | `docs/GAP-ANALYSIS.md`、`docs/PLAN-multi-session-parallel.md`、`docs/PLAN-REMAINING-46.md` |

> 追问时最有力的证据是 **ADR 里的"备选方案（拒绝）"段落**——它记录了每条路没走通的**具体原因**（如 ADR-0074 拒绝 `utilityProcess fork pattern` 的理由是 storage 是跨进程公共库、下沉会破坏工程结构）。这比"我用了 X 技术"能证明得多。
