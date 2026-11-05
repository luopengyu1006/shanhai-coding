# ADR-0087 · 飞书远程控制层（v1）：手机下发任务 + ask_user / 权限 / 任务书审核

- 状态：采纳（2026-11-05）
- 触发方：用户目标「任务发下去后，用手机处理所有待处理情况，并能看到完整执行历史」
- 关联：`@shanhai/remote` / migration 018 / `packages/desktop/src/remote` / `shanhai remote`

## 1. 背景

codeL 已有真挂起的人类输入模型（`human_input_pending` + `resumeHuman`）、全量事件
（`session_event`）与权限闸门（`PermissionBroker`），但所有出口都绑定桌面 renderer。
用户离开电脑时：

- `ask_user` 默认 5 分钟超时 → 挂起被清，回到 `awaiting_user` 之外；
- 权限审批 2 分钟自动拒绝；
- 桌面关窗即退出进程（非 macOS），远程控制链路随之消失；
- 任务书 `pendingDecision` 只能在桌面点批准。

## 2. 决策

### 2.1 桥必须与 runtime 同进程

`ask_user` / permission 的等待 Promise 活在跑 run 的进程内（见
`SQLiteHumanInputBridge.submit`）。跨进程只读 DB 无法回答，因此：

- desktop：桥嵌入 Electron 主进程（`attachRemote`）；
- headless：`shanhai remote start` → `daemon run --remote` → 由 `remote.ts` 自己
  bootstrap 一份带 provider 的 runtime；
- 用 `<dataDir>/remote.lease.json`（pid + 15s 心跳，60s 过期）保证同一时刻只有一个
  飞书长连接消费者。

### 2.2 接入方式：自建应用 + 长连接

`@larksuiteoapi/node-sdk`：

- `WSClient` 订阅 `im.message.receive_v1` / `card.action.trigger`，**不需要公网 IP**；
- 卡片更新用 `im.message.patch`，文件用 `im.file.create` + `im.message.create`。

### 2.3 交互模型

| 场景 | 行为 |
|---|---|
| 话题未绑定 | 发「启动卡」：项目下拉 + 任务输入 + 提交（提交即建会话） |
| 已绑定且空闲 | 直接发任务，不再弹卡 |
| 已绑定且运行中 | 默认**入队**（`pending_input` 落盘），`/steer` 或按钮插话 |
| 等待 ask_user | 文本消息优先当作答案（多题按顺序），并回执 |
| `/new` | 重新弹启动卡 |
| `/pending` | 待办中心：ask_user / permission / mission |
| `/sessions` `/switch` `/history` | 会话列表 / 切换 / 导出 Markdown |
| `/stop` | 中断运行或取消挂起提问 |
| 群聊 | `groupMode='topic'` 仅话题群；`off` 只支持单聊 |

### 2.4 超时语义

- ask_user 默认 **24h**（`humanInputTimeoutMs`，可由 `remote.json` 覆盖）；
- 权限审批默认 30min（`PermissionBroker({ timeoutMs })` / `RemotePermissionBroker`）；
- 超时仍按「拒绝 / timeout」收尾（安全不变量不放松）。

### 2.5 跨重启回答（内核修复）

原实现的挂起记录重启后只能 `listPending`，`submit` 因 inflight 为空返回 false，
导致「第二天早上点卡片报错」。本卡新增 `SQLiteHumanInputBridge.hydratePending()`：
启动时把未过期的 row 重新装回 inflight（resolver 空实现）并按剩余时间重挂定时器。
`resumeHuman` 用 row 里的 messageLog 起新一轮 run，语义与在线时一致。

### 2.6 待办对账

`RemoteService` 启动 + 每 60s：

- 拉 `humanInputRepo.list` / `permissionBroker.listPending` / mission state 文件；
- 没有卡片的补发；已不在 pending 的卡片 patch 成「已失效」；
- `remote_event_seen` 保证飞书重推不重复执行。

### 2.7 持久化（migration 018）

```sql
remote_session      -- session ↔ 飞书 chat/thread（历史列表、反向查找）
remote_thread       -- chat/thread → 当前 session 指针
remote_pending_map  -- requestId → 卡片 message_id（改卡 / 幂等 / 对账）
remote_event_seen   -- 事件幂等（7 天清理）
```

### 2.8 安全

- `allowedOpenIds` 为空 → fail-closed（拒绝所有人）；
- 卡片回调校验 operator open_id；
- `app_secret` 只存 `secrets.enc`（AES-256-GCM），`remote.json` 仅存 ref；
- critical 权限（`requiresReview`）强制「仅本次允许」，远程不绕过；
- 托盘菜单提供「停用飞书远程」一键断电。

## 3. 配置

`<dataDir>/remote.json`（desktop 的 dataDir 是 Electron userData；CLI 是 `~/.shanhai`）：

```json
{
  "enabled": true,
  "appId": "cli_xxxxxxxx",
  "appSecretRef": "feishu.appSecret",
  "allowedOpenIds": ["ou_xxxxxxxx"],
  "projects": [
    { "alias": "codel", "label": "codeL", "workspaceRoot": "D:/Agent/deerflow-local-code/codeL" }
  ],
  "defaultProject": "codel",
  "askUserTimeoutMs": 86400000,
  "permissionTimeoutMs": 1800000,
  "progressUpdateMs": 5000,
  "allowSessionScope": true,
  "groupMode": "topic"
}
```

写入 app_secret：

```bash
shanhai remote set-secret --data-dir <dataDir> --value <app_secret>
```

## 4. 飞书开放平台前置

1. 自建应用 + 机器人能力；
2. 事件订阅选择「长连接」；
3. 订阅 `im.message.receive_v1`、`card.action.trigger`；
4. 权限：发送消息 / 读取单聊消息 / 读取群 @ 消息 / 上传文件；
5. 把机器人拉进目标单聊或话题群。

## 5. 影响与边界

- 不改变桌面 IPC / renderer 契约；
- 事件出口复用 `runtime.pool.subscribe`，与 renderer 并行、互不影响；
- 进度卡只推里程碑（run / 工具失败 / todo / 错误），**不推 token 流**，原地 patch 节流 5s；
- v1 限制：纯文本（图片/文件后续）、Markdown 导出（HTML 后续）、普通群 @bot 延后。

## 6. 验证

新增测试：

- `packages/remote/src/{intents,cards,remote-service}.test.ts`：命令 / 卡片 / 启动卡 / ask 回答 / 幂等；
- `packages/storage/src/repos/remote-repository.test.ts`：migration 018 + 绑定 / 待办 / 幂等；
- `packages/kernel/src/orchestrator/sqlite-human-input-bridge-hydrate.test.ts`：重启后 `submit` 命中。

手工验收：手机发任务 → 收到进度卡 → LLM 触发 `ask_user` → 卡片点选 → run 继续 →
桌面同步显示「我选了 X」→ `/pending` 可看到全部待办 → `/history` 下载完整 Markdown。
