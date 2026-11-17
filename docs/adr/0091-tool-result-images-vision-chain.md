# ADR-0091 · 工具结果图片进 LLM 上下文（视觉链路）与浏览器失败自截图

- 状态：已采纳（Accepted）
- 日期：2026-11-17
- 决策者：Kernel / Providers / Browser Team
- 关联：ADR-0090（raw CDP 主线）、ADR-0088（ViewEnvelope）、ADR-0085（token 治理）、ADR-0018（消除静默假实现）
- 标签：browser / vision / mcp / contracts / providers / privacy

## 1. 背景

ADR-0090 落地后浏览器链路仍有一个感知盲区：**无语义 DOM 的页面（canvas / WebGL / 验证码 / 图片验证）在语义快照里是空的**；`PROGRAM_STUCK` / `ASSERT_FAILED` 修复只能依赖文字错误描述，主 LLM 看不到页面实际状态。PLAN-REMAINING-46 的 M4-14（截图→vision→迭代）原卡估算"从零开始"，实测契约层已大幅就绪：

- `ContentPart{type:'image'}` 与 `ImageSource('screenshot'|'browser_preview')` 已定义（message.ts）；
- `LlmMessagePart{type:'image'}` 与 `LlmMessage.parts` 已定义（llm.ts），openai-compatible 已按 §M4-18-a 序列化为 `image_url`（sse.ts），用户上传图片链路可用；
- `ModelCapabilities.vision`、`ModelRole('vision')`、`RoutingContext.requiresVision` 均已存在；
- `prompt-builder` / `toProviderLlmMessage` 对**用户消息**的 parts 已透传。

真实缺口收敛为四段：**截图产出**（browser-agent 无 captureScreenshot）、**工具结果携带图片**（`ToolResultContent` 只有 inline/externalized/view 三 kind；MCP `callTool` 把图片 content 泄漏成裸数组或丢弃）、**Anthropic 映射**（provider.ts 未映射 image block）、**kernel 回传**（`buildToolResultLlmMessage` 只产 `content: string`；`toProviderLlmMessage` 对 tool 角色丢弃 parts）。

## 2. 备选项

| 方案 | 评估 |
|---|---|
| A. 无门控全链路自动带图 | 文本模型端点收到 image part 直接 400，破坏主循环；不可行 |
| B. 完整 vision 路由：探测模型能力自动改投 vision 模型 | v1 模型目录卡（ModelCatalogEntry）无 vision 字段；双模型自动编排复杂度超出本波；推迟 |
| C. **显式门控 + 显式降级 + 独立 vision 诊断调用** | 附件由显式开关控制；关闭时图片降级为文本标记 `[screenshot <path>]`（模型被告知，不静默）；失败诊断走独立 `role:'vision'` 调用，独立计数上限 | 

选 **C**。

## 3. 决策

1. **`ToolResultContent` 单向添加 image kind**：
   `{ kind:'image'; text: string; images: Array<{mimeType; data}>; path?: string }`。
   `text` 语义与 inline 一致（模型可见、受截断策略约束），且**始终**包含 `[screenshot <path>]` 标记——UI / 主 LLM / vision 诊断三条消费路径都不依赖图片本体即可工作。图片本体为 base64（无 `data:` 前缀），由 browser-agent 在源头按上限裁剪。
2. **`ToolResult` 信封加可选 `media`**（contracts tool.ts）：`Ok{value, media?}` 与 `Err{error, media?}` 都可携带。MCP `tools/call` 返回 `isError` 时 stdio client 现在直接 throw 纯文本 Error——**错误路径的截图（修复链路的核心输入）会丢**，因此 media 必须双分支透传。这是单向添加，不影响既有工具。
3. **截图产出（browser-agent）**：
   - 新工具 `browser_screenshot`（readOnlyHint）：CDP `Page.captureScreenshot`（jpeg + quality），clip 坐标先按 `vision.maxWidth/maxHeight` 钳制（**crop 而非 resize**——零依赖纪律，不引入图像处理库），落盘 `~/.codel/browser-artifacts/`，结构化返回 `{path,width,height,bytes}`；
   - **失败自截图**：MCP server 的错误路径上，`recoverable=true` 的 `BrowserAgentError` 自动附加截图（每 `(origin, taskKey)` ≤ `maxFailureShotsPerTask` 张，默认 2），配置 `vision.onFailure` 可关；
   - 上限：单结果 `maxImagesPerResult`（默认 2）、`maxImageBytes`（默认 1.5MB），超限返回 path-only + hint。
4. **MCP 透传**：`StdioMcpClient.callToolWithMedia(name,args) → {value, media}`；旧 `callTool` 委托保持兼容。media 从 `result.content` 里的 `{type:'image'}` 块提取；`isError` 时提取进 `McpToolError.media` 再由 bridge 包进 `Err`。
5. **kernel 回传（受门控）**：
   - pipeline：`unwrapToolResult` / `PipelineOutput` 透传 media；`toolCallResultPayload` 在 `out.media` 非空时产出 `kind:'image'`（text 优先级：view > externalized > inline 既有语义，追加截图标记）；
   - **附件门控 `attachToolImages()`（默认 false）**：开启时 `buildToolResultLlmMessage` 额外携带 `parts:[{text},{image}...]`，`toProviderLlmMessage` 对 tool 角色透传 parts；关闭时**不产生 parts，但 text 里的 `[screenshot <path>]` 标记保留**——显式降级，不是静默丢弃（ADR-0018）。v1 通过 `SHANHAI_TOOL_IMAGES=1` 开启（desktop 设置项接后续增量）。
6. **provider 线格式映射**：
   - Anthropic：user 消息 parts → content blocks（text/image，`source:{type:'base64'}`）；**tool_result content 数组原生支持 image block**，直接内嵌；
   - OpenAI-compatible：**tool 角色带 image_url 非标准**（多数兼容端拒收），在请求构建时展开为 `[role:'tool'（纯文本）, role:'user'（[text 标记 + image_url]）]` 两条——展开发生在 provider 线格式层，**不进 messageLog**，不污染 transcript 与不变量校验；展开点位于稳定 system 前缀之后的 history 区，不影响 cache breakpoint 索引；
   - token 估算：`estimateMessageTokens` 对 image part 按 `IMAGE_TOKEN_ESTIMATE` 计数（此前计 0，导致预算低估）。
7. **跨 run 卫生**：`persistPromptTranscript` 落盘时把 tool 消息 parts 中的 image 项替换为文本标记（`[image omitted: stale screenshot]`）。执行期 messageLog 不动（下一轮修复必须看得到）；跨 run 的旧截图对本 run 无价值且会让 transcript 膨胀数百 KB/张。
8. **vision 修复诊断（§14.4 回路编排 v1）**：
   - orchestrator 新增 `deps.visionRepair?: VisionRepairPort`；bootstrap 在 `SHANHAI_VISION_REPAIR=1` 且 providers 可用时装配实现（`providers.chat({role:'vision'})`，messages 带图片 parts）；
   - 触发条件：工具失败（`out.status !== 'ok'`）且 payload 为 `kind:'image'`；诊断文本追加进工具结果 text（`[vision-repair] …`）；
   - **每个 `(sessionId, 任务键) 最多 2 次诊断**（成本闸门）；vision 调用失败（无 vision 模型 / 端点报错）→ 降级为仅标记文本，显式不静默；
   - **不做自动重执行**：vision-patched 程序的自动再执行涉及权限复审（视觉重定位可能落到非声明目标），v2 再议。重合成由主 LLM 下一轮完成——符合 ADR-0090"执行期零 LLM"。
9. **隐私（新增泄漏面，必须显式披露）**：
   - **redactor 对图片无效**（base64 无法做文本扫描），截图可能包含登录态、个人信息、内网拓扑；
   - 缓解：artifacts 只落本机 `~/.codel/browser-artifacts/`（不出主机）；**LLM 附件仅在 `SHANHAI_TOOL_IMAGES=1` 时出主机（去向 = 所配置模型服务）**；`vision.onFailure` 可整体关闭；clip 已提供区域控制；artifacts 目录 v1 无自动清理（文档明示，用户手动清理）；
   - 后续增量：DOM 层 input 遮蔽、artifacts TTL、按 origin 的截图白名单。

## 4. 后果

- 正面：
  - canvas / 验证码类"语义盲区"页面获得兜底感知路径；
  - 修复循环从"文字猜"升级为"看图诊断"（text-only 主模型也能获得 vision 模型的结构化诊断文本）；
  - 断言失败带视觉证据，eval 可断言截图存在与上限；
  - 主模型无关：vision 能力是可选增强，任何配置下链路不回归。
- 负面：
  - 跨 5 包（contracts / plugins / providers / kernel / browser-agent）+ renderer 类型收窄修复，改动面大；
  - 每张失败截图 jpeg（≤1280px、quality 80）约 100-300KB base64，进入事件日志（有每任务 2 张闸门）；开附件时每次 LLM 调用额外 IMAGE_TOKEN_ESTIMATE；
  - openai-compatible 的 user 合成消息会多一条消息（对多数端点无感，个别严格端点若报错可关闭附件门控）。
- 约束：
  - 不引入图像处理依赖（缩放 = CDP clip 裁剪，不 resize）；
  - 不自动重执行 vision-patched 程序（决策 8）；
  - 不动 compactor（image kind 不进跨 run history 压缩——transcript 已在边界剥离；事件日志中的 image kind 由 renderer 按 text 降级显示）；
  - check-boundaries 棘轮不变：eval 仍可依赖 browser-agent，kernel 不依赖 browser-agent。

> AI生成
