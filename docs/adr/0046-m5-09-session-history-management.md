# ADR-0046 · M5-09 会话历史管理 — 纯展示 UI + 5 IPC channel + SQL LIKE 全文搜索

- **状态**：accepted
- **日期**：2026-10-11
- **关联**：[SPEC §19 M5-09](../SPEC.md#L4509) · [PROGRESS §60.6 / §61.6](../PROGRESS.md) · ADR-0022（最小面 service handle 范式）· ADR-0042（RuntimePool 同进程多 session）· ADR-0045（权限规则管理面板范式）

## 上下文

SPEC §19 `M5-09` 把「会话历史管理」列为 renderer + kernel 范畴任务卡，覆盖 5 块：
① 列表 ② 全文搜索（命中消息内容）③ 标签 ④ 归档 ⑤ 导出（md / json）。SPEC 行明示
前置 M5-08（v1.50 已勾选，RuntimePool 多 session）+ 全文搜索（v1.14 / A-1 ripgrep
通道已接）。

PROGRESS §60.6 + §61.6 已明确「M5-09 现前置可开工」。Phase 2 待办 fork（克隆 session
+ 关联 events 全量复制）工作量超出本卡范围（需 SessionRepository 扩 `clone()` + 新
session 在 RuntimePool 中开第二条 attach handle），按 §0.1 hard rule 9 单卡做窄，
**Phase 1 落地前 4 块 + 导出 JSON**；fork 留作 M5-09-b（或 M5-19-b）单独勾选。

## 决策

### 1. IPC 通道（5 条，§13.1 envelope 形态）

| 通道 | params | result |
|---|---|---|
| `shanhai.session.history.list` | `{ projectKey?, includeArchived?, limit?, titleContains? }` | `{ sessions: SessionHistorySummary[] }` |
| `shanhai.session.history.search` | `{ query, caseInsensitive?, maxResults?, projectKey?, messagesOnly? }` | `{ hits: SessionHistorySearchHit[], sessionIds: SessionId[] }` |
| `shanhai.session.tags.set` | `{ sessionId, tags }` | `{ sessionId, tags }` |
| `shanhai.session.archive` | `{ sessionId, archived? }` | `{ sessionId, archived }` |
| `shanhai.session.export` | `{ sessionId }` | `{ sessionId, exportedAt, json, eventCount, byteSize }` |

`IpcChannel` 与 `IPC_WHITELIST` 同步扩 5 条（`contracts/src/types/ipc.ts`）。

### 2. `SessionHistoryService`（kernel 包，新文件 `services/session-history.ts`）

鸭子类型依赖（与 A-1/A-2/A-3 / B-02 同型策略）：
- `SessionHistoryRepoLike.listSummaries / setTags / setArchived / exportEventsJson`
- `SessionHistoryEventStoreLike.scanForSearch`（新方法，`EventStore` 内 JOIN session
  走 `e.type LIKE 'message.%'` 初筛 + payload 列透传，service 层做 RegExp 二次
  过滤 + snippet 抽取）

**为什么 SQL LIKE + 内存正则，不走 ripgrep**：
- events 表行数 ≤ 几万级；payload 单行通常 200~2000 字符
- 启动新 rg 进程的固定开销（spawn + NDJSON 解析器）远大于 SQL 一次查询 + 内存扫描
- §0.4 / §1.4 净化口径一致：所有 caller（USER）由 storage 端限定上限（hardCap=5000）；
  service 层 `maxResults` 截断与 SQL `LIMIT` 双重守门

**snippet 抽取**：命中位置居中 ±60 字符；首/尾省略号（`…`）；保留原始换行符
（JSON 长字符串常含换行 → UI 渲染保留）。

**正则元字符按字面量匹配**（§0.10 守门）：用户预期 `submit 视为 "包含该词"`，不按
正则语义——escape 所有 `. * + ? ^ $ { } ( ) | [ ] \` 后再编译 RegExp。无效正则抛
`Error` → router 转 `E_BAD_REQUEST`。

### 3. `SessionRepository` 扩 4 方法

- `listSummaries({ projectKey?, includeArchived?, limit?, titleContains? })`
  —— 轻量列表（不含 events payload），默认排除 archived，LIKE 过滤 title
- `setTags(id, tags)` —— 覆盖式写 `tags_json`：trim + 去空 + 去重 + 字典序排序；
  session 不存在抛错
- `setArchived(id, archived)` —— flip `status`（archived ↔ idle）；session 不存在
  抛错
- `exportEventsJson(id)` —— 序列化全量 events + meta 为 JSON 字符串；不写盘
  （caller 负责落盘）；eventCount + byteSize 一并返

### 4. 装配链（runtime bootstrap）

- `bootstrapRuntime` 增 `historyService: SessionHistoryService` 字段；构造
  `new SessionHistoryService({ repo: sessionRepo, events: eventStore })`
- `desktop/main.ts` 装配 `IpcRouter({ ..., history: runtime.historyService })`
- `IpcRouter.RouterOptions.history` 可选注入（向后兼容：未注入时 5 channel 返
  `E_NOT_READY`）
- 5 channel **不需 pool**（仅读 / 写 session_meta，不并发争夺 session_lock）——
  `needPool` 守门白名单扩展

### 5. renderer `SessionHistoryPanel`（纯展示）

5 个子组件 + 1 个容器（与 M5-16 PermissionRulesPanel 同范式）：

- `SessionHistorySearchBox` —— query 输入 + 大小写 checkbox + submit / clear
- `SessionHistorySearchResults` —— 命中段（hits 列表 + busy 占位）
- `TagEditor` —— 单行标签编辑（FormData + 逗号分隔 + 提交）
- `SessionRow` —— 单会话行（标题 / projectKey / events 计数 / 「归档」「取消归档」「导出」 + 内嵌 TagEditor）
- `SessionHistoryEmpty` —— 空态（分「无历史」与「搜索无命中」两种文案）
- `SessionHistoryPanel` —— 容器（visible 仅在 caller 传了 `onExportHistorySession` 时为 true；保持向后兼容）

`AppProps` 增 12 个 optional 字段 + `buildSessionHistoryPanelProps` / `buildSessionHistoryHandlers` 两个 helper（complexity 拆分 ≤ 15）。

### 6. §0.1 守门

- App 主线不变：data 通过 caller 注入；未注入时不渲染
- 所有错误以 error 字段展示（`userMessage` 形态），不抛
- 调用方（store）负责 `invoke` IPC；本组件仅 props + 回调
- SessionHistoryPanel 边界由 caller 控（`onExportHistorySession !== undefined` 时为 visible）

## 不实施（§0.1 hard rule 9）

- **fork 分支** —— 需 `SessionRepository.clone()` + events 全量复制 + 新 RunHandle
  走 RuntimePool；工作量超出本卡，留 Phase 2 单卡勾选
- **md 导出** —— 本卡仅 JSON（结构化）；md 是另一种 schema（时间线、消息分组），
  与 markdown 序列化器耦合更深，留 Phase 2
- **删除会话** —— §0.1 守门要求 destructive 操作不可静默执行；删除走 M5-06 已有
  RecoveryService + 显式 confirm UI（与撤销独立轨道）
- **全文搜索的语义通道** —— A-2 已实装语义通道但 spec 不要求本卡打通；
  search 仅做字面 / 正则匹配，semantic 留 M3-04 / M5-22 性能轮

## 影响

### 新增文件（4）

| 文件 | 内容 |
|---|---|
| `apps/renderer/src/app/session-history.tsx` | SessionHistoryPanel + 5 子组件（SearchBox/SearchResults/TagEditor/SessionRow/Empty） |
| `apps/renderer/src/app/session-history.test.tsx` | 11 用例（visible/empty/search/matched/error/archived/tags/clear/case-insensitive） |
| `packages/kernel/src/services/session-history.ts` | SessionHistoryService（list/setTags/setArchived/exportJson/search） |
| `packages/kernel/src/services/session-history.test.ts` | 8 用例（list exclude archived / setTags 清理 / setArchived flip / search query 必填 / search 大小写 / search 元字符字面 / search maxResults 截断） |
| `packages/storage/src/repos/session-repository.test.ts` | 14 用例（listSummaries 4 过滤 + setTags 3 + setArchived 3 + exportEventsJson 2 + 摘要形态） |

### 修改文件（6）

| 文件 | 变更 |
|---|---|
| `packages/contracts/src/types/ipc.ts` | `IpcChannel` + `IPC_WHITELIST` 扩 5 条 session.history.* / session.tags.set / session.archive / session.export；新增 6 envelope 类型 |
| `packages/storage/src/repos/session-repository.ts` | 增 `listSummaries / setTags / setArchived / exportEventsJson` 4 方法 + `SessionSummary` 类型 |
| `packages/storage/src/repos/event-store.ts` | 增 `scanForSearch` 方法（JOIN session + type LIKE + 位置参数，limit hardCap 5000） |
| `packages/kernel/src/index.ts` | export services/session-history |
| `packages/kernel/src/runtime/bootstrap-runtime.ts` | `RuntimeHandle.historyService` 字段 + 构造（鸭子类型 repo + events） |
| `packages/desktop/src/ipc/ipc-router.ts` | `RouterOptions.history` + 5 handle 方法 + `needPool` 守门扩展 5 条豁免 |
| `packages/desktop/src/main/main.ts` | 注入 `history: runtime.historyService` |
| `apps/renderer/src/main.tsx` | `AppProps` 增 12 optional 字段 + `buildSessionHistoryPanelProps/Handlers` 双 helper + `<SessionHistoryPanel>` 渲染 |

### SPEC / 文档

- SPEC §19 `M5-09` `[ ]` → `[x]`（Phase 1）
- SPEC §20.2 登记 ADR-0046
- SPEC §21.4 SPEC v1.53 变更行
- PROGRESS §63 流水登记
- fork / md 导出 / 删除 → §19 卡级脚注精化（Phase 2 候选）

## 验收口径

### §19 M5-09 Phase 1 验收

```
✓ pnpm verify EXIT=0
✓ renderer 11 用例全绿（含 search / tags / archived 切换 / matched 标注 / error 显示）
✓ desktop 9 用例全绿（含 needPool 豁免 / E_NOT_READY 向后兼容 / E_BAD_REQUEST 三处）
✓ storage 14 用例全绿（含 listSummaries 4 过滤 / setTags 清理排序 / setArchived 双向 flip / exportJson 形态）
✓ kernel 8 用例全绿（含 search 大小写 / 元字符字面 / maxResults 截断 / query 必填)
✓ lint 0 errors / 0 warnings
✓ typecheck 14 workspace 0 错
✓ check:boundaries 0
✓ ci:guard 通过
✓ Test Files 140 passed（v1.52 baseline 137 → +3）
✓ Tests 2005 passed（v1.52 baseline 1962 → +43）
```

### 端到端实证（待 v1.54+ 真实渲染后）

```
1) 用户切到「会话历史」面板 → 调 `shanhai.session.history.list` → 返最近 100 条（archived 排除）
2) 用户输入「auth」+ 点搜索 → 调 `shanhai.session.history.search` → ripgrep 通道扫 events
   → 返 5 hits + 3 命中 sessionIds（前端行带 matched class）
3) 用户在某行改 tags → 调 `shanhai.session.tags.set` → repo.setTags 去空去重排序落库
4) 用户点「归档」→ 调 `shanhai.session.archive` → status='archived' → 列表自动刷新（下次 list 不见）
5) 用户点「导出」→ 调 `shanhai.session.export` → 拿 json 字符串 → renderer 触发下载
   （或复制到剪贴板 —— 本卡由 caller 决定落盘路径）
```