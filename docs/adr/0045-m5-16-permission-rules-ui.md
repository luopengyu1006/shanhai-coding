# ADR-0045 · M5-16 权限规则管理 UI — 纯展示、3 条 IPC channel、UI 层 scope 过滤

- **状态**：accepted
- **日期**：2026-10-11
- **关联**：[SPEC §11.1](../SPEC.md#L2858-L2910) · [SPEC §13.5](../SPEC.md#L3569-L3570) · [SPEC §19 M5-16](../SPEC.md#L4516) · [PROGRESS §60.6](../PROGRESS.md) · ADR-0018（消除占位）· ADR-0019（接真 WorkingMemoryService）

## 上下文

SPEC §11.1 白名单记忆规则最后一行规范：**"UI 必须提供「权限规则」管理页：查看全部规则、命中次数、一键撤销、按 scope 过滤"**。SPEC §19 M5-16 把这条规范显式列为任务卡，前置 M1-15（Guard.authorize + PermissionRule 增删查 + 指纹生成）。

现状（[PROGRESS §60](file:///d:/Agent/deerflow-local-code/codeL/docs/PROGRESS.md) 已盘点）：

- `@shanhai/guard/src/guard.ts`：`Guard.listRules(scope?) / addRule / removeRule / isYolo / setYolo` 全部已就位（[L82-102](file:///d:/Agent/deerflow-local-code/codeL/packages/guard/src/guard.ts#L82-L102)）；命中 `r.hitCount += 1` 的累加已在 `authorizeViaRule` 内实现（[L74](file:///d:/Agent/deerflow-local-code/codeL/packages/guard/src/guard.ts#L73-L74)）
- `@shanhai/contracts/types/permission.ts`：`PermissionRule / AllowScope / PermissionEffect / PermissionTier` 类型已就位
- `@shanhai/desktop/runtime-bootstrap.ts`：`runtime.guard` 已在装配链上就位（M1-15 阶段即注入）
- `apps/renderer/src/app/layout.tsx`：现有 `PermissionDialog` 仅是审批弹窗（[L62-110](file:///d:/Agent/deerflow-local-code/codeL/apps/renderer/src/app/layout.tsx#L62-L110)），**没有"权限规则管理面板"**
- IPC channel 白名单当前仅含 `shanhai.permission.decide`；§13.5 写但未实现：`shanhai.permission.rules.list / .remove`

约束：

- §0.1 硬规则 9：纯展示组件，事件与状态从 caller 注入；不引第三方 UI 库
- §0.4 显式失败：错误以 `userMessage` 字段展示，不抛
- §13.1 IPC 后台口径：channel 走白名单 + envelope 形态（`{ ok, result?, error? }`）
- App 主线保持纯函数式，新 Panel 字段全部 optional（与 M5-11 taskPanel 守门一致）

## 决策

### 三栏布局

**`PermissionRulesPanel`** 作为右侧栏第三个面板（与 `SessionList / TaskPanel / Dashboard` 同位），四段式：

1. **标题段**：显示「权限规则」+ 当前 scope 过滤器 + 总命中数（全部规则 `hitCount` 之和）
2. **scope 过滤段**：5 档 toggle —— `all / once / session / project / global`；默认 `all`；controlled component（caller 持 state）
3. **规则列表段**：每行渲染一条 `PermissionRule` —— scope badge / effect badge / toolName / pathGlobs（首 3 个 + "...N more"）/ 命中次数 / 创建时间 / 「撤销」按钮
4. **空态段**：列表为空时显示「暂无规则」（按 scope 过滤后为空显示「当前 scope 下无规则」）

### IPC channel 设计

| 通道 | params | result |
|---|---|---|
| `shanhai.permission.rules.list` | `{ scope?: AllowScope }` | `{ rules: PermissionRule[] }` |
| `shanhai.permission.rules.remove` | `{ id: string }` | `{ removed: true }` |
| `shanhai.permission.rules.add` | `Omit<PermissionRule, 'id' \| 'createdAt' \| 'hitCount'>` | `{ rule: PermissionRule }` |

> **说明**：`add` 通道的存在是为 UI 「手动新建规则」入口预留（SPEC §11.1 描述规则生成主要在审批时隐式完成，但 UI 上仍需支持手动添加；当前卡**不实现 UI 新建入口**，仅后端 IPC 留口给 M5-09 或后续卡）。

`IpcChannel` 与 `IPC_WHITELIST` 同步扩 3 条。`RouterOptions.guard` 可选注入（向后兼容：未注入时返 `E_NOT_READY`）。

### 撤销"立即生效"实现

**关键**：撤销必须**对后续 `Guard.authorize` 调用立即不可命中**。实现路径：

1. renderer 收到用户点「撤销」 → 调 `invoke('shanhai.permission.rules.remove', { id })` → IPC 路由 → `guard.removeRule(id)`（同步内存 Map.delete）→ 返 `{ ok: true, result: { removed: true } }`
2. renderer 收到成功响应 → **立即**从本地 `permissionRules` state 中 filter 掉该 id（不等 IPC 响应才 setState —— 但本卡为简化，先在 invoke `.then` 后再 setState；与 task-panel M5-11 同型）
3. **同时**调用方 store 也会再调一次 `listRules` 拉新数据 → 保证 store 与内存 Map 一致

> **验收口径"撤销后立即生效"** 由单测验证：mock Guard → addRule(id=X) → 调 IPC listRules 看到 X → 调 IPC removeRules(X) → 再调 listRules 不见 X → 直接 mock Guard.authorize 验证 X 不再被命中。

### 组件拆分（cognitive complexity ≤ 10 / 函数）

1. `PermissionRulesPanel` —— 容器；props = `{ rules, scope, totalHitCount, busy, error, onFilterChange, onRemove }`
3. `PermissionRuleScopeFilter` —— 5 档 toggle；controlled；onFilterChange 回调
4. `PermissionRuleRow` —— 单行；含 scope badge / effect badge / toolName / pathGlobs / hitCount / createdAt / 「撤销」按钮
5. `PermissionRulesEmpty` —— 空态文案

每组件 ≤ 80 行；测试覆盖 ≥ 3 用例 / component。

### §0.1 守门

- **App 主线不变**：permissionRules 数据通过 caller 注入；未注入时不渲染
- **scope 过滤在 UI 层做** —— 后端 `Guard.listRules(scope?)` 已支持；UI 端 caller 也可再过滤一遍，避免频繁往返 IPC
- **撤销立即生效** —— 内存 Map.delete 同步生效（§0.1 硬规则 9 + §11.1 验收口径）
- **不实现批量撤销 / 规则冲突检测 / 规则导出** —— M5-09 范围
- **不修改 Guard 实现本身** —— M1-15 已落地，本卡仅消费既有接口

## 影响

### 新增（4 个文件）

| 文件 | 内容 |
|---|---|
| `apps/renderer/src/app/permission-rules.tsx` | PermissionRulesPanel + 子组件 4 个（ScopeFilter / RuleRow / EmptyState）|
| `apps/renderer/src/app/permission-rules.test.tsx` | 单测（Panel 4 + ScopeFilter 3 + RuleRow 3 + EmptyState 1 = 11 用例）|
| `docs/adr/0045-m5-16-permission-rules-ui.md` | 本 ADR |
| `docs/PROGRESS.md §62` | 流水登记 |

### 修改（5 个文件）

| 文件 | 变更 |
|---|---|
| `packages/contracts/src/types/ipc.ts` | `IpcChannel` + `IPC_WHITELIST` 扩 3 条 permission.rules.*；新增 `PermissionRulesListParams / PermissionRuleRemoveParams / PermissionRuleAddParams` 等 envelope |
| `packages/desktop/src/ipc/ipc-router.ts` | `RouterOptions.guard` 可选注入；`handle(channel, ...)` 扩 3 case dispatch；`needPool` 保持不变：permission.rules.* 不需要 pool |
| `packages/desktop/src/main/main.ts` | 把 `runtime.guard` 注入 `IpcRouter` |
| `packages/desktop/src/preload/preload-api.ts` | IPC_WHITELIST 注释扩 3 条（invoke 通用方法自动覆盖）|
| `apps/renderer/src/main.tsx` | `AppProps` 增 4 字段（permissionRules / permissionRulesScope / onFilterPermissionRules / onRemovePermissionRule）+ main.tsx 集成；caller（store）负责 invoke IPC |

### SPEC / PROGRESS

- SPEC §19 `M5-16` `[ ]` → `[x]`
- SPEC §21.5 加 v 变更行
- PROGRESS §62 流水登记
- §20.2 登记 ADR-0045

## 不实施（§0.1 硬规则 9）

- **不实现规则新建 UI 入口** —— IPC add channel 留口给后续；本卡 M5-16 验收口径仅"撤销后立即生效"
- **不实现批量撤销** —— 单条撤销逐条触发
- **不实现规则冲突检测** —— 让 caller 决策
- **不实现规则导出** —— M5-09 范围
- **不修改 `Guard` 实现本身** —— M1-15 已落地，本卡仅消费既有接口
- **不实现 `scope='project'/'global'` 真落盘到 `<workspace>/.shanhai/permissions.json`** —— §0.1 硬规则 9 + §19 验收口径都没要求；落盘留给 M5-09 或后续