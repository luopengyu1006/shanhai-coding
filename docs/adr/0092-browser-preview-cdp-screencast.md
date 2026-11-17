# ADR-0092 · 浏览器预览面板采 CDP 投屏（screencast）而非 webview 内嵌

- 状态：已采纳（Accepted）
- 日期：2026-11-17
- 决策者：Desktop / Browser Team
- 关联：ADR-0090（raw CDP 主线 · 外部 Chrome）、ADR-0091（截图与工具结果图片）、PLAN M4-15（预览面板原卡）
- 标签：browser / desktop / renderer / screencast / ipc

## 1. 背景

PLAN-REMAINING-46 的 M4-15 原卡给出两个技术选项：renderer `<webview>` 内嵌 或 CDP `Page.startScreencast` 投屏，验收标准按 webview 安全项（nodeIntegration / contextIsolation / sandbox / CSP / 禁远程脚本）撰写。

**ADR-0090 之后该前提已失效**：浏览器不是 Electron 内部页面，而是 Browser Host 管理的**独立 Chrome 子进程**（managed 模式独立 profile；attach 模式甚至是用户日常浏览器）。`<webview>` 内嵌展示的将是「另一个 URL 的另一个会话」——登录态、SPA 状态、Agent 正在操作的页面全部与面板所见**不同步**；attach 模式下用户的 Chrome 根本无法塞进 Electron。原卡的 webview 安全项断言对新架构无意义。

## 2. 备选项

| 方案 | 评估 |
|---|---|
| A. `<webview>` 内嵌再开同一 URL | 会话不同步（语义错误）；attach 模式不可行；引入整个 webview 攻击面（原卡验收的本体） |
| B. **CDP `Page.startScreencast` 投屏**：把 Browser Host 所连 Chrome 的真实画面按帧镜像到面板 | 真实会话只读镜像；managed/attach 两模式一致；帧流不出主进程 |
| C. 轮询 `browser_screenshot` | 每帧一次工具调用：污染事件日志（tool.call.completed）、膨胀 artifacts 目录、无谓落盘 |

选 **B**。

## 3. 决策

1. **投屏链路**（自定义 MCP notification，不走 shanhai.event）：
   `Page.screencastFrame`（browser-agent page.ts，每帧 ack）→ host 监听器 →
   MCP stdio 自定义通知 `notifications/codel/browser_preview_frame`（params: `{data(base64 jpeg), mimeType, width, height, timestamp}`）→
   plugins `StdioMcpClient.onNotification`（新增；此前 notification 被直接忽略）→
   `McpBridge.onNotification(serverId, method, handler)`（SSE/SDK 传输未实现时返回 no-op 退订，订阅方降级）→
   desktop main.ts 订阅 → `webContents.send('shanhai.browser.preview.event', payload)`（mission.event 同型专用推送通道，与同名 invoke 控制通道区分）→
   preload `onBrowserPreviewEvent` → renderer 面板。
   **不进 `shanhai.event` 信封**：帧是高频 UI 流（目标 ~2-4 fps），不该入事件存储/SQLite。
2. **控制走专用窄通道** `shanhai.browser.preview`（invoke）：`{action:'start'|'stop', device?}` →
   IpcRouter → `bridge.callTool('browser', 'browser_preview', args)`。不复用/不接通 `shanhai.tool.invoke`
   （renderer 直调任意工具会绕过 Guard 权限面）；action 走枚举白名单校验。
3. **设备尺寸预设 = 真实改浏览器视口**（`Emulation.setDeviceMetricsOverride`；desktop/tablet/mobile 三档）。
   这是特性（测响应式布局）而非副作用；但**正在执行任务时切换会扰动程序坐标**，工具描述与面板文案均明示。
4. **「让 Agent 看这一屏」= 注入一条用户消息**（既有 `onSend` → `shanhai.session.send` 链路），文案引导模型调
   `browser_screenshot`。不直接把帧塞进 LLM 上下文——用户意图保持可审计；图片进对话走 ADR-0091 既有链路。
5. **下载回流**（原 Wave 3c 项）：`Page.downloadWillBegin` / `Page.downloadProgress(completed/canceled/interrupted)` →
   同一 `shanhai.browser.preview.event` 推送通道（payload 用判别联合 `kind:'frame' | 'download'` 区分，见 contracts `BrowserPreviewEventPayload`）；
   `allowDownloads` 默认 false，该路径仅在用户显式开启后激活。
6. **Console/Network 面板**：v1 明确砍掉（原卡项，范围裁剪记录于此，不在 PLAN 卡上留假状态）。
7. **预览面板只读**：不从面板向页面注入任何输入。避免「用户在预览里点 + Agent 同时操作」的并发打架与
   权限绕行；交互需要时由用户在外部 Chrome 窗口完成。
8. **帧不落盘**：与 ADR-0091 截图不同，screencast 帧只在内存中转（base64 → renderer `<img>`），
   不写 artifacts；`everyNthFrame` + `maxWidth/maxHeight`（vision 配置段复用）控制流量。

## 4. 后果

- 正面：
  - 面板所见即 Agent 所操作（真实会话镜像）；attach 模式同样可用；
  - 无 webview 攻击面（原卡安全验收被更强的「不引入内嵌浏览」取代）；
  - 「让 Agent 看这一屏」复用用户消息链路，意图可审计；
  - 下载完成后文件路径直达 UI（电信报表类场景闭环）。
- 负面：
  - MCP stdio 客户端新增通知路由（此前「server 不推通知」假设被打破，`_dispatchLine` 行为变更需单测锁定）；
  - 每帧 base64 走 JSON-RPC stdio 管道，带宽/序列化成本限制了帧率上限（~1280px jpeg @ 2-4 fps 可接受）；
  - 设备预设切换会改变真实浏览器状态（决策 3 已明示）。
- 约束：
  - notification 方法名必须 `notifications/` 前缀（MCP 规范），未识别通知客户端必须忽略（向后兼容）；
  - 预览控制通道只允许 `browser_preview` 一个工具、`start/stop` 两个动作；
  - WSL 检测项从本波移除（Windows 宿主下 browser-agent 已有明确报错文案，文档说明 attach 模式即可）。

> AI生成
