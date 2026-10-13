# ADR-0082 — v1.82 §P1 panel hook 范式 + 从 main.tsx 解耦到 hooks/panels/

## Status

采纳（Accepted） · 2026-10-14 · v1.82 · **§P1 收尾卡正式勾选**

## Context

v1.82 §C+（[ADR-0080](0080-v1-82-c-plus-8-domain-store-and-e2e-pipeline.md)）给 8 个域都建立了 vanilla store + selector，但渲染层（`<App>` 组件）仍依赖 6 个 `build*Props` / `useSessionHistoryPanelProps` 内联辅助函数，把 store 投影到每个 panel 的入参上。

- `buildTaskPanelProps(props: AppProps)`：从 props 直接挑字段
- `buildPermissionRulesPanelProps(props: AppProps)`：同上
- `buildTracePanelProps(props: AppProps)`：同上
- `buildSkillsCatalogPanelProps(props: AppProps)`：同上
- `buildMcpSettingsPanelProps(props: AppProps)`：同上
- `useSessionHistoryPanelProps(props: AppProps)`：已经在 §C+.5 走 store 投影，但内联在 main.tsx

**问题**：
1. 5 个 `build*` helper 都是纯 props 投影函数；8 个 store 已经在 5 个域维护数据，但 UI 还在"绕过 store、靠 caller 注入 props"的退化路径
2. `useSessionHistoryPanelProps` 已经在 `selectHistory(ctx ?? props, state)` 上做 store 投影，证明范式可行；5 个 build* 应该升级
3. 6 个 helper 全部挤在 `apps/renderer/src/main.tsx`（900+ 行）；`<App>` 组件的 JSX 与 hook 范式逻辑混在一起，违反 SRP

**前置动议**（本卡之前已识别）：
- 沿用 `useSessionHistoryPanelProps` 的范式：context nullable + store handle nullable + `useSyncExternalStore` + `selectXxx(ctx ?? props, state)`
- `useXxx()` 这种 `requireAppContext` 的 hook **不能**直接用——会破坏 `main.test.tsx` 29 个 `<App {...props}/>` 直渲染用例（它们没挂 AppProvider）
- store=null 时退化到 props-only 投影（与重构前 `build*Props` 等价），保证向后兼容

## 决策（采纳）

**两阶段**：

### 阶段 1（§P1）—— 升级 5 个 build* 为 use* hook

5 个 `build*Props` 全部升级为 `use*Props` hook，按 `useSessionHistoryPanelProps` 范式实现：

| panel hook | store handle | selector | 投影字段 |
|---|---|---|---|
| `useTaskPanelProps` | `useTaskStoreHandle` | `selectTasks` | tasks / selectedTaskId / history / wizardVisible / busy / error |
| `usePermissionRulesPanelProps` | `usePermissionStoreHandle` | `selectPermissions` | rules / scope / busy / error |
| `useTracePanelProps` | `useTraceStoreHandle` | `selectTrace` | runId / spans / detail / selectedSpanId / busy / error |
| `useSkillsCatalogPanelProps` | `useSkillsStoreHandle` | `selectSkills` | catalog / originFilter / counts / busy / error |
| `useMcpSettingsPanelProps` | `useMcpStoreHandle` | `selectMcp` | servers / showAdd / expandedServerId / toolsByServer / busy / addBusy / error / addError / tools*ByServer / tools*ErrorByServer |

actions 全部仍走 AppProps（caller 注入；store 不持有 action 回调，避免双向耦合）。

### 阶段 2（本卡）—— 从 main.tsx 抽到 hooks/panels/

6 个 panel hook 全部从 main.tsx 抽到 `apps/renderer/src/hooks/panels/`，每个 hook 一个文件，命名与 `hooks/useTasks.ts` 同型（useXxx 形式、export function + 顶部文件头注释）：

- `panels/use-task-panel-props.ts`
- `panels/use-permission-rules-panel-props.ts`
- `panels/use-trace-panel-props.ts`
- `panels/use-skills-catalog-panel-props.ts`
- `panels/use-mcp-settings-panel-props.ts`
- `panels/use-session-history-panel-props.ts`

main.tsx 只剩 `<App>` JSX + 6 个 hook 的一行 import；NOOP 常量下沉到各 hook 文件内。

## panel hook 范式（template）

```ts
export function useXxxPanelProps(props: AppProps) {
  // §0.1 hard rule 9：nullable context + nullable store
  //   - 跟 hooks/useXxx.ts 不同，**不** requireAppContext —— main.test.tsx 29 个
  //     <App {...props}/> 直渲染用例未挂 AppProvider，store=null 时退化到 props-only 投影。
  const ctx = useAppContext();
  const store = useXxxStoreHandle();
  const state = useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );
  const { data, busy, error, actions } = selectXxx(ctx ?? props, state);
  return { ...panel-specific shape, with actions from `actions` + NOOP fallback };
}
```

**关键不变式**：
- store null → `state === null` → `selectXxx(props, null)` 走 props fallback（已对齐 §C+ 所有 selector）
- context null → `ctx ?? props` 兜底（与 useSessionHistoryPanelProps 等价）
- panel 的 `visible` 仍由 AppProps action 存在与否推导（向后兼容未挂 store 的 caller）

## 文件变更清单

- 新增 `apps/renderer/src/hooks/panels/` 目录
- 新增 6 个 panel hook 文件（每文件 30~80 行）
- 新增 6 个 panel hook 单测（每文件 3~5 用例，验证 nullable context/store/投影）
- 修改 `apps/renderer/src/main.tsx`：删除 6 个内联 helper + 5 个 `build*Props` 调用点改 `use*Props` + 改为从 `hooks/panels/` 导入
- 修改 `apps/renderer/src/hooks/index.ts`：re-export 6 个 panel hook
- 修改 `apps/renderer/src/hooks/selectors.ts`：5 个 selector 内部补 `??` 默认值（之前字段是 `merged.x`，store=null 时为 `undefined`，现在统一 `merged.x ?? default`）
- 修改 `apps/renderer/src/hooks/selectors.test.ts`：4 个 selector 默认值断言更新
- 新增本 ADR-0082

## 验证

```
$ pnpm verify
biome ci .           # 0 errors
check:boundaries     # passed
ci:guard             # passed
typecheck            # 14 of 14 packages Done
test                 # 181 test files / 2645+ passed / 20 skipped / 2 todo
```

## 相关

- 上游：[ADR-0080](0080-v1-82-c-plus-8-domain-store-and-e2e-pipeline.md)（§C+ 8 域 store 范式）
- 上游：[ADR-0045](0045-m5-16-permission-rules-ui.md) / [0046](0046-m5-09-session-history-management.md) / [0051](0051-m5-17-trace-browser.md) / [0052](0052-m4-09-skills-loader-runtime.md) / [0062](0062-v1-69-m4-04-management-ui.md) / [0043](0043-m5-11-task-panel-ui.md)（每个 panel 业务功能 ADR）
- 后续：阶段 C（f）—— 把 main.test.tsx 29 个 `<App {...props}/>` 用例按域拆到 panel hook 单测，直接覆盖 store dispatch 路径
- 后续：阶段 D（g）—— 抽 e2e fixture 到 `apps/renderer/src/test-utils/electron-harness.ts`，给 panel 单测复用
