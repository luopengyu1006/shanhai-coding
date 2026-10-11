# ADR-0028 · M6-04-2 bootstrap auto-download 启用（buildSearchChannels async 化）

- 状态：已采纳
- 日期：2026-10-11
- 裁决来源：`SPEC.md` §19 `M6-04-2`（ADR-0027 接入步骤 ②/③）；用户 2026-10-11 推进
- 关联：`SPEC.md` §5.6.5、§19 `M3-02`/`M6-04`；前序 ADR-0026（ONNX 接真）、ADR-0027（FileDownloader + EmbeddingDownloader）

## 背景

ADR-0027 在 `bootstrapRuntime` 上埋入 `embeddingDownloader?` 接口并保留 `_autoDownloadWithRetry` 骨架（同步函数 + 注释）。同步 `buildSearchChannels` 无法 `await downloader.download()`——必须改 async。

用户 2026-10-11 推进：「按你的建议推进」。本卡按 ADR-0027 接入手册完成：

1. `buildSearchChannels` 改 async + 上层 await
2. `_autoDownloadWithRetry` 同步实现替入为 `buildOnnxWithAutoDownload`（async）
3. 真实接真：`EmbeddingDownloader` 由骨架 import 转真 import
4. 测试：kernel 4 条 + scripts 4 条共 8 条

## 决策

### buildSearchChannels 改 async

`bootstrapRuntime` 已是 async（[packages/kernel/src/runtime/bootstrap-runtime.ts:243](file:///D:/Agent/deerflow-local-code/codeL/packages/kernel/src/runtime/bootstrap-runtime.ts#L243)），只需把 helper 改 async + 上层 `await`：

```ts
// 旧
const { retrievalService, semanticService, embeddingBackend, vectorBackend } =
  buildSearchChannels(workspaceRoot, opts);
// 新
const { retrievalService, semanticService, embeddingBackend, vectorBackend } =
  await buildSearchChannels(workspaceRoot, opts);
```

### buildOnnxWithAutoDownload 接入

替换 ADR-0027 的同步骨架 `buildOnnxOrAutoDownloadOrThrow` 为 async 真实实现：

```ts
async function buildOnnxWithAutoDownload(
  spec: EmbeddingModelSpec,
  opts: RuntimeBootstrapOptions,
): Promise<EmbeddingBackend> {
  const modelDir = resolveModelDir(spec.id, opts);
  try {
    return new OnnxLocalEmbeddingAdapter({ spec, modelDir });
  } catch (err0) {
    const isConfigErr =
      err0 instanceof Error && 'code' in err0 && (err0 as { code?: string }).code === 'E_CONFIG_INVALID';
    const allowAuto = opts.allowAutoEmbeddingDownload !== false;
    const dlOpts = opts.embeddingDownloader ?? null;
    if (!isConfigErr || !allowAuto || !dlOpts) throw err0;
    const ed = new EmbeddingDownloader({
      modelDir,
      downloader: dlOpts.downloader,
      ...(dlOpts.onProgress ? { onProgress: dlOpts.onProgress } : {}),
    });
    const dr = await ed.downloadModel(spec);
    if (!dr.ok) throw dr.error;
    return new OnnxLocalEmbeddingAdapter({ spec, modelDir });
  }
}
```

### §15.5 隐私契约保留

- downloader 必须限白名单（caller responsibility；本函数不做白名单校验）
- `allowAutoEmbeddingDownload=false` 严格 honor（§0.4 显式失败契约）

### scripts/download-binaries.ts 友好测试化

CLI 内部用 `process.exit(1)` 报错——vitest 会把 `process.exit` 当作测试失败。本卡新增：

- `setExitOverride(fn)` / `getExitOverride()`：测试环境下用 `() => undefined` 劫持，避开真 `process.exit`
- `CliExit` 异常类：`emitError` 抛 `new CliExit(1)`，调用方 try/catch 取出 `.code` 作为 runCli 的返回值
- 测试通过 `setExitOverride(() => undefined)` + `runCli([...])` 触发"非零退出"而不杀测试 runtime

## 关键测试

### packages/kernel/src/runtime-bootstrap.test.ts（M6-04-2 describe 块）

4 条用例覆盖：

1. `auto-downloads model when missing + downloader provided` —— fake downloader 写 3 个 artifact → bootstrap 成功；rt.state() === 'ready' + rt.embeddingBackend.kind === 'local' + modelDir 写入 3 文件
2. `throws ConfigInvalidError when model missing + no downloader` —— forceMockEmbedding=false 且无 downloader → §0.4 显式失败
3. `throws ConfigInvalidError when allowAutoEmbeddingDownload=false` —— downloader 在场但 `allowAutoEmbeddingDownload=false` → 显式失败
4. `propagates download error when auto-download fails` —— downloader 返 ok=false → 抛下载错

`safeRm(dataDir)` helper：Windows sqlite WAL EBUSY 容错（重试 5 次 + 50ms busy-wait）。

### scripts/download-binaries.test.ts（CLI 端到端）

4 条用例：

1. `list` 子命令输出 `multilingual-e5-small` manifest
2. `models pull` 端到端：本地 fake server 服务确定性 body，校验 sha256-of-file
3. `models verify` 缺模型目录时返非零 exit
4. 未知子命令返非零 exit

`SHANHAI_ALLOW_HOSTS=127.0.0.1` 环境变量让测试可走白名单到 fake server（生产不变）。

## 后果

### 验收

`pnpm verify` 全绿：

- Test Files: **113 passed (113)**
- Tests: **1531 passed | 5 skipped (1536)**
- 从 M6-04-1 终点 1523 → 1531，+8（4 kernel + 4 scripts）
- lint 0 errors / typecheck 0 errors / boundaries 0 violations

### 端到端可达性

用户首次启动 `shanhai run`：
1. `bootstrapRuntime` 检测到模型目录不存在 → `OnnxLocalEmbeddingAdapter` 抛 `ConfigInvalidError`
2. `buildOnnxWithAutoDownload` catch → 调 `EmbeddingDownloader.downloadModel(spec)`
3. 默认白名单 huggingface.co → 拉 3 个 artifact 到 `<dataDir>/models/multilingual-e5-small/`
4. 重试构造 → 成功 → 后续 embed 调用走真 ONNX 推理

§19 M3-04 验收「查询『登录校验』命中 `verifyCredentials`」**端到端路径打通**——但还需：
- M3-04 索引器（构造真实代码索引）
- M3-05 三通道 RRF 融合
- 真模型 spec.artifacts[].sha256 写入（当前为 `''`）

### SPEC 同步

- §19 `M6-04-2` 卡片由 ADR-0027 标记的「M6-04-2 子卡」勾选为 done
- §19 `M3-04` 卡片脚注可更新：「auto-download 已就位（§5.6.5）；待索引器接入」

### 接下来要做的事（按 SPEC §19 推荐顺序）

1. **`M3-04` 索引器** — 拿真模型 + 真索引建库
2. **`M3-05` 三通道 RRF** — lexical + syntax + semantic
3. **`M5-13` 完整 CLI** — §17.1 的 16 个命令还有 13 个字段缺失