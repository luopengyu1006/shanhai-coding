# ONNX Local Embedding Test Fixtures

本目录是本地 ONNX embedding 的测试 fixtures 占位目录。

## 当前测试策略（M3-02 接真阶段）

`packages/providers/src/embedding/onnx.ts` 通过 `pipelineFactory` DI 注入 transformers pipeline，
**单测不依赖真实 ONNX 模型权重**——所有契约校验、错误处理、归一化逻辑均由 fake pipeline 完成。

理由：
- `multilingual-e5-small` ONNX int8 量化版约 120 MB（ADR-0005 决策 1），不应进入 git。
- transformers v3 的 `pipeline('feature-extraction', ...)` 在 CI 环境加载权重耗时数秒，CI 不稳定。
- §5.6.2 决策 2（"同一文本加/不加前缀产生的向量余弦相似度显著低于 1"）由 MockLocalEmbeddingAdapter
  + ApiEmbeddingAdapter 的同等契约测试覆盖（见 `embedding.test.ts` 已有的 35+ 用例）。

## 后续（M6-04 下载器落地后）

M6-04 由 `scripts/download-binaries.ts` 把 `multilingual-e5-small/` 下载到 `<userData>/models/`，
可加一组 `*.integration.test.ts`（被 `vitest.config.ts` 的 `exclude: ['**/*.integration.test.ts']`
排除；通过环境变量 `SHANHAI_REAL_ONNX_E2E=1` 启用），跑真实 ONNX 端到端。

## 文件清单约定

- `models/<specId>/model.onnx` —— ONNX int8 量化模型
- `models/<specId>/tokenizer.json` —— HF tokenizer
- `models/<specId>/config.json` —— 模型 config

下游装配（@shanhai/kernel `bootstrapRuntime`）通过 `SHANHAI_DATA_DIR/models/<specId>/` 解析。
