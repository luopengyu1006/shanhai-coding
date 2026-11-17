# ADR-0090 — 浏览器智能体采用 raw CDP 单栈，并接入默认 MCP 服务

- 状态：已采纳（Accepted）
- 日期：2026-11-17
- 决策者：Kernel / Desktop / Browser Team
- 关联：ADR-0024（ToolServices 类型收紧）、ADR-0028（MCP stdio）、ADR-0062（MCP 管理 UI）、ADR-0089（可选能力装配与可见性）
- 标签：browser / cdp / mcp / desktop / permissions / observability

## 1. 背景

仓库内已经存在 `packages/browser-agent`：一个基于 raw CDP over WebSocket 的浏览器智能体包，包含

- per-origin 状态机记忆（原子写 + 版本回滚）；
- 有界 BFS 学习器与 destructive 排除；
- 程序 IR（`ensureState/fill/invoke/select/press/scroll/wait/branch/assertState`）与确定性执行器；
- 动作后增量感知（MutationObserver + settle + 五维行动性判定）；
- 三维 LoopGuard、Vault（DPAPI / Keychain / secret-tool + 独立 CDP + 页面 origin 校验）；
- 14 个 MCP 工具与真实 Chrome 集成测试。

现状是 **“包完整、产品零接线”**：kernel / tools-builtin / desktop / renderer 没有任何引用；
`defaultMcpConfig()` 返回空 `servers: []`；没有崩溃重启；没有浏览器工作流提示；
`docs/PLAN-REMAINING-46.md` 的 M4-12 仍写 **Playwright + BrowserService**，与本包是两条未合流的路线。

这带来三个问题：

1. 用户无法从产品内触发浏览器能力，已有资产无法产生价值；
2. 两套路线并行会造成重复投入，且 Playwright 路线与方案 C-01（raw CDP 为默认驱动）冲突；
3. 缺少默认注册、watchdog、权限分级与工作流提示时，即使手动登记 MCP，模型也不知道“先学图、再合成、最后确定性执行”的顺序。

## 2. 备选项

| 方案 | 评估 |
|---|---|
| A. 按 PLAN-REMAINING-46 原样引入 Playwright + BrowserService | 需要重写驱动层与工具面；引入约百 MB 依赖；与 C-01 的低延迟目标冲突；已有 9,400 行实现与 64 个测试被搁置 |
| B. raw CDP 单栈：保留 `browser-agent`，把它接进默认 MCP、权限与工作流 | 复用已有实现与测试；Browser Host 保持独立子进程，主进程事件循环不被 CDP 阻塞；只需补接线与少量缺口 |
| C. 保持现状，仅作为可选 MCP 插件由用户手动登记 | 零改动；但默认用户不可达，等于没有该能力；也无法保证权限与崩溃恢复 |

选 **B**。

## 3. 决策

1. **raw CDP 是唯一产品主线。** Playwright 仅保留为测试工具链（如未来需要），不进入产品运行时，也不再作为 `BrowserService` 的实现。
2. **Browser Host 继续是独立 MCP stdio 子进程。** 主进程只通过 `mcp__browser__*` 工具调用；不在 kernel 内新增进程内 `BrowserService`，避免 CDP 阻塞主事件循环。
3. **默认注册。** desktop 与 CLI 在读取 `mcp.json` 后调用 `ensureBrowserServer()`：
   - 已存在 `id: "browser"` 的条目则原样保留（用户可通过现有 MCP 管理 UI 启用/禁用）；
   - 不存在则按 `resolveBrowserHostLaunch()` 解析出的命令写入；
   - dev 使用 `packages/browser-agent/dist/mcp/main.js`；打包态使用 `resources/browser-host/main.mjs`（esbuild 单文件，`extraResources` 放在 asar 外）；
   - Electron 运行时以 `process.execPath + ELECTRON_RUN_AS_NODE=1` 启动，避免依赖用户机器上的全局 Node。
4. **权限分级。** 浏览器工具的静态注解按“一次任务一次审批”设计：
   - `browser_click` / `browser_type` / `browser_press` / `browser_scroll` → `openWorldHint`（network）；
   - `browser_run` / `browser_learn` → `destructiveHint`（一次程序/一次学习一次审批）；
   - `browser_snapshot` / `browser_frames` / `browser_plan` / `browser_status` / `browser_guide` → `readOnlyHint`；
   - 细粒度的 `destructiveOps` 二次确认放在执行器内，作为后续增量（不在本 ADR 一次性引入）。
5. **工作流显式化。** 新增只读工具 `browser_guide`，返回标准流程与程序 IR schema；
   模型按 `status → memory inspect → learn（如需）→ synthesize → plan → run → repair` 执行。
   这是“双 Agent”在 MCP 架构下的落地方式：Crawling 是确定性 BFS，Execution 的合成由上层 LLM 单次完成。
6. **watchdog。** `StdioMcpClient` 在已连接过的子进程异常退出后，最多重启 3 次（1s/2s/4s 退避），
   状态上报为 `reconnecting`；显式 `stop()` 或预算耗尽后转 `error`。`McpBridge.status()` 读取适配器实时状态，而不是连接时的快照。
7. **路线文档同步。** `docs/PLAN-REMAINING-46.md` 的 M4-12/13/14/15 改写为“接线/补缺”，不再要求 Playwright。

## 4. 后果

- 正面：
  - 已有 9,400 行实现、64 个测试与真实 Chrome 集成测试进入产品链路；
  - 浏览器能力默认可达，且仍然保持“独立子进程 + MCP”的隔离边界；
  - 权限粒度从“每次点击审批”降为“一次程序审批”，可用性与安全性平衡；
  - 崩溃后自动恢复，状态可在 MCP 管理 UI 中看到；
  - 路线唯一，后续程序缓存、视觉修复、OOPIF 记忆等增量有明确落点。
- 负面：
  - 打包链路新增一个 esbuild 单文件产物与 `extraResources` 配置；
  - 默认注册会让 `mcp.json` 首次被写入一个条目（用户可禁用，不会覆盖已有配置）；
  - 自动重启对持续崩溃的 server 会带来最多 3 次退避重试，需在 UI 中显示最终 `error`。
- 约束：
  - 不在 kernel 内直接 import `@shanhai/browser-agent`（保持 MCP 边界与 `check-boundaries` 棘轮）；
  - 不把凭证写入程序 IR、trace 或日志（沿用 Vault 的 `secretRef` + redact）；
  - `browser_run` 的执行期仍然零 LLM 调用。

## 5. 后续增量

1. 程序缓存 `(origin, taskKey/taskSignature) → Program` 与 `browser_task` 入口（兑现“第二次任务零 LLM”）。
2. `LoopGuard.recordStep` 接线与 `PROGRAM_STUCK` 回退。
3. 点击 fallback 链（coordinate → DOM → keyboard）与指纹 name 归一化。
4. 截图 + `ToolResultContent` image kind + 视觉兜底修复。
5. OOPIF frame 状态记忆、上传白名单、Linux Vault 明文兜底收紧。
6. 浏览器 E2E / eval 场景与指标（二次任务 0 crawl / 0 合成 / 0 LLM）。

> **实施进展（2026-11-17，阶段 2 核心闭环）**：1/2/3/5 已完成——`ProgramCacheStore` + `browser_task`（cached/synthesized/cache-miss 三态；失效=opId/stateId 消失、连续 2 次修复类失败、用户 clear）；
> `recordStep` 接线（invoke 有界重试→`PROGRAM_STUCK` + `lastVerifiedStateId`；stall 维度只统计首轮视觉动作）；
> 点击 fallback 链与 name/title 归一化；OOPIF frame 状态记忆、`browser_upload` 白名单、Linux Vault 默认拒写。
> 4（视觉链路）与 6（eval 场景）留待阶段 3。browser-agent 测试 20 文件 / 109 用例全绿（含 5 个真实 Chrome 集成测试）。

> **首跑体验修正（2026-11-17 下午，用户反馈驱动）**：工作流从「learn 前置 + 只用记忆锚点」改为「**快照驱动直接合成**（ref/role+name）+ 执行时被动学习」；`browser_learn` 降级为 NO_KNOWN_PATH 后的局部补图工具。
> 新增断言 IR：`assertNode`（存在性/checked/hasValue/visible/nameIncludes/匹配数，`soft:true` 软断言）与 `assertUrl`（includes/equals），失败码 `ASSERT_FAILED`，支撑自动化测试闭环的「预期结果断言」环节。
> `ref` 步骤被识别为会话级锚点：解析时告警、`browser_task` 拒绝缓存含 ref 的程序。测试更新至 20 文件 / 118 用例全绿。

> **Wave 3a 浏览器闭环 eval（2026-11-17）**：`eval` 新增 4 场景真实 Chrome 闭环（快照驱动首跑 + 二次零合成 / 断言报告 / 缓存随记忆失效 / PROGRAM_STUCK 回退），
> `shanhai-eval run --browser` 出指标。eval 抓到并修复 `memoryFor` 缓存对「外部清除记忆」无感知的链路 bug（按文件 mtime/存在性失效）；
> 并固化行为特性：**无锚点（role+name）程序不依赖记忆，记忆清除后仍可缓存回放**。剩余：4（截图+视觉链路）与预览面板/WSL 等产品化项。

## 6. 关联

- `packages/browser-agent/` — 本决策保留并接线的主体。
- `docs/BROWSER_AGENT.md` — 方案 v2.0 全文。
- `docs/PLAN-REMAINING-46.md` — W2 路线修正。
- ADR-0024：`ToolServices.browser` 继续为 `unknown`，本决策不改为进程内服务。
- ADR-0062：MCP 管理 UI 复用，浏览器 server 作为普通条目出现。

> AI生成
