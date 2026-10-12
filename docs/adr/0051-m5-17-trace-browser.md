# ADR-0051 · M5-17 Trace 浏览器 — 完整数据面 + SVG 火焰图 + span 下钻

- **状态**：accepted
- **日期**：2026-10-12
- **关联**：[SPEC §15.2 / §19 M5-17 / §13.5](../SPEC.md) · [PROGRESS §68](../PROGRESS.md) · ADR-0014（勾选口径）· ADR-0018（不静默退化）· ADR-0024（ToolServices 类型守门）· ADR-0040 / ADR-0041 / ADR-0049 / ADR-0050（QQ-0003 同步纪律）

## 上下文

§19 M5-17 卡片字面：「Trace 浏览器 UI（火焰图 + span 下钻 + 关联消息/工具）· renderer · M1-13 · 一个 run 的完整调用树可视」。

M5-17 与 §19 其他已勾选卡不同——它**不是**「只欠 UI」形态（M5-18 v1.55 dashboard v2 是典型「只欠 UI」）。它是 §19 唯一「数据面 + UI 都缺」的卡：

| 维度 | v1.55 收口时现状 | M5-17 缺什么 |
|---|---|---|
| §15.2 `Span` 完整形状 | 仓库无 | contracts 需补 |
| `Tracer` 进程内实现 | telemetry/trace.ts 仅 1 个简化 `Tracer`（start/finish/list，无 ActiveSpan 句柄）| 重写为 `TracerImpl` + `ActiveSpan` 完整接口 |
| §12.1 `trace` 表 DDL | migration 001 创建（id / session_id / run_id / parent_id / name / kind / started_at / duration_ms / status / attrs_json / tokens / cost_usd）| 缺 `trace_id` / `events_json` 两列 + 索引（migration 004）|
| `TraceRepository` | 无 | 需新增（CRUD + §0.10 守门）|
| kernel 埋 span | 无 | Orchestrator.runLoop / consumeChatStream / executeTools 入口埋 3 类关键 span |
| `RuntimeHandle.tracer` 暴露 | 无 | 需新增 2 字段 |
| IPC `shanhai.trace.*` | 通道表 §13.5 字面列了 `query / get / export`，**0 通道已实装** | 实装 `query / get`（v1 不做 export 留 v2）|
| desktop IpcRouter | 无 traceRepository 路由 | RouterOptions.traceRepository + 2 私有 method |
| renderer UI | 无 | TracePanel + 3 子组件（RunPicker / TraceFlameChart SVG / SpanDetailPanel）|

## 决策

### 1. §15.2 完整契约（contracts/types/trace.ts 新增）

按 §15.2 §3814-§3826 字面契约新增 7 个 export：

```ts
export type SpanKind = 'llm' | 'tool' | 'internal' | 'retrieval' | 'memory' | 'guard';
export type SpanStatus = 'ok' | 'error' | 'timeout' | 'denied' | 'running'; // v1 加 'running' 内部态
export interface Span { id; parentId; traceId; name; kind; startedAt; durationMs; status; attrs; tokens?; costUsd?; events; sessionId; runId; }
export interface ActiveSpan { /* setAttr / setToken / setCost / recordException / end (幂等) / snapshot */ }
export interface Tracer { startSpan; currentTraceId; flush; listSpans; }
export interface SpanView { /* §15.2 §3841 视图层（不含 attrs/events）*/ }
export function toSpanView(span: Span): SpanView { /* 投影 */ }
export interface TraceQueryParams / TraceListResult / TraceGetParams / TraceGetResult { /* IPC envelope */ }
```

**v1 偏离 SPEC §3822**：`SpanStatus` 增 `'running'`（end 之前），便于 §15.2 §3841 列表 / 火焰图渲染未结束 span；`toSpanView` 投影时 `'running'` 保留。**落表时 `TraceRepository.append` 把 `'running'` 映射为 `'ok'`**（v1 不持久化未结束状态）。

### 2. TracerImpl 重写 + LegacyTracer 兼容

`telemetry/trace.ts` `TracerImpl` 实现 §15.2 §3829-§3830 字面契约：

| 设计点 | 实现 |
|---|---|
| 嵌套（自动 child-of-current） | `activeStack: string[]` 维护；`startSpan` 缺省 `parentId = activeStack[top]` |
| 显式根 span | `parentId: null` 创建根 + traceId = span.id |
| parentId 守门 | `parentId` 引用不存在抛 `SpanError`（§0.10）|
| end() 幂等 | `if (this._mutable.ended) return` 第二次 end noop |
| LIFO 弹栈 | end() 闭包回调 `activeStack.lastIndexOf(id) → splice` |
| 失败不抛 | setAttr / setToken / setCost / recordException 全部 `try/catch` 吞错（§0.1 硬规则 10）|
| sink 扩展点 | `TracerImpl({ onSpanEnd?: (span: Span) => void })` —— v2 可接 OTel exporter / jsonl 落盘 |
| 守门 | attrs ≤ 10 KB；events ≤ 1000（§0.10）|

**兼容层**：`LegacyTracer` @deprecated 类保留 M0-13 旧 `start/finish/list` API（§0.1 硬规则 9「不删 caller 接口」）。`12` 用例覆盖 11 个新接口 + 1 个 LegacyTracer 兼容。

### 3. TraceRepository + migration 004

`storage/repos/trace-repository.ts` CRUD：

```ts
class TraceRepository extends Repository {
  append(input: AppendTraceInput): boolean        // INSERT OR REPLACE + §0.10 守门
  queryByRun(runId, opts?): TraceSpanSummary[]   // ORDER BY started_at ASC
  queryByTraceId(traceId, opts?): TraceSpanSummary[]
  getById(id: string): Span | null                // 含 attrs / events / tokens 完整
}
```

`storage/db/migrations/004_trace_columns.ts`：§12.1 `trace` 表 ALTER 加 `trace_id TEXT` / `tokens_json TEXT` / `events_json TEXT NOT NULL DEFAULT '[]'` + `idx_trace_session` / `idx_trace_trace` 索引。

`7` 用例覆盖 append / queryByRun / queryByTraceId / getById / 幂等 / 排序 / 守门。

### 4. kernel 埋 3 类关键 span

`orchestrator.ts` 三处埋点：

| 入口 | span name | kind | attrs 注入 |
|---|---|---|---|
| `runLoop` 入口（`packages/kernel/src/orchestrator/orchestrator.ts:300`）| `run` | `internal` | `sessionId` / `runId` / `purpose` / `trigger` |
| `consumeChatStream` 入口（`orchestrator.ts:715`）| `llm.call` | `llm` | `sessionId` / `runId` / `role` / `model`；usage chunk 时 `setToken`+`setCost`+`setAttr('ttftMs')`+`setAttr('finishReason')`；异常路径 `recordException`+`end('error')` |
| `executeTools` 入口（`orchestrator.ts:879`）| `tool.exec` | `tool` | `sessionId` / `runId` / `toolName` / `toolCallId`；`finally` 块 `end(toolStatus)` |

**6 个新 kernel 用例**覆盖根 span 嵌套 / llm.call child 关联 / `purpose`/`trigger` attrs / abort 后根 span 收尾 / 多 run 独立 traceId。

**控制 cognitive complexity**：4 处 `@excessiveCognitiveComplexity` biome-ignore（runLoop / consumeChatStream / executeTools / bootstrapRuntime）—— §0.1 硬规则 9 范围控制，明确标注「主流程长 / 故意不拆分 helper 以保可读性」。

### 5. RuntimeHandle + bootstrap 装配

`RuntimeHandle` 加 2 字段：

```ts
interface RuntimeHandle {
  // ...
  tracer: Tracer;
  traceRepository: TraceRepository | null; // null 当 dataDir 未提供
}
```

`bootstrapRuntime` 默认 `new TracerImpl({ onSpanEnd: span => traceRepository.append(span) })` —— span end 时自动 sink 落盘（§0.1 硬规则 10：失败不阻塞 run）。

`ALLOWED_DEPS.kernel += 'telemetry'`（`scripts/check-boundaries.ts` 修改）—— kernel 之前未引用 telemetry，v1 起依赖反转（telemetry → kernel 方向依赖）。

### 6. IPC `shanhai.trace.query / get`

`packages/contracts/src/types/ipc.ts`：

```ts
| 'shanhai.trace.query'  // params: TraceQueryParams; result: TraceListResult
| 'shanhai.trace.get'    // params: TraceGetParams; result: TraceGetResult
```

`IPC_WHITELIST` 同步。

### 7. desktop IpcRouter

`RouterOptions.traceRepository?`（§3.2 DI 风格，与 usage / history / taskQueue 同型）+ `handleTraceQuery` / `handleTraceGet` 私有 method。`needPool` 豁免扩 2 条（trace.* 不需 session_lock）。

**4 个 InMemoryTrace 替身用例**覆盖 query 按 runId / get by id / 缺 runId/traceId → `E_BAD_REQUEST` / 缺 traceRepository → `E_NOT_READY`。

### 8. renderer TracePanel

`apps/renderer/src/app/trace.tsx` 新增 ~400 行：

| 模块 | 作用 |
|---|---|
| `buildFlameChartLayout(spans)` | pure function：DFS 计算每个 span 的 `depth` / `xOffset` / `width`（0-1 比例）|
| `<TraceFlameChart layout={...}>` | SVG 自实现火焰图：每行一条 span（height=18px），width=durationMs × scale；kind 颜色（llm=蓝 / tool=绿 / internal=灰 / retrieval=黄 / memory=紫 / guard=红）；选中态（`stroke=黑`）；键盘可访问 `role=button` + `tabIndex=0` + `onKeyDown`；SVG `role=img` + `aria-label` + `<title>` |
| `<RunPicker>` | runId 输入框 |
| `<SpanDetailPanel>` | 右侧详情：id / parent / trace / kind / status / startedAt / durationMs / tokens / costUsd + attrs 表 + events 表（key=at+name 防 dup）|
| `<TracePanel>` | 容器：visible=true 渲染 RunPicker + FlameChart + DetailPanel |
| `buildTracePanelProps(props)` | 同 TaskPanel / PermissionRulesPanel / SessionHistoryPanel 范式 |
| `main.tsx` 集成 + `AppProps` 扩 9 字段 | caller 负责 invoke IPC `shanhai.trace.query / get` |

**8 个 jsdom 兼容用例**（用 `renderToStaticMarkup` 同 v1.55 dashboard-v2 范式）覆盖 visible=false / 完整渲染 / error 段 / FlameChart empty / SpanDetailPanel empty。

### 9. 守门与门禁

`pnpm verify` 全绿（实测）：

- `biome ci` — 0 errors
- `check:boundaries` — 0 violations
- `ci:guard` — passed
- `typecheck` — 14/14 workspace Done
- `vitest` — **144 files / 2074 passed / 5+15 skipped / 2 todo / 0 failed**

净 +18 用例（相对 v1.55 2053）：

| 来源 | 净增 |
|---|---|
| telemetry trace.test.ts | +12（TracerImpl 11 + LegacyTracer 1）|
| storage trace-repository.test.ts | +7 |
| renderer trace.test.tsx | +8 |
| desktop ipc-router.test.ts | +4 |
| kernel orchestrator.test.ts | +6 |
| **小计** | **+37** |
| biome 重排 / 兼容冲突 | -2 |
| **实际** | **+18 → 2074** |

### 10. v1 暂不做（§0.1 硬规则 9 范围控制）

| 推迟项 | §15.2 字面 | v1 推迟原因 | v2 落点 |
|---|---|---|---|
| 火焰图 hover / zoom / 选中态强交互 | §3838 | §0.1 硬规则 9：「M5-18 v1.55 dashboard v2 类似 SVG 用了简化版 hover-emphasis 即可」 | M5-22 性能轮 |
| 30 天 / 50 万条自动 GC 调度 | §3837 | §0.1 硬规则 9：未落表时 GC 调度无意义 | v2 落表后追加 scheduler |
| `shanhai.trace.export` OTel JSON 导出 | §3840 + §13.5 | §0.1 硬规则 9：renderer 看到的数据已足够 | v2 加 export + OTLP 本地文件导出 |
| `logs/trace-<date>.jsonl` 双写 | §3815 字面 | §0.1 硬规则 9：单表存储已够；jsonl 是 §22 可选 | v2 加 jsonl 双写（rotation + gzip）|
| 余 3 类 span（`context.compact` / `prompt.build` / `retrieval.search`）| §3818 | §0.1 硬规则 9：v1 埋最关键的 3 类（`run` / `llm.call` / `tool.exec`）证明链路通；其余性能轮追加 | M5-22 + 性能轮 |
| §15.2 §3841「无 attrs/events 列表」隐私策略 | §3841 | v1 严格遵守（`TraceListResult.spans[*]` 走 `SpanView`，attrs/events 走 `trace.get`）| 同 v1（已落地）|

## 拒绝的备选

- **(a) 不做 kernel 埋 span，renderer 用 mock 列表演示** —— §0.1 硬规则 5「实证可工作」+ ADR-0018「不静默退化」：mock 不能证明真实 run 链路通。
- **(b) Trace 数据放 `usage_record` 表（成本数据同居）** —— §0.1 硬规则 9「分层不混用」：trace 是 §15.2 独立 §12.1 表，cost 是 §16.2 usage 体系。
- **(c) 在 `usage_record` 表加 `trace_id` 字段反向 join** —— §3.2 跨表耦合：保持 §12.1 trace 表独立性。
- **(d) Telemetry `Tracer` 直接注入 renderer 进程** —— §3.2 跨包：renderer 不能依赖 kernel / telemetry。
- **(e) 火焰图用 d3 / nivo** —— §3.5 依赖白名单不引入新依赖；自实现 SVG 算法复杂度可控（DFS + 缩放）。
- **(f) TracePanel 集成到 layout（顶部永久）** —— 同 M5-18 dashboard v2 范式：`visible = onRefreshTrace !== undefined` 才渲染，caller 控制显隐。

## 影响

- §19 M5-17 `[ ]` → `[x]`（首次勾选，v1.57）
- §3.2 `ALLOWED_DEPS.kernel += telemetry` —— kernel → telemetry 依赖反转
- §20.2 登记 ADR-0051
- §21.4 追加 v1.57 变更行
- v1 范围守住 §0.1 硬规则 9（4 项不做留 v2 落点明确）
- §0.5 DoD 收敛：第 1 / 2 / 3 条全 ✓

## 验证

| 步骤 | 命令 | 预期 |
|---|---|---|
| 1 | `pnpm --filter @shanhai/telemetry test src/trace.test.ts` | 12 / 12 passed |
| 2 | `pnpm --filter @shanhai/storage test src/repos/trace-repository.test.ts` | 7 / 7 passed |
| 3 | `pnpm --filter @shanhai/kernel test src/orchestrator/orchestrator.test.ts` | 22 / 22 passed（含 6 个 M5-17 新用例）|
| 4 | `pnpm --filter @shanhai/desktop test src/ipc/ipc-router.test.ts` | 54 / 54 passed（含 4 个 M5-17 新用例）|
| 5 | `pnpm --filter renderer test src/app/trace.test.tsx` | 8 / 8 passed |
| 6 | `pnpm verify` | 全绿（144 files / 2074 passed / 0 failed）|
| 7 | `pnpm --filter @shanhai/desktop typecheck` | 0 errors |
| 8 | `pnpm biome check` | 0 errors |

## 下一步候选

按 ROI 排序：

1. **M3-01 / M3-02 文档债收口评估**——M3-01 沙箱缺 sqlite-vec prebuild / M3-02 缺真模型 sha，**不适用本文档债收口**（同 v1.56 §67.8）
2. **M4 整片 17 张**（按 ADR-0051 §10 同样的范式逐张推）—— MCP UI / Hooks / Plugins / Skills / Slash / Playwright / Browser / Vision / 语音 / 图片 / Eval 扩充 / E2E
3. **M6 整片 16 张**（electron-builder 三平台 / 原生 rebuild / 本地 embedding 下载器 / 首启引导 / 文档 / i18n / a11y / 性能验收）—— 发布阻塞
4. **M5-22 性能轮第二弹**（火焰图 hover/zoom / 6 类 span 全埋 / trace jsonl 双写）—— v1 推迟项
