# ADR-0005 · 本地 embedding 采用 multilingual-e5-small（ONNX int8，按需下载）

- 状态：已采纳
- 日期：2026-09-23
- 裁决来源：`SPEC.md` §20.3 Q03（人类于 2026-09-23 裁决：默认 `multilingual-e5-small`、384 维、ONNX 量化、按需下载、前缀必须正确、维度不匹配必须全量重建）
- 关联：`SPEC.md` §5.6、§8.1/§8.4、§12.1、§15.5、§16.2、§18.3、§19 `M3-02`/`M3-04`/`M6-04`；前序 ADR-0001

## 背景

`SPEC.md` §5.6 规定 embedding 走双通道（远端 API / 本地模型，D26），本地通道用于满足离线能力与代码隐私需求。本地通道的具体模型在 v1.1 之前留作未决（Q03）。

约束条件来自多处：

- §2.4：安装包 ≤ 250 MB；§18.1 明确 `resources/models/` 不入安装包
- §12.1：`memory_vec` 与 `index_chunk_vec` 两张 `vec0` 虚拟表的 DDL 已按 `FLOAT[384]` 写死
- §8.4：语义通道可在 M1 缺席（词法通道无需索引即可用），因此本地模型是**渐进增强**而非启动阻塞项
- D27 / §15.5：完全本地、零云端上报，本地模型不得自带任何遥测或强制联网校验
- 项目定位中英文混合（UI 中文、代码与标识符英文），模型必须多语言

## 备选项

| 模型 | 维度 | 参数量 | ONNX int8 体积 | 最大 token | 多语言 | 是否需前缀 | 评估 |
|---|---|---|---|---|---|---|---|
| **multilingual-e5-small**（选定） | **384** | 118M | ~120 MB | 512 | 100+ 语言，中英俱佳 | **是**（`query:` / `passage:`） | 维度与既有 DDL 完全吻合；中英混合检索质量在同体积档最优 |
| bge-small-zh-v1.5 | 512 | 24M | ~25 MB | 512 | 中文为主，英文弱 | 否（查询建议加「为这个句子生成表示」） | 体积最小，但维度 512 与 DDL 不符需改表；代码标识符全英文，中文特化收益有限 |
| bge-small-en-v1.5 | 384 | 33M | ~35 MB | 512 | 仅英文 | 否 | 维度吻合、体积小，但中文查询召回明显弱，不满足中英混合 |
| nomic-embed-text-v1.5 | 768（支持 Matryoshka 降维） | 137M | ~140 MB | 8192 | 英文为主 | 是（`search_query:` / `search_document:`） | 长上下文优势明显，但维度需降到 384 才匹配 DDL，且中文支持弱 |
| all-MiniLM-L6-v2 | 384 | 22M | ~25 MB | 256 | 英文为主 | 否 | 经典轻量，但 256 token 上限对代码分块过紧，中文差 |
| bge-m3 | 1024 | 568M | ~570 MB | 8192 | 100+ 语言，最强 | 否 | 质量最高但体积与推理耗时都超出桌面端可接受范围 |

## 决策

本地 embedding 通道默认模型为 **`intfloat/multilingual-e5-small`**，以 **ONNX int8 量化**格式**按需下载**，维度 **384**，并强制以下五项配套约束。

### 决策 1：选定该模型

- **维度 384 与 §12.1 既有 DDL（`FLOAT[384]`）完全吻合**，无需改表、无需 migration，这是相对 bge-small-zh（512）与 nomic（768）的决定性工程优势。
- **中英混合表现**是同体积档最好的。本项目查询侧常为中文自然语言（「处理登录的地方」），文档侧为英文代码与标识符，e5 的多语言对齐能力正对此场景。
- 118M 参数 + int8 量化后约 120 MB，CPU 单条编码在数十毫秒量级，配合 §16.2 的 `backgroundEmbeddingRateLimit`（默认 20 chunk/s）可后台慢跑而不影响交互。
- 512 token 上限与 §16.2 `chunkTargetTokens` 默认 400 天然匹配，留有余量。

接受的代价：需要前缀（见决策 2）、体积大于 bge-small 系列、需要 ONNX Runtime 原生依赖（§18.3 已列为 optionalDependencies 并有降级路径）。

### 决策 2：前缀必须正确 —— 本 ADR 最高优先级约束

**e5 系列的训练方式决定了：查询侧必须以 `query: ` 开头，文档侧必须以 `passage: ` 开头。缺失前缀会使向量落到错误的语义子空间，检索质量显著劣化，且这种劣化是静默的——不会报错，只会表现为「搜不准」，极难排查。**

规范性要求：

| `EmbedRequest.purpose` | 前缀 | 应用场景 |
|---|---|---|
| `query` | `query: ` | 用户/模型的检索请求、记忆召回查询 |
| `code_index` | `passage: ` | 代码 chunk 建库 |
| `memory` | `passage: ` | 记忆条目建库 |

实现约束：

1. 前缀是**模型规格的属性**（`EmbeddingModelSpec.prefix`），不是全局硬编码。切换到 API 通道（如 `text-embedding-3-small`）时该模型的 `prefix` 为 `null`，绝不能把 e5 的前缀逻辑套到别的模型上。
2. 前缀**仅在编码时拼接**，`index_chunk.content` 与 `memory.content` 中存储的必须是**原文**，不含前缀。否则 §8.5 的结果渲染会把 `passage: ` 显示给用户。
3. 前缀拼接发生在分块之后、编码之前；`maxInputTokens` 校验必须对**拼接后**的文本做（512 上限含前缀）。
4. 必须有专门单测：同一文本加/不加前缀产生的向量余弦相似度显著低于 1（证明前缀确实生效），且 `query:` 与 `passage:` 产生的向量不同。
5. 违反前缀规则视为**阻塞性缺陷**（等同 §21.3 红线级别），因为它会静默污染整个向量库。

### 决策 3：ONNX int8 量化 + 按需下载

- 格式：ONNX，int8 动态量化（约 120 MB），运行时 `onnxruntime-node`（§18.3 已定为 `optionalDependencies`）。
- **不入安装包**（§18.1 `resources/models/` 仅保留占位与下载脚本）。首次启用本地通道时下载到 `<userData>/models/multilingual-e5-small/`。
- 下载要求：分文件断点续传、sha256 校验、进度事件经 `index.progress` 推 UI、失败可重试。
- **失败降级链**：下载失败 / 校验失败 / `onnxruntime-node` 缺失 → 本地通道标记 `disabled` → 提示用户改用 API 通道 → 若 API 通道也不可用，则语义通道整体关闭，但**词法与语法通道始终可用**（§8.1），检索功能不中断。
- 下载源必须在配置中可覆盖（`retrieval.localEmbeddingModelUrl`），以支持内网镜像；默认源须在 §15.5 隐私断言测试的白名单中显式登记。

### 决策 4：维度不匹配必须全量重建，禁止任何静默兼容

维度写入 `index_meta.embedding_dims` 与 `memory` 侧的对应元数据。启动时执行**双向校验**：

```
1. 读 index_meta.embedding_dims（建库时记录）
2. 读当前配置的 EmbeddingModelSpec.dimensions
3. 读 vec0 虚拟表 DDL 中的实际维度（sqlite-vec 建表时固定）
4. 三者必须完全一致
```

不一致时的**唯一**合法行为：

- 立即将语义通道置为 `disabled`，`retrieval_search` 自动退化为词法 + 语法双通道（并在结果的 `channelScores` 中不出现 `semantic`）
- UI 与 CLI 明确提示：「向量索引维度不匹配（库内 N 维 / 当前模型 M 维），语义检索已停用，需全量重建」
- 提供一键全量重建入口（后台任务，可暂停/限速，走 §8.4 增量索引同一套流水线）
- 重建期间词法与语法通道保持可用

**严格禁止**以下「看似友好」的兼容做法：

| 禁止行为 | 原因 |
|---|---|
| 零填充到目标维度 | 语义完全错误，产生垃圾召回且无从察觉 |
| 截断到目标维度 | 同上；e5 不支持 Matryoshka 降维，截断无意义 |
| 混用不同维度的向量在同一张表 | `vec0` 虚拟表维度建表时固定，物理上不可行；即使可行也会污染距离计算 |
| 只对新增数据用新维度 | 新旧向量不可比，召回结果无意义 |
| 静默重建 | 全量重建耗时且消耗资源（API 通道还会产生费用），必须用户显式确认 |

理由：向量维度是索引的**物理契约**。任何静默兼容都会把「配置错误」转化为「检索质量悄悄变差」，而后者的排查成本远高于前者。这与 §9.3.7.4「不做模糊匹配」的原则一致——宁可明确失败，不可静默猜测。

### 决策 5：L2 归一化

e5 输出的向量必须做 L2 归一化。归一化后余弦相似度等价于点积，`sqlite-vec` 可直接用点积距离，省去每次检索的归一化开销。归一化在**编码侧**完成（入库前与查询侧都做），不在检索侧做。

## 后果

### 模型规格固化

```ts
export interface EmbeddingModelSpec {
  id: string;
  displayName: string;
  dimensions: number;
  maxInputTokens: number;
  prefix: { query: string; passage: string } | null;
  normalize: boolean;
  runtime: 'onnx' | 'api';
  quantization: 'q8' | 'fp32' | 'none';
  artifacts: { file: string; url: string; sha256: string; sizeBytes: number }[];
  languages: string[];
}
```

默认本地规格：

| 字段 | 值 |
|---|---|
| `id` | `multilingual-e5-small` |
| `dimensions` | `384` |
| `maxInputTokens` | `512`（含前缀） |
| `prefix` | `{ query: 'query: ', passage: 'passage: ' }` |
| `normalize` | `true` |
| `runtime` / `quantization` | `onnx` / `q8` |
| `artifacts` | `model.onnx`（~120 MB）、`tokenizer.json`、`config.json`，各自带 sha256 |

### 对 `SPEC.md` 的修改

§5.6（后端表 + 前缀规范 + 维度校验）、§8.4（分块须满足 512 上限）、§12.1（维度校验说明强化）、§16.2（`retrieval` 新增 `localEmbeddingModelUrl`、`localEmbeddingPrefixes` 只读派生）、§18.3（下载与降级）、§15.3（新增 3 个指标）、§19 `M3-02`/`M3-04`/`M6-04` 验收强化、§21.1 术语表。

### 对实现的具体约束

1. `chunkTargetTokens` 默认 400 + 前缀 ≈ 5 tokens，安全落在 512 内；但**必须**有硬校验：任何拼接后超过 `maxInputTokens` 的输入都要二次切分或截断并记 warn，绝不允许交给模型静默截断。
2. API 通道与本地通道**不得混用于同一向量空间**。`index_meta.embedding_backend` 与 `embedding_model` 一并参与启动校验；切换后端等同维度不匹配，触发同一套全量重建流程。
3. `memory_vec` 与 `index_chunk_vec` 是两套独立向量空间（§5.6 已规定），但必须使用**同一模型与同一维度**，否则跨空间的 `MemoryInjection` 相关性排序无意义。
4. 隐私：本地通道下，代码内容**不得**产生任何出站请求。§15.5 的隐私断言测试必须新增一条用例：`retrieval.embeddingBackend='local'` 且断网状态下，完整跑一遍索引 + 检索，出站请求数为 0。

### 后续可能触发的新 ADR

- 若实测中文查询召回不达标，可能需引入「查询侧改写（中文查询 → 英文关键词扩展）」，届时新增 ADR。
- 若用户强烈要求更强模型（如 bge-m3），因维度变化需改 DDL，必须新增 ADR 并配套 migration 方案。
