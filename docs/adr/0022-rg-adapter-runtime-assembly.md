# ADR-0022 · RG_ADAPTER_FACTORY 接入 runtime bootstrap + grep 工具装配（A-1）

- 状态：已采纳
- 日期：2026-09-29
- 关联：`SPEC.md` §19（`M0-14` / `M1-21`）、`docs/QUESTIONS.md` 装配缺口 1、`docs/PROGRESS.md` 当前状态快照 §3、`packages/contracts/src/types/tool.ts`、`packages/tools-builtin/src/services/ripgrep-search.ts`、`packages/tools-builtin/src/fs-tools.ts`、`packages/kernel/src/orchestrator/orchestrator.ts`、`packages/desktop/src/runtime/runtime-bootstrap.ts`

## 背景

B-01（ADR-0018）已经把 ripgrep 适配器从「空 generator 占位」接真——`RG_ADAPTER_FACTORY` 真实 spawn、NDJSON 解析、PATH 三层定位、版本探测与下限限校验。本机 rg 15.0.0 端到端 26 集成用例全绿。

但代码 vs §19 勾选的真实差距是**装配链路**：

1. `packages/contracts/src/types/tool.ts` 的 `ToolServices.retrieval: unknown` —— grepTool 在 fs-tools.ts 内用鸭子类型硬转，类型信息丢失。
2. `packages/kernel/src/orchestrator/orchestrator.ts:484` 硬编码 `services: {} as never` —— Orchestrator 跑出来的 ctx.services 永远是空对象，工具**根本拿不到**任何 service。
3. `packages/desktop/src/runtime/runtime-bootstrap.ts` 没构造 `RipgrepAdapter`，没注入 `services.retrieval` —— 即使 orchestrator 服务装上了也没人给它赋值。
4. 后果：grepTool 始终走到 `if (!rg) return err(new ToolNotFoundError(...))` 分支；§19 M1-21「grepTool 真实可用」验收形同虚设。

`M0-14` 与 `M1-21` 卡面在 §19 仍标 `[x]` 但带「（部分）」脚注，正是为此。

## 备选项

| 方案 | 评估 |
|---|---|
| **(a) 类型化 + OrchestratorDeps.services + 装配层注入（本卡采）** | contracts 暴露 `RipgrepSearchService`（最小面）；OrchestratorDeps 增加可选 `services?: ToolServices`；Orchestrator.runLoop 把 deps.services 透传到 ctx.services（缺省退化为「全部 undefined」的 EMPTY_SERVICES 兜底，工具按 §0.4 显式抛错）；runtime bootstrap 调用 `createRipgrepSearchService({ defaultCwd: workspaceRoot })` 把 `RipgrepSearchAdapter` 挂上 `ctx.services.retrieval`。语义清晰、可复用、零循环。 |
| (b) 仅在 runtime bootstrap 里 `as any` 注入 | 跳过类型化，省一层接口；与 B-02 WorkingMemoryServiceHandle 同型策略不一致；将来 A-2/A-3 接入 semantic / memory / guard 还得重新搭一遍 |
| (c) 把 RipgrepAdapter 直接放入 OrchestratorDeps | kernel 不应依赖 @shanhai/retrieval 的具体实现（防 §3.2 循环），违反 ADR-0009 同层依赖图；接口契约丢失可测性 |

## 决策

采 **(a)**。设计要点：

### 1. 类型化（contracts 最小面接口）

`packages/contracts/src/types/tool.ts` 新增三个类型：

- `RipgrepSearchHit`：与 RgHit 同形（file / line / column / text），无 channelScores 等融合层概念（刻意区分 §8.3 的 `RetrievalSearchOptions` 三通道融合顶层，本接口只暴露 lexical 通道的 ripgrep 子集）
- `RipgrepSearchOptions`：pattern / paths / glob / caseInsensitive / maxResults / cwd / fixedStrings
- `RipgrepSearchService`：`search(opts) → Promise<RipgrepSearchHit[]>`

`ToolServices.retrieval?: RipgrepSearchService` 设为**可选**（与 B-02 working 一致）—— 未注入时工具按 §0.4 显式抛错（`grepTool` 已 `if (!rg) return err(new ToolNotFoundError(...))`）。

### 2. OrchestratorDeps.services 与 runLoop 透传

```ts
const EMPTY_SERVICES: ToolServices = {
  guard: undefined, artifacts: undefined, events: undefined,
  indexer: undefined, memory: undefined, working: undefined,
  shadowGit: undefined, snapshot: undefined, shell: undefined,
  browser: undefined, config: undefined, metrics: undefined,
};

export interface OrchestratorDeps {
  // ... 现有字段 ...
  services?: ToolServices;  // ← 新增
}

// runLoop:
ctx: {
  // ...
  services: this.deps.services ?? EMPTY_SERVICES,
}
```

工具按 §0.4 显式抛错；类型守门在 contracts，未装配 runtime 不绕过。

### 3. grepTool 用具名接口

`packages/tools-builtin/src/fs-tools.ts` 的 `grepTool.execute` 把鸭子类型替换为：

```ts
const rg: RipgrepSearchService | undefined = ctx.services.retrieval;
```

并增加 `glob` 参数透传（之前 GrepInput 有 glob 字段但没传；这是隐藏的 §9.6 验收漏洞）。

### 4. 装配层：RipgrepSearchAdapter

`packages/tools-builtin/src/services/ripgrep-search.ts` 新文件：

- `RipgrepSearchAdapter implements RipgrepSearchService`：包 `RgAdapter`，把 `Promise<AsyncIterable<RgHit>>` 折叠为 `Promise<RipgrepSearchHit[]>`；maxResults 提前 break；RgHit → RipgrepSearchHit 是 1:1 字段映射（结构完全相同）
- `propagateErrors: boolean`（缺省 `false`）：默认 rg 不可用时返回 `[]` 与 grepTool「无命中 = 空数组」语义对齐；调用方需要区分「无命中」与「rg 不可用」时设为 `true`
- `createRipgrepSearchService(opts)` 一行工厂：opts.adapter ?? opts.factory?.create() ?? RG_ADAPTER_FACTORY.create()
- `warmupRipgrepSearch(handle)` 预热（best-effort，可选）
- `InMemoryRipgrepSearchService` 单元测试替身：paths 前缀匹配 + 简单正则匹配，与 grepTool 契约对齐

### 5. runtime bootstrap 注入

```ts
import { createRipgrepSearchService } from '@shanhai/tools-builtin';

const retrievalService = createRipgrepSearchService({ defaultCwd: workspaceRoot });

const orchestrator = new Orchestrator({
  // ...
  services: {
    guard,
    artifacts: undefined,
    events: eventStore,
    retrieval: retrievalService,    // ← A-1 装配点
    indexer: undefined,
    memory: memoryService,
    working: workingMemory,
    shadowGit: undefined,
    snapshot: kernelSnapshotPort,
    // ... 其它面 A-2/A-3 补齐
  },
});
```

§3.2 边界无须扩展：`tools-builtin` 已在 ALLOWED_DEPS 包含 `retrieval`（FIX-02 早期引入）；`desktop` 经 `tools-builtin` 转出后无需新增 `retrieval` 直接依赖。

### 6. 测试矩阵

| 文件 | 用例 | 覆盖 |
|---|---|---|
| `services/ripgrep-search.test.ts`（新） | 11 | InMemoryRipgrepSearchService 5 例 + RipgrepSearchAdapter 6 例（forward / factory / 默认吞错 / propagateErrors / 流中错误 / 全链路） |
| `tools.test.ts` | +3 | grepTool 端到端命中 / maxResults cap / caseInsensitive 透传 |
| `runtime/runtime-bootstrap.test.ts` | +1 | spy service 注入到 orchestrator.services.retrieval，grepTool 真实调用 |

新增 15 个用例（97 → 98 文件 / 1284 → 1299 用例）。

## 后果

- 正面：
  - §19 `M0-14`「下载并放置 ripgrep 二进制」脚注摘除条件之一具备（rg 真实可用；`download-binaries.ts` 三平台产物仍待 M6-03，本轮不动）
  - §19 `M1-21`「runtime bootstrap」脚注摘除条件之一具备（grepTool 经 services 真实接入 lexical 通道）
  - grepTool 现在能真实跑出 ripgrep 命中（前提：本机装了 rg；rg 缺失时 RipgrepSearchAdapter 默认吞错返回 `[]`，grepTool 返回 ok + totalHits=0，**不**让工具直接挂掉，与 §11.4 / M0-14「缺 rg 时给下载指引」语义一致）
  - 类型化给 A-2（semantic）/ A-3（memory / working / guard 等面）提供模板：`ToolServices` 一处扩展，runtime 一处填值，工具鸭子类型一处替换
- 负面 / 边界：
  - `RipgrepSearchAdapter.propagateErrors` 默认 `false` 是有意选择（grepTool 期望「无命中 = 空数组」语义）；若上层（IPC renderer / 一键安装流程）需要区分「rg 缺失」与「rg 真的没匹配」，可在 runtime 装配层注入 `propagateErrors: true` 版本
  - 本机 rg 版本下限（`minSupportedVersion`）暂未在 runtime bootstrap 配置；`RipgrepSearchAdapter` 透传 `RgAdapter` 默认行为（即 ripgrep.ts 内的 `compareRgVersions` 默认不限）。后续 M6-03 rg 二进制三平台放置时同步设默认下限
  - `service.*` 大部分字段仍为 `undefined`（仅 retrieval / events / memory / working / snapshot / guard 已挂）—— A-2 / A-3 / A-5 / A-6 顺次补齐
- 约束：
  - `RipgrepSearchService` 必须保持最小面（不引入 ChannelSource / retrieval-search.ts 等融合层概念）；多通道融合由 `RetrievalService`（@shanhai/retrieval）提供，留待 `retrieval_search` 工具接入（M3-05 + M5-05）
  - 任何 `OrchestratorDeps.services` 扩展必须在 `ToolServices` 接口同步加字段；未装配时 tools 按 §0.4 显式抛错，**不允许**用 `as any` 绕过

## 与 QQ 谱系的关系

- 本卡是「装配缺口 1」（PROGRESS 当前状态快照 §3 列表），非新裁决——是对 B-01/ADR-0018 接真后的最后一段装配链路打实。
- 未触发任何新增 QUESTIONS；如 `biome ci` 漂移处置、QQ-0004(c) codemod 去留等仍待后续 E 阶段。