# ADR-0056 · §19 M3-01 Channel 状态查询（embedding / vector / semantic 实际启用 + 降级原因）

- 状态：已采纳（2026-10-12）
- 范围：§19 M3-01 验收「加载失败时功能可用且 UI 提示」中"UI 提示"侧；本卡只把"运行时 channel 实际状态"暴露到 renderer 状态栏，**不**重构 vector backend 装配（属 P1-B 范围）。
- 影响包：`packages/contracts` / `packages/kernel` / `packages/desktop` / `apps/renderer`

## 1. 背景

### 1.1 既有实现（v1.61 之前）

- `EmbeddingBackend` / `VectorBackend` / `SemanticSearchService` 已在 `RuntimeHandle` 暴露，但**没有 channel 实际启用状态字段**。
- `selectVectorBackend`（`packages/retrieval/src/vector/backend-selector.ts:36`）已经能产生 `SelectedBackend.actualKind / degraded / reason` 三件套，但 `bootstrapRuntime` 路径没接入——vector backend 直接 `new CosineFallbackBackend(...)`，没走 `selectVectorBackend`。
- renderer `apps/renderer/src/main.tsx` 没有 channel 状态条组件；用户看不到 "embedding 已 fallback / vector 是 cosine-js" 这类降级提示。
- §19 M3-01 验收口径"加载失败时功能可用且 UI 提示"——v1 的"功能可用"靠 cosine-js fallback 已就位（§18.3 降级原则），但"UI 提示"完全缺失。

### 1.2 §19 M3-01 验收口径

```
M3-01 sqlite-vec 加载 + 降级路径（纯 JS 余弦）· storage · M0-10 · 加载失败时功能可用且 UI 提示
```

### 1.3 关键约束（§0.1 硬规则）

- **§3.2 分层**：kernel 不依赖 `@shanhai/plugins` / `@shanhai/desktop`；本卡只新增 contracts 类型 + kernel 装配 + desktop IPC 路由 + renderer 组件。
- **§0.4 显式失败**：channel 状态必须如实反映（degraded=true 时显式标注，不静默）。
- **§0.1 hard rule 5 严格类型**：`ChannelStatus` 类型在 `@shanhai/contracts` 单一权威定义，kernel/desktop/renderer 三处共享。
- **§0.1 hard rule 9 不超出本卡**：只做 channel 状态查询 + UI 展示；**不**重构 vector backend 装配（selectVectorBackend 接入留 P1-B）。
- **§0.1 hard rule 10 实证**：bootstrap 路径加 channelStatus 字段；fail 时抛 ConfigInvalidError 走原路径（已有）。

## 2. 决策

**方案 a（采纳）**：kernel 端构造 channelStatus（基于 opts/embeddingSpec 反推）→ desktop IPC 路由暴露 `shanhai.capabilities.status` 通道 → renderer `<ChannelStatusBar>` 组件展示 3 个 pill（embedding / vector / semantic）。

### 2.1 `packages/contracts/src/types/ipc.ts`（MODIFIED）

新增 canonical 类型（与 §5.6 / §18.3 契约对齐）：

```ts
export interface ChannelStatus {
  embeddingKind: 'mock' | 'local-onnx' | 'api';
  vectorKind: 'sqlite-vec' | 'cosine-js';
  semanticEnabled: boolean;
  degraded: boolean;
  reason: string | null;
}
export interface CapabilitiesStatusParams { sessionId?: SessionId | null; }
export interface CapabilitiesStatusResult {
  status: ChannelStatus;
  asOfIsoTimestamp: IsoTimestamp;
}
```

`IpcChannel` 加 `'shanhai.capabilities.status'`，`IPC_WHITELIST` 同步。

### 2.2 `packages/kernel/src/runtime/bootstrap-runtime.ts`（MODIFIED）

- `RuntimeHandle.channelStatus: ChannelStatus` 新增字段。
- `buildSearchChannels` 返回值扩 `channelStatus`（基于 opts.embeddingSpec / opts.forceMockEmbedding 反推 wantedEmbeddingKind；vectorKind v1 恒为 cosine-js；semanticEnabled v1 恒为 true）。
- `degraded` 推导：embedding fallback 隐式到 mock → true，reason 透传 buildOnnxWithAutoDownload 的警告文本。

### 2.3 `packages/desktop/src/ipc/ipc-router.ts`（MODIFIED）

- `needPool` 豁免列表加 `'shanhai.capabilities.status'`（直接读 runtime.channelStatus，不需 pool）。
- `case 'shanhai.capabilities.status': return this.handleCapabilitiesStatus();`
- 新增 `private handleCapabilitiesStatus()` 方法：直接读 `runtime.channelStatus` + ISO timestamp（无需 RouterOptions 注入）。

### 2.4 `apps/renderer/src/app/channel-status.tsx`（NEW）

- `ChannelStatusPill` + `ChannelStatusBar` 纯函数式组件，零副作用。
- 状态从 props 注入（caller = preload bridge invoke IPC）。
- 暴露 `data-channel` / `data-healthy` / `data-label` / `data-hint` / `data-testid` 五种 data-* 属性（jsdom 测试断言用）。
- `reason > 32 字符截断 + …`；`degradedHint=null` 时不渲染 hint span。

### 2.5 `apps/renderer/src/main.tsx`（MODIFIED）

- `AppProps.channelStatus?: ChannelStatus | null` 字段（向后兼容）。
- `<div className="shanhai-app">` 顶上加 `<ChannelStatusBar status={props.channelStatus ?? null} />`（status 缺省时不渲染）。
- 没接 IPC 的旧 caller 仍正常渲染主窗口（向后兼容）。

## 3. 不采纳的备选项

- **b. 把 channelStatus 改成 EventEmitter / observable 流**：与 §0.1 hard rule 9「最小面」冲突——v1 一次性查询够用，runtime 重启后才需要重新查询。**不采纳**。
- **c. kernel 端直接把 selectVectorBackend 接入**：本卡跨度过大，且涉及 §11.5 端口契约稳定。属 P1-B / M3-01 装配卡范围。**不采纳合并**。
- **d. renderer 端直接把 channelStatus 用 WebSocket / IPC event 推送**：renderer 启动期只查一次够用；运行时变化（runtime 重启）由 caller 触发重新查询即可。**不采纳**。
- **e. 拆 P1-A「API embedding 隐私确认弹窗」一起做**：scope 蔓延；P1-A 依赖 API embedding 真装配路径，目前 desktop / cli 未传 embeddingBackendKind='api'。**不采纳合并**。

## 4. 验收

`pnpm verify` 全绿（v1.62 闸门）：
- biome 0 errors / 39 warnings（既有，与本卡无关）
- check:boundaries 0
- ci:guard 通过
- typecheck 14 workspace 0 错
- vitest **149 files / 2162 passed** / 20 skipped / 2 todo / 0 failed（净 +11 cases 相对 v1.61 2151：renderer channel-status.test.tsx +11）

实测：
- `RuntimeHandle.channelStatus.embeddingKind` 在 `forceMockEmbedding=true` 时为 `'mock'`；否则按 `embeddingSpec.runtime` 选 `'api'` / `'local-onnx'`
- `IPC shanhai.capabilities.status` → `{ ok: true, result: { status, asOfIsoTimestamp } }`
- renderer `<ChannelStatusBar>`：degraded=true 时 pill 黄色高亮 + hint 文字

## 5. 与 §19 其它卡的关系

- **M3-01 装配卡（P1-B 后续）**：把 `selectVectorBackend` 接入 bootstrapRuntime，vectorKind 由 'cosine-js' 升级为动态 selectedBackend.actualKind；degraded 真正反映 sqlite-vec 加载失败。
- **M5-22 性能轮**：semantic indexer 装配（M5-22）时直接写入 channelStatus。
- **M6-08 i18n**：当前 v1 中文硬编码（'embedding' / 'ONNX' / 'cosine-js' / 'sqlite-vec'）；i18n 卡时通过 data-label 切语言。
- **P1-A API consent**：本卡铺好 channelStatus 机制后，api embedding 装配卡只需 opts.embeddingBackendKind='api' + embeddingBackend 来源替换 → channelStatus 自动反映。

## 6. 后续工作（出本卡范围）

- P1-B：把 `selectVectorBackend.actualKind / degraded / reason` 透传到 channelStatus.vectorKind
- P1-A：API embedding 隐私确认弹窗（renderer dialog + IPC + bootstrapRuntime consentChecker 钩子）
- desktop main.ts 装配 caller：在 IPC router 上把 `shanhai.capabilities.status` 接到 renderer preload bridge（缺省行为已正确，不显式装配亦可工作）

## 7. 变更文件

新增：
- `apps/renderer/src/app/channel-status.tsx`（~100 行）
- `apps/renderer/src/app/channel-status.test.tsx`（11 cases）
- `docs/adr/0056-m3-01-channel-status.md`

修改：
- `packages/contracts/src/types/ipc.ts`（+`ChannelStatus` / `CapabilitiesStatus*` + `IpcChannel` + `IPC_WHITELIST`）
- `packages/kernel/src/runtime/bootstrap-runtime.ts`（+`channelStatus` 字段 + buildSearchChannels 返回）
- `packages/desktop/src/ipc/ipc-router.ts`（+豁免 + case + handler）
- `apps/renderer/src/main.tsx`（+`AppProps.channelStatus` + `<ChannelStatusBar>` 集成）
- SPEC.md §19 M3-01 验收勾选 + §21.4 v1.62 变更行
- docs/PROGRESS.md §72 流水
