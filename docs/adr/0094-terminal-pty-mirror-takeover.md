# ADR-0094 · 持久终端会话接 PTY + 右栏终端镜像 + 人机接管仲裁

- 状态：已采纳（Accepted）
- 日期：2026-11-18
- 决策者：Desktop / Kernel Team
- 关联：SPEC §9.3.2（terminal_* 工具）、ADR-0092（浏览器预览面板 · 推送通道同型）、ADR-0074（原生模块 Electron ABI 双轨）、ADR-0069（session released 清理钩子）
- 标签：terminal / pty / desktop / renderer / guard / ipc

## 1. 背景

M2 的 `terminal_*` 五件套用 child_process 管道实现（SPEC 注释自认「M2 使用子进程 backend（环境无 node-pty）；M5 runtime 可切换到 PTY」）。两个场景撞墙：

1. **ssh 交互登录走不通**：无 TTY 时 ssh 不分配远程 pty，密码提示不读 stdin 管道（/dev/tty / askpass），密码认证的服务器在管道模式下登录不进去；无回显导致模型 send 后 read 为空 → 误判失败 → 重发 → **命令双执行**。
2. **用户想看到并接管**：浏览器链路（ADR-0092）已提供投屏面板与「让 Agent 看这一屏」；终端需要同构物，且终端天然双向——用户接管输入是浏览器链路刻意绕开（ADR-0092 决策 7）的新维度。

同时发现一个**安全缺口**：Guard 的 `carriesShellCommand` 把 `terminal_send` 列入「携带 shell 命令」名单（execution-plan.ts），但 `buildExecutionPlan` 没有 `terminal_send` 分支、`planShell` 只读 `args.command` 而 send 的载荷在 `args.data` → **data 完全不进命令语义解析**。`rm -rf /` 在 `run_command` 升格 destructive 必弹窗，经 `terminal_send` 发送零审查零升格（create 时只审了 `ssh user@host` 这一行）。

## 2. 备选项

| 方案 | 评估 |
|---|---|
| A. 保持子进程管道 + 面板渲染裸流 | ssh/交互程序不可用（无回显/无 TTY）；接管体验破碎（敲键盘无反应）；xterm 渲染裸流无 ANSI 语义 |
| B. **node-pty（ConPTY）PTY backend + 子进程自动降级** | 真 TTY：回显、控制字符（Ctrl+C）、交互式程序、ssh 密码提示全部可用；VS Code 集成终端同款技术栈；`node-pty` 已在 pnpm allowBuilds 白名单（M2-14 预铺） |
| C. 远端 tmux + 每命令单发 ssh | 状态放远端，但密码认证服务器不可用；依赖远端装 tmux；通用性差 |

选 **B**。降级链保证韧性：`SHANHAI_TERMINAL_PTY=0` 或 require 失败（未装/ABI 不匹配）→ 子进程 backend（M2 行为）。

## 3. 决策

1. **PTY 只换管道，不换命令语义**：PTY backend 复用 `run_command` 的方言解析（`resolveShell`：cmd/PowerShell/bash 自动判定），仅去掉 PowerShell 的 `-NonInteractive`——交互提示符正是 PTY 的价值。命令死 = 会话死（`terminal_status` 可见），不引入「命令退出回提示符」的语义分歧。
2. **输出双通道 fan-out**：清洗流（`AnsiStreamFilter` 流式状态机，跨 chunk 转义序列安全；进 buffer 供 `terminal_read`）+ 原始流（含 ANSI，`onOutput` 推给面板 xterm.js 直吃）。**ANSI 清洗必须在服务层做**：模型上下文吃到裸转义序列是上下文污染。
3. **`terminal_send` 接 Guard 命令审查（P0 安全修复）**：`buildExecutionPlan` 新增 `planTerminalSend` —— `data` 按行拆开逐行过 `buildShellCommands`，与 `run_command` 同规：`rm -rf /` 升 destructive 必弹窗，`ls` 只读不惩罚（ssh 会话内不弹窗）。同步清理 `guard.ts` 的 `terminal_exec` 死名（SPEC 旧名，五件套里不存在）。
4. **增量读回锚点**：`TerminalState.lastReadOffset`，`terminal_read` 默认 `from='increment'`（自上次读取以来的新增段，send → read 天然配对成请求-响应），`from='start'` 回看历史不动锚点（保留旧 outputPriority 30 行裁剪语义）。超 8000 字符截头部并推进锚点，`remainingChars` 提示续读——与附件链路「给定位锚点」的修复同型。buffer 滚动截断时锚点同步下移。
5. **接管仲裁（本 ADR 唯一的新设计点）**：`owner: 'agent' | 'user'`。面板 attach → `owner='user'`，此时 `terminal_send` 返回 `toolErrorCode='user_controlled'`（nextAction：等待交还或 ask_user）；detach 交还恢复。**绝不允许双写**——用户敲密码中途被模型插入字符是实打实的事故。单流设计的天然红利：接管期间用户的全部输入输出在同一条 pty 流里，模型交还后一次增量 read 即可看到「刚才发生了什么」，零同步代码。面板键盘写回仅 `owner=user` 时放行（IPC 侧双保险）。
6. **会话找回**：新增 `terminal_list`（列本 session 全部终端）+ `terminal_create` 回显 activeTerminals 引导复用。不进 system prompt 注入（与 skillCatalog 不同型）——避免 cache prefix 抖动与 prompt builder 改动，工具面引导已可解决「上下文压缩后 terminalId 丢失 → 重复登录」。
   修订（2026-11-19 实测）：六件套 manifest 的 `stages` 初版误声明 `['implement','verify']` —— select() 按阶段裁剪工具面，explore 阶段（任务默认起步段；ssh / dev server / REPL 恰是 explore 高频需求）terminal_create/send/read/status/kill 连候选集都进不了，模型全程只见 run_command（CORE 强制集免死），且其 whenToUse / suggestedTool 全程引导 terminal_create —— 引导指向模型看不见的工具，与 artifact 被裁事故（ae0631b）同构。已改为全阶段声明，并新增 PROTECTED_TERMINAL_TOOL_PATTERN 保护 create/send/read 不被 schema 预算裁剪（status/kill/list 为辅助面，允许预算竞争）。
7. **生命周期**：registry 升格为 kernel bootstrap 装配的 `TerminalService` 实例（`ctx.services.terminals` + `RuntimeHandle.terminals`）；`onSessionReleased` 钩子（ADR-0069 同位）调 `releaseSession`：kill 该 session 全部活终端并清 registry（ssh / dev server 不泄漏）。跨 run（同 session）不回收——「认证一次、状态保持」正是本能力的目标。工具层保留模块级 fallback 实例（单测 / 旧装配）。
   修订（2026-11-19 打包版实测复盘）：**跨 run 保留被推翻**。实证（s-mwmu9opp 会话）：4 个 run 共 8 次 terminal_create、0 次 terminal_list——模型从不复用，保留只产生堆积（含两次 rollback 后 5 个旧终端残留），且 read 锚点事故期间模型连开新终端绕路。改为 **run 级生命周期**：每个 terminal_* 工具入口调 `releaseRun(sessionId, ctx.runId)`，清掉「出生 run ≠ 当前 run 且 owner=agent」的终端（owner=user 用户接管中的保留）；新任务第一次碰终端即干净世界，旧 terminalId 报 not found 引导模型重建。决策 6 的「跨 run 找回」随之收敛为「同 run 内找回」。
8. **推送链路**（ADR-0092 同型）：`TerminalService.onOutput/onState` → desktop main.ts 订阅 → **16ms 微批合并 + 单终端 512KB 强制冲刷**（cat 大文件洪峰保护）→ `webContents.send('shanhai.terminal.event', payload)`；不进 `shanhai.event` 信封、不落 SQLite。控制走窄通道 `shanhai.terminal.control`（list/attach/detach/input/resize/kill/snapshot 枚举白名单），不经 pool、不进 MCP——终端工具是 builtin，服务在 main 进程内，无需浏览器链路的 MCP 转发。
9. **「让 Agent 看这一屏」终端版**：清洗文本快照（`terminalSnapshotTail`，24KB ring buffer 取尾部、行边界对齐）走 steer 纯文本注入——比浏览器帧转 base64 图片更省 token 且无损；固定前缀文案可审计（同 ADR-0092 决策 4）。
10. **native 模块双 ABI**（ADR-0074 同轨）：`node-pty` 声明为 tools-builtin `optionalDependencies`；`rebuild-electron.cjs` 用 `@electron/rebuild`（buildPath=tools-builtin）编 Electron ABI 版入 `.cache`，编译后立刻还原 Node ABI；dev 态 `electron-main.cjs` 的 swap hook 泛化为模块清单循环（better-sqlite3 + node-pty）；打包态 `after-pack.cjs` 覆盖 `app.asar.unpacked`。**node-pty 全程 optional 语义**：未装/编译失败只降级子进程 backend，不阻塞 install / 启动 / 打包。
11. **显式降级**（ADR-0018）：preload 未实现订阅 → 面板「镜像通道不可用」；PTY 不可用 → 面板状态行显示「管道」backend。不伪造可用态。

## 4. 后果

- 正面：
  - ssh 交互登录、密码认证服务器、mysql/redis-cli/REPL/`docker exec -it` 全部打通，且不特化 ssh（通用 PTY 能力）；
  - 「认证一次、状态保持」兑现：同 session 跨 run 复用终端（`terminal_list` 找回）；
  - Guard 缺口修复：终端会话内命令与 `run_command` 同规审查，ssh 远程操作不再绕过 destructive 升格；
  - 用户接管是审计友好的显式状态（owner 字段 + 面板视觉 + transcript 可见）。
- 负面 / 暴露面（有意接受并记录）：
  - **用户接管期间的键盘输入不过 Guard**（人类行为天然免责），但它会流进 buffer → `terminal_read` → transcript：用户在终端手敲 `mysql -u root -p真实密码` 会落库。已知的缓解是凭据走密钥/agent 而非面板明文；后续可加读回侧脱敏（未做，显式记录）；
  - `terminal_send` 的 Guard 解析对 REPL 语境有误判可能（REPL 表达式被当命令解析）——只影响权限分级（偏保守），不影响执行；交互程序回答（y/n）解析不出 riskFlags 按 tier 回落，行为与旧版一致；
  - dev 态 ABI swap 复杂度 +1 个模块（node-pty 与 better-sqlite3 同一机制分摊，边际成本低）；
  - PTY 下 `cat` 大文件的洪峰由微批 + ring 上限兜底，但极端情况下 xterm scrollback 会丢头部（可接受，snapshot 补尾部）。
- 约束：
  - `terminal.control` 只允许 7 个枚举 action；`input` 仅 `owner=user` 放行；
  - ConPTY 要求 Windows 10 1809+；`SHANHAI_TERMINAL_PTY=0` 逃生口保留；
  - 跨 session 终端不可见（session 隔离是安全边界，不提供全局终端池——跨 session 持久是后续产品决策，本 ADR 不做）。

> AI生成
