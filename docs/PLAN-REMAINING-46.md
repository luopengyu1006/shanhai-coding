# PLAN · 剩余 46 张未勾选卡的逐卡可执行拆解

> **上游文档**：`docs/GAP-ANALYSIS.md`（差距分析）· `SPEC.md` §19（唯一执行清单，v1.89，已从工作区移除，见 git 历史）
> **证据基线**：git HEAD `8cc7c8b` · 179 commits · vitest 207 文件 / 3007 passed（PROGRESS §93.3）
> **拆解对象**：SPEC §19 中 **46 张未勾选卡**（147/193 已勾选）
>
> **⚠️ 工具限制声明**：撰写时 `grep` / `codeintel_symbols` / `glob`（brace 展开）在本仓均失效。以下结论基于**定向 `read_file` + `glob` 单模式 + git 实测**，非符号级扫描。每张卡标注了 **[已验证]**（我直接读过代码）/ **[文档推断]**（仅 SPEC/PROGRESS 有记载）。
>
> **⚠️ 已知文档矛盾**：本文件记录的三条修正**尚未回写** `docs/GAP-ANALYSIS.md`（见 §1）。按 QQ-0003 / §0.1 硬规则 10，回写应与本文件同批提交。

---

## 0. 如何使用这份拆解

**每个编号单元 = 一次可提交变更**（对齐 §0.1 硬规则 9「单卡做窄」）。每个单元遵循同一模板：

| 字段 | 含义 |
|---|---|
| **交付物** | 具体文件/接口，落到包级别 |
| **验收** | 可执行命令或可断言的测试名——不写「跑通」这类不可验证的话 |
| **依赖** | 必须先完成的卡 |
| **边界** | 本卡**明确不做**什么（防范围膨胀，这是本仓 §0.1 反复强调的纪律） |
| **估算** | 人日（含测试），粗估非承诺 |

**硬性纪律（沿用仓库既有约定）**：
1. 每单元独立 PR，独立 SPEC 勾选，不合并
2. 不加 `biome-ignore` 抑制（ADR-0025 纪律），改源码
3. 每单元必须 `pnpm verify` 绿
4. 涉及架构决策先写 ADR → 回写 SPEC → 更新 §20.2/20.3 → 递增文档版本（ADR-0001 四步）

---

## 1. 对 GAP-ANALYSIS.md 的三条修正

拆解过程中读代码发现 GAP-ANALYSIS 有三处**结论需要修正**，直接影响工作量估算：

### 修正 1 · M4-07 HookRegistry **机制已存在**，不是「未落地」

`packages/plugins/src/hook-registry.ts`（301 行 / 11.1KB）**[已验证]** 已实现：
- SPEC §9.7 **全部 21 个 HookPoint**
- 同点 hook 按 priority 降序串行
- 任一 hook 返回 `block` → 立即停止
- 超时默认 `5000ms` → 视为 `continue` 并回调 `onTimeout` 上报 telemetry
- `tool.call.before` 的 payload replace 能力

**GAP-ANALYSIS 原表述「HookRegistry 未落地」不准确。** M4-07 的真实缺口是三小块（见 §3.1）：**内核未接线** + **内置 hook 未迁移** + **与 kernel 现有机制并存**。

### 修正 2 · 存在**两套并存的 hook 机制**（架构隐患）

`kernel/src/tools/tool-pipeline.ts` 自带一套独立接口 **[已验证]**：

```ts
export interface ToolPipelineHooks {
  before?(ctx: ToolExecutionContext, args: unknown): Promise<void> | void;
  after?(ctx: ToolExecutionContext, result: unknown): Promise<void> | void;
}
```

这与 `HookRegistry` 是**竞争机制**。SPEC §9.7 只承认后者。这不是功能缺失，是**双份真相**——一旦外部插件按 SPEC 文档接入 HookRegistry，它拦不到 kernel 内部的 `ToolPipelineHooks` 路径。

> **处置建议**：`ToolPipelineHooks` 降级为 HookRegistry 在 kernel 侧的内部适配层（单向委托），保留兼容但不新增调用点。这条应作为 M4-07-a 的**前置**，否则插件生态上线即踩坑。

### 修正 3 · 视觉闭环的**契约层已就绪**，比预估省事

GAP-ANALYSIS 称 M4-14「从零开始」偏重。实测 **[已验证]**：

- `contracts/types/message.ts` 的 `ContentPart` **已含** `{ type:'image'; mimeType; data; source: ImageSource }`
- `ImageSource` **已枚举** `'user_upload' | 'screenshot' | 'clipboard' | 'browser_preview'` —— 四个来源都已预留
- `contracts/types/llm.ts` 的 `LlmMessagePart` **已含** `{ type:'image'; mimeType; data }`

**结论**：截图/图片在**类型契约层已打通**，M4-14 的真实缺口在 **provider 侧序列化 + 截图产出 + 回路编排**三段，不含契约建模。**M4-18（图片输入）因此成本远低于直觉**——不需要碰 contracts。

同理，`loop-guard.ts` **已实现 `oscillation` 模式**（同 path 内容 hash A→B→A）**[已验证]**，M4-16 只需**新增视觉判据**（截图 hash 而非文件 hash），而非新建机制。

---

## 2. 依赖图与波次

```
W0 止血 ────────────────────────────────────────────────
  T-1 修 grep/codeintel/glob   （非 §19 卡，但阻塞一切）

W1 机制接线 ─────────────────────────────────────────────
  M4-07 ──┬─ a 收敛 ToolPipelineHooks + 内核接线
          └─ b 21 HookPoint 全量触发点补齐
  M4-08（依赖 M4-07-a）

W2 浏览器与网络 ──────────────────────────────────────────
  M4-12（Playwright + BrowserService）── 无前置
  M4-13（9 browser_* 工具 + http/web）── 依赖 M4-12

W3 视觉闭环 ──────────────────────────────────────────────
  M4-18（图片输入）── 依赖 M4-14 的 provider 侧 image 序列化
  M4-14（截图→vision→迭代）── 依赖 M4-13 + M4-18 的序列化
  M4-15（预览面板）── 依赖 M4-12
  M4-16（视觉 oscillation）── 依赖 M4-14
  M4-19（Eval 视觉/safety 用例）── 依赖 M4-14

W4 输入通道 ──────────────────────────────────────────────
  M4-17（语音输入）── 独立，可并行

W5 生态 ──────────────────────────────────────────────────
  M6-13（PLUGIN_GUIDE + 示例插件/Skill）── 依赖 M4-07-a

W6 可靠性验收 ────────────────────────────────────────────
  S-1..S-6（M5 组 6 张）── 多数依赖既有 checkpoint/daemon 机制

W7 打包与资源 ────────────────────────────────────────────
  M6-03（rg/WASM 资源）── 独立
  M6-04（embedding 下载器）── 依赖 M3-02
  M6-07（DB 备份）── 独立

W8 首启与打磨 ────────────────────────────────────────────
  M6-05（首启引导）── 依赖 M6-03/M6-04 的降级态
  M6-06 / M6-07
  M6-08 → M6-09 → M6-14（i18n → 主题 → 无障碍，链式）

W9 文档与性能 ────────────────────────────────────────────
  M6-11 / M6-12 / M6-15

W10 端到端验收 ───────────────────────────────────────────
  M4-20（Playwright E2E 5 路径）── 依赖 M4-15
  M6-16（三平台手工）── 依赖 M6-15
  A-1..A-6（M6 最终验收 6 张）── 依赖以上全部
```

**并行度**：W2 的 M4-12、W4 的 M4-17、W7 的 M6-03/M6-07、W9 的 M6-11/M6-12 **互不依赖**，可同时开工。

---

## 3. 逐卡拆解

> 编号规则：`M4-07-a` = 卡 M4-07 的第一个可提交单元。

### W1 · M4-07 HookRegistry 全量收口 `§9.7`

#### M4-07-a · 收敛双套 hook 机制 + kernel 接线 · **1.5 人日** · [已验证]

- **交付物**
  - `packages/kernel/src/tools/tool-pipeline.ts`：`ToolPipelineHooks` 改为委托 HookRegistry 的内部适配器；停止新增直接调用点
  - `packages/kernel/src/runtime/bootstrap-runtime.ts`：装配时注入 HookRegistry 实例
  - `packages/plugins/src/index.ts`：HookRegistry 纳入公开 barrel
- **验收**：`packages/kernel/src/tools/tool-pipeline.hook-delegation.test.ts` 通过——断言 `ToolPipelineHooks.before` 触发的 handler 能被 `HookRegistry.run('tool.call.before')` 观察到，且优先级顺序正确
- **依赖**：T-1（工具修复，便于验证）
- **边界**：不改 21 个 HookPoint 的枚举与 payload 契约（那属于 M4-07-b）；不引入插件管理 UI（M4-08）
- **ADR**：需 ADR（消除双份真相属架构决策）

#### M4-07-b · 21 个 HookPoint 全量触发点补齐 · **3 人日** · [文档推断]

- **交付物**：`orchestrator.ts` / `tool-pipeline.ts` / `context-compactor.ts` 中补齐缺失触发点，逐点对齐 §9.7 清单
- **验收**：`hook-registry.coverage.test.ts`——**遍历全部 21 个 HookPoint，断言每个至少被触发一次**（这是唯一能防止「声称接线实则没接」的断言，直接呼应 QQ-0003 教训）
- **依赖**：M4-07-a
- **边界**：内置 hook 迁移单独走 M4-07-c

#### M4-07-c · 内置 hook 迁移 + 超时保护接线 · **2 人日** · [文档推断]

- **交付物**：现存散落的内置 hook 全部改注册到 HookRegistry；`onTimeout` 接进 telemetry trace
- **验收**：内置 hook 迁移前后**行为等价**的回归测试 + 一个「hook 超时 5000ms 后视为 continue 且产生 `hook_timeout` 事件」的测试
- **依赖**：M4-07-b

---

### W1 · M4-08 插件管理 UI `§19`

#### M4-08 · 插件管理面板 · **4 人日** · [文档推断]

- **交付物**：`apps/renderer/src/components/` 新增 `plugin-panel/`（列表、权限展示、信任开关、启用/禁用、热重载、错误态）+ desktop IPC 三 channel + preload 白名单同步
- **验收**：①「未信任插件不加载」负向测试；② 热重载改文件后 UI 自动刷新；③ renderer 组件测试（沿用现有 store 测试模式）
- **依赖**：M4-07-a（插件需先能注册）
- **边界**：不做插件市场/远程分发

---

### W2 · M4-12 Browser Host 接线（路线修正：ADR-0090）

> **2026-11-17 路线修正**：原 M4-12「Playwright + BrowserService」不再执行。
> `packages/browser-agent` 已实现 raw CDP + 状态机记忆 + 确定性执行（20 个测试文件 / 109 用例，含真实 Chrome 集成测试）。
> 本波次改为「把已有 Browser Host 接进产品」；Playwright 仅保留为测试工具链（如未来需要），不进入产品运行时。

#### M4-12-a · 默认 MCP 注册 + 启动解析 · **1.5 人日** · ✅ 已完成

- **交付物**：`ensureBrowserServer()` + `resolveBrowserHostLaunch()`（`packages/plugins`）；desktop / CLI 读取 `mcp.json` 后自动注入 `id: "browser"`（已存在则原样保留）；dev 指向 `packages/browser-agent/dist/mcp/main.js`，打包态指向 `resources/browser-host/main.mjs`；Electron 用 `process.execPath + ELECTRON_RUN_AS_NODE=1` 启动
- **验收**：① 全新 `mcp.json` 自动出现 browser server；② 用户已有配置不被覆盖；③ 打包产物可启动 Browser Host
- **边界**：不做进程内 `BrowserService`（保持 MCP 子进程边界）

#### M4-12-b · Watchdog + 权限分级 + 状态可见 · **2 人日** · ✅ 已完成

- **交付物**：`StdioMcpClient` 对已连接过的子进程异常退出做最多 3 次退避重启（1s/2s/4s），状态 `reconnecting`；`McpBridge.status()` 读实时状态；`browser_click/type` → network、`browser_run/learn` → destructive、只读工具 → readonly
- **验收**：① 子进程崩溃后自动恢复；② 预算耗尽转 `error` 且 UI 可见；③ 权限映射回归断言
- **依赖**：M4-12-a

---

### W2 · M4-13 工具层

#### M4-13-a · `http_request` + 域名白名单 · **2 人日**

- **交付物**：`tools-builtin` 新增 `http_request` 工具 + 白名单解析（与 Guard 权限体系对接）
- **验收**：白名单**放行/拒绝双向**测试 + 拒绝时错误信息可操作
- **边界**：不做 web_fetch/web_search（本卡 b/c）

#### M4-13-b · `web_fetch` + `web_search` · **2 人日**

- **交付物**：两个工具；`web_fetch` 复用 artifact 外置机制防上下文爆炸
- **验收**：大页面走 artifact 外置、返回 `truncatedMeta` 的测试

#### M4-13-c · `browser_*` 工具面与工作流入口 · **1.5 人日** · ✅ 已完成

- **交付物**：`packages/browser-agent` 共 17 个 MCP 工具（guide/task/upload/navigate/snapshot/click/type/press/scroll/wait/learn/frames/plan/run/memory/vault/status）；`browser_guide` 返回标准工作流与程序 IR schema；工具注解按 M4-12-b 分级
- **验收**：① `browser_guide` 可被模型读取；② 工具注解与权限映射一致；③ 所有写操作过 Guard 权限层
- **依赖**：M4-12-b
- **边界**：不在本卡实现程序缓存 / 视觉修复

#### M4-13-d · 核心闭环：程序缓存 + 三维循环检测 + 安全硬化 · **✅ 已完成（2026-11-17）**

- **程序缓存**：`ProgramCacheStore`（per-origin `programs.json`，key=taskKey/taskSignature，成功自动缓存；失效=opId/stateId 消失、连续 2 次修复类失败、用户 clear）+ `browser_task` 入口（cached / synthesized / cache-miss 三态，命中时零 LLM 回放）
- **循环检测**：`LoopGuard.recordStep` 接线——invoke 有界重试（仅记忆锚定且非 destructive 的目标，防重复提交）→ `PROGRAM_STUCK` + `lastVerifiedStateId` 供上层回退；stall 维度只统计首轮视觉动作，修复「连续 fill 误报 PAGE_STALLED」
- **点击 fallback 链**（coordinate → DOM → keyboard）与**指纹 name/title 归一化**（uuid/email/日期/时间/hash/数字）
- **上传白名单** `UploadPolicy` + `browser_upload`（`DOM.setFileInputFiles`，realpath 防符号链接逃逸）
- **Vault 硬化**：Linux 无 secret-tool 默认拒绝写入（`vault.allowPlaintextFallback` 显式开启）；`redactRecord` 接入 logger（含嵌套 secret 字段名）
- **记忆与安全**：OOPIF frame 状态写入自身 origin 记忆；crawl 后 `partial` 落盘；程序 origin 与页面不一致**硬失败**；仅主 frame 违规才 `Page.stopLoading`；点击触发的主 frame 阻断导航硬失败
- **Crawler 分级**：destructive=不可逆（支付/删除/发布/登出）、sensitive=可恢复（登录/提交/保存），英文关键词词边界匹配（`pay` 不再命中 `PayPal`）
- **验收**：browser-agent 20 测试文件 / 109 用例（含 5 个真实 Chrome 集成测试）全绿；typecheck 与 biome 通过

#### M4-13-e · 首跑体验修正 + 断言 IR · **✅ 已完成（2026-11-17，用户反馈驱动）**

- **背景**：用户指出「第一次必须学习一遍」的引导很笨，且工作流文案埋没了"快照驱动直接合成"这条本已可行的路径
- **首跑路线修正**：`browser_guide` 工作流改为「navigate → 快照 → 直接按 ref/role+name 合成 → 执行时被动学习」；`browser_learn` 降级为 NO_KNOWN_PATH 后的**局部补图工具**（不再是前置）；`browser_task` cache-miss 指引同步改为快照优先
- **断言 IR**：新增 `assertNode`（exists/checked/hasValue/visible/nameIncludes/minMatches/maxMatches，ref 或 role+name 定位）与 `assertUrl`（includes/equals）两类步骤，供自动化测试断言页面结果；均支持 `soft:true` 软断言（失败记入报告与警告但不中断，供测试报告汇总）；失败码 `ASSERT_FAILED`（可恢复 + 结构化 details）
- **回放正确性**：`ref` 是会话级锚点——`parseProgram` 对 ref 步骤给出警告；`browser_task` **拒绝缓存含 ref 的程序**（防跨会话回放悄悄失效）；移除「未使用 opId」劝导性警告（仅在记忆已存在时提示可升级为锚点）
- **验收**：program/runner/server/host 新增 9 用例，browser-agent 20 文件 / 118 用例全绿；typecheck、biome 通过

#### M4-13-f · 浏览器闭环 eval（Wave 3a）· **✅ 已完成（2026-11-17）**

- **交付物**：`eval/src/browser-eval.ts` + `browser-fixtures.ts` —— 真实 Chrome + 本地 fixture 站点上端到端验证闭环承诺；Host / ProgramCache / MemoryStore 全真，仅「上层 LLM 合成」替换为计数探针（CountingSynthesizer），使 synthesisCalls 能诚实度量「二次任务零 LLM」
- **四场景**：① 快照驱动首跑 + 二次任务零合成（synthesisCalls=1，learnCalls=0，被动学习记录锚点）② 断言报告（软断言不中断 / 硬断言 ASSERT_FAILED）③ 缓存失效（引用 opId 的条目随记忆清除自动失效；**无锚点程序不受影响**——eval 发现的行为特性，已固化为断言）④ PROGRAM_STUCK 有界回退（attempts=3 + lastVerifiedStateId）
- **CLI**：`shanhai-eval run --browser` 一条命令出指标（PASS/FAIL + synthesis/learn/task 计数），exit code 语义沿用
- **顺带修掉 eval 抓到的真实 bug**：`BrowserHost.memoryFor` 的内存缓存对「外部直调 MemoryStore.clear」无感知 → 缓存校验拿陈旧记忆误判「锚点仍在」。修复：按记忆文件 mtime/存在性失效缓存（learner 正常保存的 mtime 前进不触发重载，零性能损耗）
- **边界**：check-boundaries 白名单 `eval += browser-agent` + tsconfig references 补齐（棘轮测试零违规）
- **验收**：eval 5 文件 / 63 用例全绿（含真实 Chrome 闭环 2.9s）；CLI `--browser` 4/4 scenarios passed；全仓 4703 用例中 browser-agent(119) + eval(63) + scripts 全绿

---

### W3 · 视觉闭环（**最高价值波次**）

#### M4-18-a · 图片输入 UI + 压缩 · **2.5 人日** · [契约已就绪，见 §1 修正 3]

- **交付物**：renderer 拖拽/粘贴/选择 + 自动压缩（阈值 2MB）+ 多图；经 IPC 落 `ContentPart{type:'image'}`
- **验收**：①「2MB 以上自动压缩」断言；②「vision token 受控」断言；③ 粘贴事件测试
- **边界**：**不碰 `contracts`**——`ContentPart`/`ImageSource` 已定义好（这是本卡成本低的原因）

#### M4-14-a · provider 侧 image 序列化 · **2.5 人日** · [已完成（2026-11-17，ADR-0091）]

- **交付物**：OpenAI-compatible 与 Anthropic 两个 provider 把 `LlmMessagePart{type:'image'}` 映射到各自线格式（`image_url` / source block）
- **验收**：**两个 provider 各一组序列化快照测试** + 「不支持 vision 的模型收到 image part 时显式报错而非静默丢弃」（呼应 ADR-0018「消除静默假实现」纪律）
- **依赖**：M4-18-a（先有真实 image part 流）
- **边界**：不做截图产出（属 M4-14-b）
- **实际落地**：openai-compatible 侧 §M4-18-a 已先行接线；本波补齐 **tool 角色带图展开**（`[tool(纯文本), user(image_url)]`，线格式层 flatMap，不进 messageLog）与 **Anthropic user/tool_result image block**（tool_result content 数组原生内嵌）。vision 能力探测以 `attachToolImages` 门控替代（默认关，`SHANHAI_TOOL_IMAGES=1`；关闭时 `[screenshot <path>]` 标记保留 —— 显式降级，见 ADR-0091 决策 5）。

#### M4-14-b · 截图产出 + 截图缩放/上限 · **2 人日** · [已完成（2026-11-17，ADR-0091）]

- **交付物**：`packages/browser-agent` 新增 `browser_screenshot`（`Page.captureScreenshot` + clip，落 `~/.codel/browser-artifacts`）→ `ImageSource:'screenshot'` → 落 `ContentPart`；缩放与每轮上限
- **验收**：缩放比例测试 + 每轮上限截断测试 + 超限时走 artifact 外置
- **依赖**：M4-12-a；工具结果携带图片需先补 `ToolResultContent` image kind（见 M4-14-c）
- **实际落地**：缩放策略 = **CDP clip 钳制（crop 不 resize）+ jpeg quality**（零依赖纪律，不引入图像处理库）；上限 = `vision.maxImagesPerResult`（默认 2）/ `maxImageBytes`（默认 1.5MB，超限返回 path-only + hint）；**失败自截图**：可恢复错误自动附图，每任务键 ≤ `maxFailureShotsPerTask`（默认 2）。真实 Chrome 集成测试覆盖落盘 + jpeg 魔数 + 闸门。

#### M4-14-c · §14.4 七步流程回路编排 · **3 人日** · [已完成（v1 = 诊断增强，2026-11-17，ADR-0091）]

- **交付物**：`orchestrator` 接线「修改代码 → 截图 → vision 路由 → 模型判断 → 迭代」；同时补 `ToolResultContent` image kind、MCP 工具结果图片透传、Anthropic image 映射（工具来源截图与用户上传是两条链路）
- **验收**：**七步流程端到端测试（MockProvider 驱动）** + vision 模型路由选择测试 + 工具结果图片不被静默丢弃
- **依赖**：M4-14-a、M4-14-b
- **实际落地**：v1 范围 = **vision 修复诊断**（失败 + 截图 → `providers.chat({role:'vision'})` 一次诊断 → `[vision-repair]` 文本回灌，每任务键 ≤2 次；`SHANHAI_VISION_REPAIR=1` 开启）+ 全链路图片回传（MCP `callToolWithMedia` → `Ok/Err.media` → pipeline → `kind:'image'` → tool 消息 parts）。**不做自动重执行**（vision-patched 程序的权限复审留给 v2，见 ADR-0091 决策 8）；transcript 落盘剥离 tool 图片 parts。

#### M4-16 · 视觉 oscillation LoopGuard · **1.5 人日** · [已验证：oscillation 机制已存在]

- **交付物**：在既有 `loop-guard.ts` 上**新增视觉判据**（连续 3 次截图 hash 无变化），复用现有 `oscillation` kind 与动作阶梯
- **验收**：「连续 3 次无变化 → nudge → rollback」触发测试
- **边界**：不改既有 A→B→A 文件判据

#### M4-15 · 浏览器预览面板 · **4 人日** · [已完成（2026-11-17，ADR-0092）]

- **交付物**：renderer `<webview>` 或 CDP `Page.startScreencast` 预览 + 工具栏 + 设备尺寸预设 + 「让 Agent 看这一屏」+ Console/Network 面板
- **验收**：**webview 安全项逐条断言**（对应 DoD「符合 §11.7」：nodeIntegration 关闭、contextIsolation、sandbox、CSP、禁止远程脚本）
- **依赖**：M4-12-b
- **实际落地**：原卡 `<webview>` 路线在 ADR-0090（外部 Chrome）架构下语义失效 —— 内嵌 webview 是「另一个会话的另一个 URL」，attach 模式不可行。改走 **CDP screencast 投屏**（ADR-0092）：帧走 browser MCP server 自定义 notification（`notifications/codel/browser_preview_frame`）→ plugins 通知路由（`McpBridge.onNotification`，SSE/SDK 路径 no-op 降级）→ desktop `shanhai.browser.preview.event` 专用推送通道（不进 shanhai.event 信封、不落 SQLite）→ renderer 右栏面板（只读镜像 + 启停 + 桌面/平板/手机预设【真实改视口】+ 下载事件回流）。控制走窄通道 `shanhai.browser.preview`（action/device 枚举白名单校验，绕开通用 `shanhai.tool.invoke`）。「让 Agent 看这一屏」= 注入用户消息引导模型调 `browser_screenshot`（走 ADR-0091 视觉链路，意图可审计）。**Console/Network 面板 v1 明确砍掉**（ADR-0092 决策 6）；**WSL 检测项移除**（决策 8：文档说明即可，不写代码）。验收 = 通知路由 / screencast / 窄通道 handler / 面板视图测试 + 真实 Chrome preview start/stop 集成用例。

#### M4-19 · Eval 扩充至 50 · **2 人日**

- **交付物**：`eval/` 新增 `safety`、视觉类与浏览器闭环用例（登录 / 搜索 / 表单 / SPA 同 URL 状态 / OOPIF），60 → 50+ 规模对齐
- **验收**：报告完整 + **基线对比不回退**（接现有 `--baseline` 机制，回退 >5% 阻断）

---

### W4 · M4-17 语音输入 · **3 人日** · 可并行

- **交付物**：renderer Web Speech API + 降级录音 + 波形 UI + 转写可编辑
- **验收**：① 中文识别可用；② **不自动发送**（必须停在下拉框待编辑——这是 DoD 明文要求）；③ 降级路径测试
- **依赖**：无。**可与 W2/W3 全程并行**

---

### W5 · M6-13 生态样例 · **3 人日**

- **交付物**：`docs/PLUGIN_GUIDE.md` + 两个示例插件（自定义工具 / hook 审计）+ 一个示例 Skill
- **验收**：**两个示例插件可直接加载运行**（对应 DoD）+ hook 审计示例能证明 M4-07 接线真的生效
- **依赖**：M4-07-a

---

### W6 · M5 组可靠性验收（6 张）· 合计 **6 人日** · [文档推断]

这些多数**不是新功能，而是验收卡**——既有机制（checkpoint / daemon / 决策缓存）已存在，卡在「没有实测证据」。建议逐张先写验收脚本再判定。

| 卡 | 内容 | 交付物 | 验收 | 估算 |
|---|---|---|---|---|
| S-1 | 强杀应用后恢复 | 验收脚本 | 真 kill 进程 → 重启 → 状态一致、未完成任务可续跑 | 1.5d |
| S-2 | 快照时间线一键恢复 | 验收脚本 + 缺陷修复 | 删除文件 → 从快照恢复，且**用户 git 历史完全未受影响** | 1d |
| S-3 | cron 任务 | 验收脚本 | `daemon` 常驻下到点执行并产出记录 | 1d |
| S-4 | YOLO 边界 | 验收脚本 | 工作区内写免审批；`rm -rf` 与工作区外写**仍需确认** | 1d |
| S-5 | 隐私测试全绿 | Eval 用例 | 全程零非用户配置端点出站 | 1d |
| S-6 | §2.4 性能指标 | 实测报告 | 全部指标达标并记入 `eval/reports/` | 0.5d |

> **注意 S-4**：YOLO 与 Guard 的边界是本仓安全设计的核心，**验收必须含负向用例**（证明该拦的仍拦）。呼应 ADR-0018 禁止静默放行的纪律。

---

### W7 · 打包与资源 · 合计 **7 人日**

| 卡 | 交付物 | 验收 | 依赖 | 估算 |
|---|---|---|---|---|
| M6-03 | rg + WASM grammar 资源打包；首启能力探测；降级提示 | **缺 rg 时给出下载指引**（DoD 明文） | 无 | 2d |
| M6-04 | embedding 模型按需下载器 | ①下载中断可续；②sha256 不匹配**拒绝加载并提示**；③断网时词法+语法检索仍正常 | M3-02 | 3d |
| M6-07 | DB 自动备份（保留 5 份）+ 迁移失败恢复提示 | 模拟迁移中断后可恢复 | 无 | 2d |

> **M6-04 的降级链是硬要求**：下载失败 / 校验失败 / onnxruntime 缺失 三种情况都必须降级到「本地 disabled → 提示 API 通道 → 语义通道关闭但词法可用」，**不能整体崩**。

---

### W8 · 首启与打磨 · 合计 **13 人日** · 链式

| 卡 | 交付物 | 验收 | 依赖 | 估算 |
|---|---|---|---|---|
| M6-05 | 首启引导（选 workspace → 配 Provider → 录密钥 → 连通性测试 → 生成 AGENTS.md → 试跑任务） | **全新用户 5 分钟内跑通首个任务**（DoD 明文） | M6-03/M6-04 降级态 | 4d |
| M6-06 | 关于页 + 手动检查新版本（开浏览器，**无后台轮询**）+ 高版本 DB 拒绝启动提示 | 三项各自断言 | 无 | 1.5d |
| M6-08 | i18n 基础（中文为主，英文骨架，字符串外置） | 语言切换生效 | M6-05 | 2.5d |
| M6-09 | 主题 + 布局预设持久化 + 快捷键体系 | 四种布局可切换并记忆 | M6-05 | 2d |
| M6-10 | 空状态/错误态设计（5 种） | 每个状态有可操作引导 | 无 | 1.5d |
| M6-14 | 无障碍与键盘导航 | 全功能可键盘操作、Tab 序合理、焦点管理、屏幕阅读器标签 | M6-09 | 1.5d |

---

### W9 · 文档与性能 · 合计 **4 人日**

| 卡 | 交付物 | 验收 | 估算 |
|---|---|---|---|
| M6-11 | `docs/INSTALL.md`（三平台 + SmartScreen/Gatekeeper + 代理 + 故障排查） | **内容与实际行为一致**（逐条对着真实产物核） | 1.5d |
| M6-12 | `docs/USER_GUIDE.md`（记忆/权限/Profile/Skills/CLI） | 覆盖全部用户可见功能 | 1.5d |
| M6-15 | 性能验收报告 | 冷启动 ≤2.5s、安装包 ≤250MB、单会话内存 ≤512MB | 1d |

> **M6-11/M6-12 的验收标准是「与实现一致」，不是「文档存在」**。写完必须逐条对照真实产物核，且需与 `GAP-ANALYSIS.md` §1 的能力清单交叉检查是否有功能未写进文档。

---

### W10 · 端到端验收 · 合计 **7 人日**

| 卡 | 交付物 | 验收 | 依赖 | 估算 |
|---|---|---|---|---|
| M4-20 | Playwright E2E 五路径（新建会话跑任务/审批/回滚/切换 Profile/看仪表盘） | **CI 稳定通过** | M4-15 | 4d |
| M6-16 | 三平台手工验收清单执行 + 缺陷修复 | 全部通过 | M6-15 | 3d |

**A 组 · M6 最终验收 6 张**（依赖以上全部，合计 **3 人日**）

| 卡 | 验收 |
|---|---|
| A-1 | Windows 安装包双击 → 首启引导 → 配真实 Provider → 跑通**真实编码任务** |
| A-2 | macOS dmg 与 Linux AppImage 可用（含 Gatekeeper 绕过提示） |
| A-3 | 安装包体积与冷启动达标 |
| A-4 | 卸载后 `<userData>` 可完全清理 |
| A-5 | 三份文档齐备且与实现一致 |
| A-6 | **全量 Eval（60 用例）+ E2E（5 用例）+ `pnpm verify` 全绿** |

> **A-1 是整个项目的「真话时刻」**：全链路 + 真实 Provider + 真实任务。在它通过之前，所有关于「Agent 能写代码」的结论都不成立（对应 GAP-ANALYSIS P1-3）。**建议把它设为整个 M6 的门禁卡。**

---

## 4. 总工作量与建议排期

| 波次 | 内容 | 人日 | 关键路径 |
|---|---|---|---|
| W0 | 工具修复（非 §19 卡） | 1 | ✅ 阻塞一切 |
| W1 | M4-07 (a/b/c) + M4-08 | 10.5 | ✅ |
| W2 | M4-12 (a/b) + M4-13 (a/b/c) | 11 | ✅ |
| W3 | M4-18-a + M4-14 (a/b/c) + M4-16 + M4-15 + M4-19 | 19.5 | ✅ **最长波次** |
| W4 | M4-17 | 3 | 并行 |
| W5 | M6-13 | 3 | |
| W6 | M5 组 S-1..S-6 | 6 | |
| W7 | M6-03/04/07 | 7 | |
| W8 | M6-05/06/08/09/10/14 | 13 | |
| W9 | M6-11/12/15 | 4 | 并行 |
| W10 | M4-20 + M6-16 + A 组 | 10 | ✅ |
| **合计** | | **~88 人日** | |

### 建议分三批推进

| 批次 | 范围 | 人日 | 达成的里程碑 |
|---|---|---|---|
| **第一批 · 闭环** | W0 + W1 + W2 + W3 | **42** | **Agent 能看见并修正自己的产出** —— vibecoding 定义性能力成立 |
| **第二批 · 可信** | W6 + W10(M4-20) + A-1 | **~14** | 首次真实模型真实任务跑通 |
| **第三批 · 可交付** | W7 + W8 + W9 + W10(余) + W5 | **~32** | 可分发给外部用户 |

> **强烈建议：第一批 42 人日不插队做任何 M6 打磨卡。** 理由：GAP-ANALYSIS 的两个建议指标里，「前端任务自动收敛率」完全依赖 W3；而「首次成功跑通率」在 M6-05 之前无法测量。**先让 Agent 有眼睛，再让它好看。**

---

## 5. 每批完成的统一验收门槛

```
pnpm verify                        # 必须 EXIT 0（lint + boundaries + ci:guard + typecheck + test）
pnpm eval -- --baseline            # 无 >5% 回退
git status --porcelain             # 无未提交变更
SPEC §19 对应卡已勾选 + §21.4 变更行已补 + 文档版本已递增
```

**若本批涉及架构决策**（M4-07-a 双机制收敛必涉及），额外要求 ADR 已写、SPEC 已回写、§20.2/20.3 已登记。

---

## 6. 已知不确定项

| 项 | 置信度 | 说明 |
|---|---|---|
| 各卡人日估算 | **低-中** | 粗估。W3 视觉闭环无先例，实际可能 ±50%。建议第一批先做 M4-12-a+M4-14-a 两个尖峰卡校准。 |
| M4-07 触发点缺口范围 | **中** | 「21 个 HookPoint 全量接线」的剩余量未逐点核对；机制在、接线完成度未知 |
| M5 组 6 张的实际缺陷量 | **低** | 性质是「验收卡」但可能触发大量缺陷修复。**建议先跑 S-1/S-4 各 1 天探底**再排期 |
| M6-04 降级链复杂度 | **中** | 四级降级（下载/校验/onnx 缺失/断网）交叉组合多，易漏 |
| 性能类估算（M6-15 / A-3） | **低** | 取决于 M6-03/M6-04 打包后的实际体积，当前无数据 |

> AI生成
