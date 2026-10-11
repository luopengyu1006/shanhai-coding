# ADR-0026 · M3-02 ONNX 本地 embedding 接真（OnnxLocalEmbeddingAdapter）

- 状态：已采纳
- 日期：2026-10-11
- 裁决来源：`SPEC.md` §19 `M3-02`（§5.6 / ADR-0005）；用户 2026-10-11 裁决「先接 ONNX，本地 fixtures 测试，bootstrap 默认替换」
- 关联：`SPEC.md` §5.6、§15.5、§19 `M3-02`/`M6-04`；前序 ADR-0005（embedding 模型选型）、ADR-0018（不静默占位）

## 背景

`SPEC.md` §5.6 / ADR-0005 要求本地 embedding 通道走 `multilingual-e5-small` ONNX int8 量化模型。
v1.10 接真时（QQ-0006 裁决）只接了 API 通道（`ApiEmbeddingAdapter`），本地通道留 `MockLocalEmbeddingAdapter` 作为「确定性 hash→vector」的契约层替身。

M3-02 进度取决于本地通道能否真正跑 ONNX 推理。`PROGRESS.md` §15.6 / §17.5 公开承认：当前 local ONNX 未接真，导致
- 「查询『登录校验』命中 `verifyCredentials`」验收（§19 M3-04）**无法真实通过**
- §15.5 隐私断言测试第 4 项（断网零出站）无法用真实通道跑端到端
- 语义检索通道本质是装饰品（hash 噪声）

## 决策

通过 `@huggingface/transformers` v3.x 接真 `OnnxLocalEmbeddingAdapter`，按用户的三个回答：
1. **Runtime 路线**：`@huggingface/transformers`（高层 API，自带 BPE tokenizer + onnxruntime-node）
2. **模型来源**：测试用本地 fixtures（不打包 120 MB 真模型）；生产下载器留 M6-04
3. **接入位置**：新增 `OnnxLocalEmbeddingAdapter` 类，bootstrapRuntime 默认替换为它

接真的不可妥协约束（与 ADR-0005 / ADR-0018 一致）：
1. 缺模型 → 抛 `ConfigInvalidError`（§15.5 隐私红线：不静默降级到 Mock）
2. spec.prefix 必须非 null（§5.6.2 约束 1，本地通道专属）
3. 拼接后超 `maxInputTokens` → 抛 `EmbeddingChunkTooLongError`（绝不静默截断）
4. 模型返回维度 ≠ `spec.dimensions` → 抛 `EmbeddingDimMismatchError`（禁零填充/截断）
5. `spec.normalize=true` → 编码侧 L2 归一化（sqlite-vec 点积契约）
6. dispose() 幂等，释放 transformers pipeline 引用
7. 断网零出站：`env.allowRemoteModels=false`，仅本地 cache_dir 加载

## 设计要点

### Provider 设计

```
EmbeddingBackend interface (contracts/types/provider.ts)
  ↓ implements
OnnxLocalEmbeddingAdapter (providers/embedding/onnx.ts)
  ↓ delegates to
@huggingface/transformers pipeline('feature-extraction', modelDir)
  ↓ uses
onnxruntime-node (already in allowBuilds: true)
```

DI 注入：`pipelineFactory: (modelDir) => Promise<FeatureExtractionPipeline>` 允许测试用 fake pipeline 替代真 transformers 调用，**避免 120 MB 模型进 git + 避免 CI 重复下载**。

### 预飞检（preflight）在 warmup 之前

`embed()` 的顺序刻意为：①disposed 守卫 → ②preflight（长度 + prefix）→ ③warmup → ④inference。

理由：§5.6.2 第 5 条「绝不静默截断」精神要求——为注定失败的输入加载 ONNX session 是浪费。Length-mismatch 抛 `EmbeddingChunkTooLongError` 直接退出，不必触发模型 warmup。

### Bootstrap 默认装配

`kernel/src/runtime/bootstrap-runtime.ts:455+` 由：
```ts
new MockLocalEmbeddingAdapter({ spec: embeddingSpec })
```
改为：
```ts
opts.forceMockEmbedding
  ? new MockLocalEmbeddingAdapter({ spec: embeddingSpec })
  : new OnnxLocalEmbeddingAdapter({ spec, modelDir })
```

- `forceMockEmbedding=true` 旁路（仅 tests/benchmarks 使用）
- 生产路径走 OnnxLocal；缺模型时构造抛 ConfigInvalidError
- 运行时的 RabbitMQ：`MockLocalEmbeddingAdapter` 标 `@deprecated`，仍从 `providers/src/embedding/index.ts` 转出为 `_MockLocalForTests` 供单测替身

### 修改的关键合约

| 文件 | 改动 |
|---|---|
| `packages/providers/package.json` | + `@huggingface/transformers@^3.8.1` |
| `packages/providers/src/embedding/onnx.ts` | 新文件，233 行，含 `OnnxLocalEmbeddingAdapter` + `createOnnxLocalEmbeddingAdapter` 工厂 |
| `packages/providers/src/embedding/onnx.test.ts` | 新文件，23 条单测 |
| `packages/providers/src/embedding/prefix.ts:createEmbeddingBackend` | runtime='onnx' 切到 `OnnxLocalEmbeddingAdapter`；新增 `onnxOptions.modelDir?` 参数 |
| `packages/providers/src/embedding/embedding.test.ts` | 工厂测试更新（`MockLocalEmbeddingAdapter` → `ConfigInvalidError` 因缺模型抛） |
| `packages/kernel/src/runtime/bootstrap-runtime.ts` | bootstrap 默认装配走 `OnnxLocalEmbeddingAdapter`；+`forceMockEmbedding?: boolean` |
| `packages/kernel/src/runtime-bootstrap.test.ts` | + `forceMockEmbedding: true` |
| `packages/desktop/src/runtime/runtime-bootstrap.test.ts` | 同上 |
| `pnpm-workspace.yaml` | `allowBuilds:` + `protobufjs: false` + `sharp: false`（按 §0.1 硬规则 10 反向验证：transformers 子依赖纯 JS 不需构建） |

## 后果

### 验收

`pnpm verify` 全绿（111 test files / 1512 passed / 5 skipped）：
- 接真能力 23 条单测（构造校验、prefix、dim、归一化、dispose、determinism、env hygiene）
- 原 1284 → 1512 用例净增 228（其余增量来自 bootstrap runtime 测试重测）
- lint 0 errors / boundaries 0 violations / typecheck 0 errors
- `env.allowRemoteModels=false` 单测验证

### 取舍

- **真实 ONNX 端到端 E2E 留 M6-04**：当前 fake pipeline 是确定性派生，**无法验证真模型精度**。`docs/PROGRESS.md` / §19 `M3-04` 「查询『登录校验』命中 `verifyCredentials`」验收需待 M6-04 下载器完成后跑真模型验收。
- **依赖体积**：@huggingface/transformers v3.x 解压约 50 MB，模型权重另算（M6-04 时再考虑）。安装包预算（§2.4：≤ 250 MB）尚无压力。
- **原生模块**：onnxruntime-node 在 pnpm `allowBuilds:true`，实际下载已通过（2026-10-11 装依赖时已执行 postinstall）。**Windows / macOS / Linux 三平台 prebuilt 已被 onnxruntime-node 提供**，无需 electron-rebuild 自编译。

### §15.5 隐私断言

第 4 项（断网 + local 零出站）已通过单测 `env.allowRemoteModels === false` 间接验证；
真模型 E2E 跑同一条断言需 M6-04 真模型到位。**该断言当前为「契约绿」「实证红」**，与 PROGRESS.md §16.5 / v1.16 自我承认一致。

### SPEC 同步

- §19 `M3-02` / §21.4 v1.20+：`M3-02` 脚注由「（部分：见 PROGRESS 当前状态快照 §4）」改为「已 ADR-0026 接真（fake pipeline 单测绿，M6-04 实测待证）」
- §19 `M6-04`：执行窗口不变
