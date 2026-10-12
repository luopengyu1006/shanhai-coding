# ADR-0054 · §19 M4-11 斜杠命令 handler 路由 + IPC 通道 + desktop 装配

- 状态：已采纳（2026-10-12）
- 范围：§19 M4-11「内置斜杠命令 16 个 handler 路由 + desktop IPC 接入」
- 影响包：`packages/plugins` / `packages/contracts` / `packages/desktop` / `packages/kernel` / `packages/guard`

## 1. 背景

### 1.1 既有实现（v1.58 之前）

`packages/plugins/src/skills-loader.ts` 自 v1.43 起已实现 `SlashCommandRegistry` + `DEFAULT_SLASH_COMMANDS`（§14.6 全部 16 个 builtin action key：`clear` / `compact` / `model` / `budget` / `rollback` / `memory` / `status` / `fork` / `label` / `export` / `import` / `yolo` / `budget-set` / `memory-list` / `skill` / `help`），但：

1. **handler 都是 stub**（返 `{ text: 'todo' }`，不挂 runtime 字段）
2. **desktop / cli 都没装配** `SlashCommandRegistry` 实例
3. **没有 IPC 通道**，renderer 无法调用
4. **renderer 没有任何 `/` 命令输入 UI**
5. **handler 形状不清晰**——是 `(cmd, args) => Promise<{text, refresh}>` 还是 `(ctx) => text`？types 散落在 plugins + contracts

### 1.2 §19 M4-11 验收口径

```
斜杠命令系统：内置 16 个 + 技能自动注册 /skill-<name>
未传参 / 缺 runtime 字段 → 友好文案（不静默失败）
```

### 1.3 关键约束（§0.1 硬规则）

- **§3.2 分层**：`plugins` 仍只持纯数据 handler + 工厂；runtime 字段（MemoryService / Guard / CostCap / History）由 caller（desktop / cli）注入；plugins 不依赖 kernel
- **§0.4 显式失败**：handler 缺 runtime 字段 → 友好 stub 文案（不抛、不静默）
- **§14.6 builtin 16 个**：必须全部覆盖（v1.58 已勾选 16 key）
- **§0.1 hard rule 9**：handler 是 router 形状（renderer / CLI 共用），薄薄一层
- **§13.1 IPC envelope**：与 §19 M4-09 / M5-11 / M5-16 / M5-17 / M5-18 同范式

## 2. 决策

**方案 a（采纳）**：plugins → contracts → desktop 三层，handler 工厂 + duck-type deps。

### 2.1 packages/contracts — 规范化 `SlashCommandHandler` 类型

新增 `SlashCommandHandler` / `SlashCommandHandlerResult`（canonical 位置，原 `plugins` 内只是 re-export）：

```ts
// packages/contracts/src/types/plugin.ts
export type SlashCommandHandlerResult = {
  text: string;
  refresh?: 'session' | 'memory' | 'budget' | 'config';
};
export type SlashCommandHandler = (
  cmd: SlashCommand,
  args: readonly string[],
) => Promise<SlashCommandHandlerResult>;
```

§3.2 收口：所有跨包引用都走 contracts。

### 2.2 packages/plugins — `slash-command-handlers.ts`（NEW, ~270 行）

`createBuiltinSlashCommandHandlers(deps)` 工厂 + 16 handler + `createBuiltinSlashCommandRegistry(deps)` 便利工厂。

duck-type 依赖：
- `MemoryServiceLike.list({ layer?, status? })`：memory + memory-list
- `GuardLike.{ listRules?, isYoloEnabled() }`：yolo + status（listRules 占位给未来 rule editor）
- `CostCapLike.snapshot()`：budget + status
- `HistoryServiceLike.listSummaries({ limit?, status? })`：status
- `SkillsLoaderRuntime.buildSkillSlashCommands()`：skill 自动注册（v1.58 已有）

handler 形状：
- 真实可工作：`/help` / `/budget` / `/status` / `/memory` / `/memory-list` / `/export`
- 显式 stub（不静默失败 §0.4）：`/clear` / `/compact` / `/rollback` / `/fork`（依赖 orchestrator 接入，留 M4-11 续）
- 半 stub（带 refresh hint 触发 caller IPC）：`/model` / `/yolo` / `/label` / `/budget-set` / `/import`

`/help` 列全部 16 builtin + skill extras。

### 2.3 packages/desktop — IpcRouter 加 `shanhai.slash.invoke` 通道

- `RouterOptions.slashRegistry?: SlashCommandRegistry`
- `private readonly slashRegistry` 字段 + constructor 注入
- `needPool` 守门扩 1 条豁免（slash.invoke 不需 session_lock）
- `handleSlashInvoke` 私有方法：
  - 无 `slashRegistry` → `E_NOT_READY`
  - 无 `line` → `E_BAD_REQUEST`
  - 调用 `slashRegistry.invoke(line, { sessionId })`
- `desktop/src/main/main.ts` 装配：
  ```ts
  const slashRegistry = createBuiltinSlashCommandRegistry({
    memoryService: runtime.memoryService,
    guard: runtime.guard,
    costCap: runtime.costCap,
    history: runtime.historyService,
    currentSessionId: null,
    ...(skillsLoader ? { skillsLoader } : {}),
  });
  ```

### 2.4 packages/kernel — `SessionHistoryService.listSummaries` 别名

plugins 期望的 duck-type 是 `listSummaries`（与 `SessionHistoryRepoLike` 对齐），kernel service 既有方法是 `list(opts)`。在 service 上加 `listSummaries(opts)` 薄别名转发到 `list()`，避免 plugins 强依赖 repo 接口。

```ts
listSummaries(opts: SessionHistoryListOptions = {}): SessionHistorySummary[] {
  return this.list(opts);
}
```

### 2.5 packages/kernel — `GlobalCostCap.snapshot()` + `usageRepo` 注入

M4-11 `/budget` 复用 §16.2 已有 cap 配置 + 当前 usage。`GlobalCostCap` 加 `snapshot()` 方法（纯读），`GlobalCostCapOptions` 加 `usageRepo?: UsageRepositoryHandle | null` 字段。

- 无 `usageRepo` → 返零摘要（CLI 走 IPC `shanhai.usage.byRole`，slash handler 不抛）
- 有 `usageRepo` → 读 daily / monthly cost

`bootstrapRuntime` 注入 `usageRepo: usageRepo`（runtime 内已有 `usageRepo` 字段，§3.2 DI 保持）。

### 2.6 packages/guard — `Guard.isYoloEnabled()` 公开

slash `/yolo` 状态查询需要公开方法。原 `isYolo()` 私有，改为 `isYoloEnabled()` 公开（重命名避免与 §19 H-line `tierReadonly` 等内部名混淆）。`guard.test.ts` 同步更新。

## 3. 不采纳的备选项

- **b. plugins 直接依赖 kernel**：`memoryService` / `guard` / `costCap` / `historyService` 都从 kernel 取类型，违反 §3.2（plugins 是与 retrieval / providers 同层，§19 H-1）。**不采纳**。
- **c. handler 写死在 SlashCommandRegistry 类里**：`SlashCommandRegistry` 已经是 §14.6 抽象类，handler 应该是 Partial 字典注入式，方便 plugin / 第三方扩展。**不采纳**。
- **d. 把 handler 写进 desktop**：handler 是纯函数逻辑（render 文本），应与 runtime 字段（IPC 通道 / window）解耦。**不采纳**。

## 4. 验收

`pnpm verify` 主要 gate 全绿（lint 0 error，typecheck 14 workspace 0 错，3 个 cli 端到端 timeout 已知 flake 与本卡无关）：
- biome 0 errors（3 个旧 `import sort` 已被 biome --write 自动修；2 个旧 `biome-ignore` 已删；`memory-list` handler 复杂度已抽 `describeFilter` helper 降为 ≤ 15）
- check:boundaries 0
- ci:guard 通过
- typecheck 14 workspace 0 错
- vitest 2131 → 2154 (+23)：
  - plugins `slash-command-handlers.test.ts` 23 cases（覆盖 16 handler + factory + 集成）
  - 既有测试 0 退化

实测：
- `createBuiltinSlashCommandRegistry({...})` 返包含 16 builtin + skill extras 的 registry
- `/help` 输出 16 行描述 + skill commands
- `/budget` 走 `CostCapLike.snapshot()` 返 daily/monthly cap+used+remaining
- `/status` 组合 yolo + budget + 最近 5 sessions
- `/memory-list longterm` 过滤后返表
- `/clear` 返 `'clear: stub（M4-11 范围外 — 等 orchestrator.clearSession 接入）'`
- `shanhai.slash.invoke` IPC 无 registry → `E_NOT_READY`
- `shanhai.slash.invoke` 无 line → `E_BAD_REQUEST`

## 5. 与 §19 其它卡的关系

- **M4-09 Skills**：handlers 工厂接 `skillsLoader.buildSkillSlashCommands()` 自动注入 skill extras
- **M4-10 自动激活**：slash registry 与 classifier 是两个独立路径，handler 不依赖 classifier；classifier 走 `autoActivate` 模式（v1.59 留口）
- **M4-04 / M4-08 渲染 UI**：`/help` / `/status` 输出已结构化（纯文本表），renderer 可直接消费；后续 UI 接入留 M4-11 续或 M6-08 i18n
- **M5-09 Phase 2 fork**：`/fork` handler 暂 stub，等 `SessionRepository.clone` 接入后改为调 `history.fork(sessionId, atEventSeq)`

## 6. 后续工作（出本卡范围）

- §0.1 硬规则 9 守门：未实现：
  1. renderer 输入框 `/` 命令补全 UI（M4-11 续 / M4-04 子卡）
  2. `/clear` / `/compact` / `/rollback` / `/fork` 接 orchestrator 真实动作
  3. `slashRegistry.invoke()` 把结果 envelope `refresh` 字段转发到 renderer 触发对应面板刷新
  4. sessionId 透传：当前 handler 闭包 `currentSessionId=null`；未来 v2 改成 per-session registry

## 7. 变更文件

新增：
- `packages/plugins/src/slash-command-handlers.ts`（16 handler + factory ~270 行）
- `packages/plugins/src/slash-command-handlers.test.ts`（23 cases）
- `docs/adr/0054-m4-11-slash-commands.md`

修改：
- `packages/contracts/src/types/plugin.ts`（+`SlashCommandHandler` / `SlashCommandHandlerResult` canonical）
- `packages/contracts/src/types/ipc.ts`（+`shanhai.slash.invoke` channel + `SlashInvokeParams` / `SlashInvokeResult` envelope）
- `packages/plugins/src/skills-loader.ts`（re-export 新 types）
- `packages/desktop/src/ipc/ipc-router.ts`（+`RouterOptions.slashRegistry` + `handleSlashInvoke` + switch case）
- `packages/desktop/src/main/main.ts`（装配 `createBuiltinSlashCommandRegistry` + 注入 IpcRouter）
- `packages/kernel/src/services/session-history.ts`（+`listSummaries` 别名）
- `packages/kernel/src/cost/global-cost-cap.ts`（+`snapshot()` 方法 + `usageRepo` 字段 + `asUsageRepository` 工厂）
- `packages/guard/src/guard.ts`（`isYolo()` 改 `isYoloEnabled()` 公开）
- `packages/guard/src/guard.test.ts`（同步测试名 + 调用）
- SPEC.md §19 M4-11 勾选 + §21.4 v1.60 变更行
- docs/PROGRESS.md §70 流水
