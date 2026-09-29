# ADR-0023 · Semantic 通道 runtime 装配 + `retrieval_search` 工具接真（A-2 · 装配缺口 2）

- 状态：已采纳
- 日期：2026-09-29
- 关联：`SPEC.md` §19（`M3-04` / `M3-05`）、`docs/PROGRESS.md` 当前状态快照 §3 装配缺口 2、`packages/contracts/src/types/tool.ts`、`packages/tools-builtin/src/services/semantic-search.ts`、`packages/tools-builtin/src/retrieval-search-tool.ts`、`packages/desktop/src/runtime/runtime-bootstrap.ts`

## 背景

A-1（ADR-0022）已经把 lexical 通道（ripgrep）装配到 runtime 的 `services.retrieval`，grepTool 端到端可用。但装配缺口 2（semantic 通道 + retrieval_search 工具）仍阻塞**两条 SPEC §19 验收**：

1. **`M3-05`** 「`retrieval_search` 三通道融合（加入 semantic，权重可配）」—— `retrieval_search` 工具在 SPEC、kernel tool-registry、fs-tools/codeintel-tools 的 `whenNotToUse` 文案中均被引用，但**工具本体未落地**（无 `manifest.inputSchema`、无 `execute`）。
2. **`M3-04` 验收『查询『登录校验』能命中 `verifyCredentials`』**—— 需要 semantic 通道真正可调：runtime 必须有 EmbeddingBackend + VectorBackend + ChannelSource 三件套的装配链路。

B-01（ADR-0018）已经接真 API embedding（HTTP 通道）；B-04（ADR-0021）接真文件监听。但 semantic 通道在 runtime 装配层仍是空缺——`MockLocalEmbeddingAdapter` 在 `@shanhai/providers` 有定义但从未被 runtime 调用；`CosineFallbackBackend` / `SqliteVecBackend` 在 `@shanhai/retrieval` 已实现但从未被任何 production 代码实例化。

## 备选项

| 方案 | 评估 |
|---|---|
| **(a) 类型化 + SemanticSearchAdapter + runtime 注入 + retrieval_search 工具落地（本卡采）** | 与 A-1 同型：contracts 暴露 `SemanticSearchService` / `SemanticSearchHit` / `SemanticSearchOptions`；`SemanticSearchAdapter implements SemanticSearchService` 包 `SemanticChannelSource`（含 §5.6.4 三向校验 + ChannelSource.fetch 的 error=never 契约）；runtime 用 `MockLocalEmbeddingAdapter + CosineFallbackBackend + SemanticChannelSource` 装配，挂到 `ctx.services.semantic`；新建 `retrieval_search` 工具（§19 M3-05）。 |
| (b) 直接在 tools-builtin 包内 `import { SemanticChannelSource } from '@shanhai/retrieval'` 跳 contracts | 跳过类型化，但 §3.2 防循环、§0.1 硬规则 1「代码与文档同 commit」要求类型先行；与 B-02 WorkingMemoryServiceHandle / A-1 RipgrepSearchService 同型策略一致。 |
| (c) 跳过 retrieval_search 工具创建，只装配 semantic 通道 | §M3-05 的工具契约不动，§19 验收点继续未勾选；M3-04 验收无法重测。 |

## 决策

采 **(a)**。设计要点：

### 1. contracts 暴露最小面接口（与 A-1 同型）

`packages/contracts/src/types/tool.ts` 新增三个类型：

- `SemanticSearchHit`：id / filePath / startLine / endLine / snippet / score（从 `VectorSearchHit.metadata` 反序列化）
- `SemanticSearchOptions`：query / topK / minScore
- `SemanticSearchService`：`readonly enabled: boolean` + `search(opts) → Promise<SemanticSearchHit[]>`

`ToolServices.semantic?: SemanticSearchService` 设为**可选**（与 A-1 working 一致）—— 未注入时工具按 §0.4 显式抛错。

### 2. SemanticSearchAdapter 包 `SemanticChannelSource`

`packages/tools-builtin/src/services/semantic-search.ts`（新文件）：

- `SemanticSearchAdapter implements SemanticSearchService`：构造时若提供 `expectedTriple` + `storedTriple` 跑 §5.6.4 `reconcileSemanticEnabledFromDimensionTriple` 三向校验；`search()` 委托给 `ChannelSource.fetch`，折叠 VectorSearchHit → SemanticSearchHit
- `propagateErrors: boolean`（缺省 ` false`）：ChannelSource.fetch 的 error=never 契约意味着绝大多数错误已被吞掉，propagateErrors 仅作为防御（adapter 自身 try/catch 触发时透传）
- `createSemanticSearchService(opts)` 一行工厂：依赖任一缺失 → 返回 disabled（不抛错，与 §3.2 / §5.6.4 降级语义一致）；否则包 `SemanticChannelSource`
- `warmupSemanticSearch()` 预热（best-effort）
- `InMemorySemanticSearchService` 单元测试替身：paths / snippet 子串匹配 + 简单 score 过滤

### 3. retrieval_search 工具落地（§19 M3-05）

`packages/tools-builtin/src/retrieval-search-tool.ts`（新文件）+ `manifest.ts` 新增 `RetrievalSearchInput` / `RetrievalSearchOutput`：

- 单通道路径：本卡只交付 semantic 单通道；lexical（`RipgrepSearchService` from A-1）+ syntax（`SymbolIndexer` from M2-09）由后续卡按 §8.3 RRF 三通道融合接入（届时 `retrievalSearchTool` 实现从单通道升级为多通道 RRF，工具面签名 `query / topK / minScore / projectKey / channelEnabled` 不变）
- §5.6.4 退化语义：`channelEnabled=false` 时返空 + 标记状态（与 ChannelSource 一致）
- §0.4 显式失败：未装配 `services.semantic` 时 `ToolNotFoundError`（与 A-1 grepTool 同型）

注册到 `ALL_M3_TOOLS`（语义通道属 M3 范畴，与 memory_* 工具集并列），`registry.ts` re-export（与 grepTool 同型）。

### 4. runtime bootstrap 装配三件套

`packages/desktop/src/runtime/runtime-bootstrap.ts`：

```ts
const embeddingSpec: EmbeddingModelSpec = opts.embeddingSpec ?? DEFAULT_LOCAL_EMBEDDING_SPEC;
const projectKey = opts.projectKey ?? 'default';
const embeddingBackend = new MockLocalEmbeddingAdapter({ spec: embeddingSpec });
const vectorBackend = new CosineFallbackBackend(embeddingSpec.dimensions);
const semanticService = createSemanticSearchService({
  projectKey,
  embedding: embeddingBackend,
  vector: vectorBackend,
  expectedTriple: {
    backend: embeddingSpec.runtime === 'api' ? 'api' : 'local',
    model: embeddingSpec.id,
    dims: embeddingSpec.dimensions,
  },
  // storedTriple 留 undefined：M3-04 / M5-22 由 semantic_indexer 完成
});
```

`RuntimeBootstrapOptions` 新增 `embeddingSpec?` + `projectKey?`（runtime 装配期可覆盖默认 spec）。`RuntimeHandle` 新增 `semanticService` / `vectorBackend` / `embeddingBackend`（方便上层 / 测试访问）。`shutdown()` 释放 vectorBackend（cosine-js 清空）+ embeddingBackend.dispose（mock 是无-op，M6-04 接真后 ONNX session 释放走该路径）。

`ALLOWED_DEPS.desktop` 加 `providers` + `retrieval`（§3.2 同层依赖图允许 desktop 直接依赖 providers / retrieval）。`packages/desktop/package.json` + `tsconfig.json` 同步 references。

### 5. 测试矩阵

| 文件 | 用例 | 覆盖 |
|---|---|---|
| `services/semantic-search.test.ts`（新） | 18 | InMemoryRipgrepSearchService 5 + createSemanticSearchService / SemanticSearchAdapter 12（forward / disabled 退路 / 三向校验 / ChannelSource error=never 契约 / minScore / topK cap）+ SemanticSearchAdapter 直接构造 1 |
| `tools.test.ts` | +4 | retrieval_search 端到端 4（无 service 必抛 / 命中透传 / channelEnabled=false 退化 / 空 query validate 拒） |
| `runtime/runtime-bootstrap.test.ts` | +2 | services.semantic 装配验证 / retrieval_search 端到端 integration |

净增 24 用例（1299 → 1321+）。**注意**：terminal-tools 的 2 例 flaky（PROGRESS §13.4 / DEC-01 §14.4 既有，非 A-2 引入）。

## 后果

####正面：
- §19 `M3-05` 「retrieval_search 接入 semantic」可勾选（单通道版本）；`channelEnabled=false` 退化路径在工具面可见（让 UI / trace 能感知）
- §19 `M3-04` 验收路径已具备：runtime 已暴露 `embeddingBackend` / `vectorBackend` / `semanticService` 三个口子，semantic_indexer（M5-22）可直接写 `vectorBackend.upsert(records)`，retrieval_search 即可查
- 与 A-1 / B-02 同型策略：`service` 接口最小面、依赖缺失返 disabled、按 §0.4 显式抛错——零静默退化
- 类型化给后续 A-3 / M5-22（semantic indexer 写满 cosine-js 后查询）提供模板

####负面 / 边界：
- §19 `M3-05` 卡面 SPEC 现仍标 `[x]` 带「（部分）」脚注——本卡交付单通道语义接入 + 工具落地；**三通道 RRF 融合**留给后续卡（M3-05 升级 / M5-22）。
- 本机无 ONNX runtime → `MockLocalEmbeddingAdapter` 用确定性 hash 向量，**语义召回质量无法验证**——`M3-04` 验收"查询『登录校验』命中 `verifyCredentials`"仍需等 M6-04 接真 ONNX 才能实证。本卡保证**装配链路通**，不保证召回质量。
- `MockLocalEmbeddingAdapter` + 零索引 = semantic 通道返空——属正常退化（§5.6.4），不是 bug。
- local ONNX 模型放置与 sqlite-vec 三平台编译均待 M6-03 / M6-04（已记入 plan）；本卡不解决。

####约束：
- `SemanticSearchService` 必须保持最小面（不引入 ChannelSource / RetrievalService 等融合层概念）；多通道融合由 `RetrievalService`（@shanhai/retrieval）提供，留待 `retrieval_search` 工具接入（M3-05 + M5-05）
- 任何 `ToolServices.semantic` 扩展必须在 `ToolServices` 接口同步加字段；未装配时 tools 按 §0.4 显式抛错，**不允许**用 `as any` 绕过
- `CosineFallbackBackend`（cosine-js）是 §18.3 降级路径；sqlite-vec 加载失败时仍是合法后端。M6-02 装 sqlite-vec 后装配层应优先使用 sqlite-vec。
- `MockLocalEmbeddingAdapter` 是 §3.2 测试基建；M6-04 接真后只需替换实现类，接口契约不变。

## 与 QQ 谱系的关系

- 本卡是「装配缺口 2」（PROGRESS 当前状态快照 §3 列表），非新裁决——是对 B-01（ADR-0018）embedding 接真后的最后一段装配链路打实。
- 未触发任何新增 QUESTIONS；如 `biome ci` 漂移、QQ-0004(c) codemod 等仍待后续 E 阶段。

## 装配缺口收敛

| 缺口 | 状态 |
|---|---|
| 装配缺口 1：`RG_ADAPTER_FACTORY` 接入 runtime | ✅ A-1 已消 |
| **装配缺口 2：embedding transport 注入 + retrieval_search 工具接入** | **✅ A-2 已消（本卡）** |
| 装配缺口 3：M5-02 快照时机实际触发验证 | 🟡 待 A-3 / M5-02 后续卡 |