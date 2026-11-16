# ADR-0089 — 飞书远程常驻与「桥装配成功」解耦，未启动原因可见

- 状态：已采纳（Accepted）
- 日期：2026-11-16
- 决策者：Desktop / Remote Team
- 关联：ADR-0087（飞书远程控制层）、ADR-0088（声明式 UI / 资源卡）
- 标签：desktop / remote / tray / observability / window-lifecycle

## 1. 背景

打包版出现一组**看起来互不相关**的现象：飞书不再回消息、任务栏右下角托盘图标消失、点关闭窗口直接退出进程。
排查后确认三者同源，且**都不是代码缺陷**：

- 数据目录 `%APPDATA%\@shanhai\desktop` 里 `remote.json` 与 `secrets.enc` 丢失（同目录其它文件完好）；
- `remote.log` 自 2026-11-15T10:34Z 起每次启动只有一行
  `[remote] 未启动：未找到 remote.json（...）`，此前（11-14 14:10 ~ 11-15 00:07）桥工作正常，
  含 `media delivered 5/5`；
- 代码链路：`attachRemote` → `loadRemoteSettings` 返回 `settings === null` → 返回 `null`，
  而 `main.ts` 的三处行为都挂在「`remote !== null`」上：
  1. `window.on('close')` 的拦截条件是 `isQuitting || !keepInTray || remote === null`；
  2. `keepInTray` 只在 `startRemote()` 成功分支置 `true`；
  3. `ensureRemoteTray()` 也只在成功分支被调用。

于是**一份配置文件丢失，同时静默改变了三件事**：远程能力消失、托盘消失、窗口关闭语义被换成「退出」。
更糟的是提示链路缺失：`remote-settings-panel.tsx` 的告警条件是 `view?.issue && view.enabled`，
而文件根本不存在时 `enabled === false` —— 设置页一条提示都不显示，用户只能去翻 `remote.log`。

根因不是「文件为什么会丢」（那是环境/运维问题，无法从仓库证据定论），而是两个工程缺陷：

- **P1 行为耦合**：一个可选能力的**装配成功**被当成窗口生命周期与托盘常驻的开关；
- **P2 可观测性缺口**：未装配原因只写日志，打包版没有可见控制台，用户侧等同于「无提示」+「没有提示入口」。

## 2. 备选项

| 方案 | 评估 |
|---|---|
| A. 保持现状：装配失败即退回「无托盘 + 关窗即退」 | 零成本；但配置一坏就像换了个软件，用户无法归因，且与「关闭」这一基础交互语义冲突 |
| B. 托盘/关窗无条件常驻，不依赖任何远程配置 | 行为稳定；但改变了未配置远程用户的默认窗口语义（原来关窗就退出），属于扩大默认常驻面 |
| C. 常驻与**配置层启用**（`remote.json` 的 `enabled`）绑定，装配失败只降级为「未启动」，并把原因一路暴露到托盘菜单 / 设置页 / 主界面 | 保住「用户显式启用才常驻」的既有语义，同时把「装配失败」与「窗口语义」切开；需新增 issue 贯通链路 |
| D. C + 启动期弹模态对话框强制提示 | 最醒目；但远程是可选能力，未配置/配置损坏不该打断启动主流程（违反 §0.1 硬规则「失败不阻断主链路」） |

选 **C**。D 的提示强度用「顶栏常驻 pill + 托盘菜单原因 + 设置页告警」三处常驻但非阻塞的方式实现。

## 3. 决策

1. **常驻判定源改为配置层**：`startRemote()` 先读 `readRemoteSettingsFile(dataDir).file.enabled`；
   为 `true` 时无论装配成功与否都 `keepInTray = true` 并 `ensureRemoteTray()`。
2. **窗口关闭只看 `keepInTray`**：`window.on('close')` 条件去掉 `remote === null`，
   即「配置已启用 → 关窗隐藏」，不再因为一次装配失败退化成「退出」。
3. **未启动原因结构化**：主进程持有 `remoteIssue`，经 `attachRemoteSettingsIpc({ issue })`
   注入 `RemoteStatusView.issue`（契约新增字段）；`stopRemote()`（用户主动停用）清空该值，
   避免托盘继续显示上一次的报错。
4. **三处可见**：
   - 托盘：tooltip 与菜单直接显示「未启动 + 原因」，未启动时把「停用飞书远程」换成「重试连接」
     （未装配时停用无意义，重试才是用户意图）；
   - 设置页：`!view.exists` 时给「配置文件未找到，可能是重装/清理时被删除」的专门告警，
     `view.issue` 时给「当前未能启动」；
   - 主界面：新增 `RemoteBridgePill`（30s 轮询 `shanhai.remoteSettings.status`），
     `issue` 非空才渲染「飞书未连接」，`title` 带完整原因。
5. **展示层与取数层分离**：`RemoteBridgeBadge`（纯展示）+ `remoteBridgeIssueOf`（纯函数）
   + `RemoteBridgePill`（轮询组合）。renderer 测试环境是 node（无 jsdom 定时器），
   拆分后展示层与判定函数可用 `renderToStaticMarkup` 覆盖。

## 4. 后果

- 正面：
  - 配置损坏不再改变窗口关闭语义 —— 「关闭」只有「隐藏」与「退出」两种语义，
    分别由 `keepInTray` 与 `isQuitting` 明确控制；
  - 未装配原因第一次进入用户可见面（托盘 / 设置页 / 顶栏），排查从「翻 remote.log」变成「看一眼顶栏」；
  - `RemoteStatusView.issue` 是可选能力状态机的通用出口，后续其它未装配原因（密钥缺失、
    租约被占用）可复用，不需要再改渲染层。
- 负面：
  - 多了一层「配置层启用」的磁盘读（启动期一次，忽略不计）；
  - 托盘在装配失败时仍然存在，用户可能误以为远程正常 —— 由菜单首项的「未启动 + 原因」缓解；
  - `RemoteStatusView` 增必填字段，属于跨进程契约变更（已同步 contracts / desktop / renderer 三端）。
- 约束：
  - 未启动时托盘「停用」入口被「重试连接」替代；停用保留在设置页（那里才是配置的权威入口）；
  - 顶栏 pill 不引入 jsdom 依赖，保持 renderer 测试环境为 node。

## 5. 关联

- ADR-0087（飞书远程控制层 v1）：本次只在**装配生命周期与可见性**上做增量，不改远程协议、卡片与幂等语义。
- ADR-0088（声明式 UI / 资源卡）：顶栏 pill 复用该 ADR 建立的「纯展示组件 + data-* 断言」测试范式。
- 未决（同批记录，不在本 ADR 决策范围）：
  - `remote.json` / `secrets.enc` 在两个数据目录（打包版与 `.shanhai-dev`）同时丢失的原因仍未知，
    候选为卸载/清理工具/安全软件；后续若复现，需要在启动期对配置缺失做「一次性备份留档」，
    此次不引入（无证据，避免过度设计）。
