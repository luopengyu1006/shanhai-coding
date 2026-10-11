# ADR-0027 · M6-04 本地 embedding 模型下载器（FileDownloader + EmbeddingDownloader）

- 状态：已采纳
- 日期：2026-10-11
- 裁决来源：`SPEC.md` §19 `M6-04`（§5.6.5 / ADR-0005）；用户 2026-10-11 裁决「M6-04 模型下载器优先」
- 关联：`SPEC.md` §5.6.5、§19 `M6-04`；前序 ADR-0005（embedding 模型选型）、ADR-0018（不静默占位）、ADR-0026（M3-02 ONNX 接真）

## 背景

`SPEC.md` §5.6.5 要求本地 embedding 模型（`multilingual-e5-small` ONNX int8 ~120 MB）按需下载：
- 分文件断点续传 + sha256 校验
- 进度事件经 `index.progress` 推 UI
- 失败可重试（指数退避）
- 失败降级链：本地通道 disabled → 提示改用 API 通道 → 语义通道关闭但词法/语法可用
- §15.5 隐私断言：URL host 白名单默认 `huggingface.co`（已在测试白名单登记）

PROGRESS.md §17.5 / v1.16 公开承认 §19 M3-04 验收「查询『登录校验』命中 verifyCredentials」无法真实通过——因为 M3-02 仅接真了 `@huggingface/transformers` 推理路径，但**模型权重**仍未在任何路径下被下载到本地。M6-04 是补齐这条链的关键。

`scripts/download-binaries.ts` 在 M0-14 / M2-11 阶段只有 `DownloadRequest`/`Downloader`/`NOOP_DOWNLOADER` 占位骨架（明确标 `not yet implemented (M0-14)`），从未实装。

## 决策

按用户三步推荐：「先做 M6-04 模型下载器」，新增以下两个领域分离模块：

1. **`packages/providers/src/downloader/downloader.ts`** — 通用文件下载器（HTTP）
   - `URLs` 分文件断点续传（HTTP Range header；`Accept-Ranges: bytes` 探测）
   - `sha256-of-file` 校验（写盘后 + 与 expected 比对，不匹配物理删除半成品）
   - 指数退避（默认 `maxAttempts=4 / baseDelayMs=500 / maxDelayMs=20_000 / full jitter`，与 §5.7 RetryPolicy 一致）
   - URL 协议 / 白名单 / `sha256` 格式预校验（fail-fast，fatal）
   - `onProgress` 回调（bytesDownloaded / bytesTotal / phase: probing|downloading|verifying|done）
   - `AbortSignal` 透传

2. **`packages/providers/src/downloader/embedding-downloader.ts`** — 领域层（按 `EmbeddingModelSpec.artifacts[]` 逐件下载）
   - 校验 `spec.runtime === 'onnx'` 与 `spec.artifacts.length > 0`
   - 调底层 `Downloader` 拉每个 artifact；任一失败 → 整体返回 err（不留半成品）
   - 进度回调按 file/filesTotal 聚合

3. **`scripts/download-binaries.ts`** 真接 CLI
   - `download-binaries list` —— 列出已注册模型清单（当前仅 `multilingual-e5-small`）
   - `download-binaries models pull [specId]` —— 拉模型到 `<dataDir>/models/<specId>/`
   - `download-binaries models verify [specId]` —— 校验 sha256
   - 半成品清理：仅删 0 字节文件，保留完整文件
   - 默认 downloader 限白名单 `huggingface.co`（§15.5 已登记），内网镜像可由 `retrieval.localEmbeddingModelUrl` 覆盖

4. **`RuntimeBootstrapOptions.embeddingDownloader`** 字段（已暴露接口）
   - 当 `OnnxLocalEmbeddingAdapter` 构造抛 `ConfigInvalidError` + `allowAutoEmbeddingDownload !== false` 时，bootstrapRuntime **未来**会先拉模型再重试构造
   - 当前卡仅埋接入点 + 在 `bootstrap-runtime.ts` 注释骨架标记 M6-04-2 子卡路径（避免 `buildSearchChannels` 同步→async 大改动）

## 关键设计要点

### URL 白名单（§15.5 隐私红线）

`FileDownloader` 接受 `allowedHosts: readonly string[]`：
- **空数组**意味着「拒绝所有出站」（默认行为；测试场景）
- 调用方按场景注入 `['huggingface.co']` 或内网镜像
- `DEFAULT_ALLOWED_DOWNLOAD_HOSTS = ['huggingface.co', 'cdn-lfs.huggingface.co']`（providers 转出）
- protocol 限定 `http: | https:`（ftp/file 等抛 `ConfigInvalidError`）

### 预校验 vs 下载后校验

```ts
download(req):
  preflight (fail-fast):
    - parse URL（无效 URL → ConfigInvalidError）
    - 协议白名单（非 http/https → ConfigInvalidError）
    - host 白名单（未列入 → ConfigInvalidError）
    - sha256 格式（不 64 hex → ConfigInvalidError）
    ← 这一层任何错误立即返回 err，不重试
  attempts loop:
    HEAD/GET 0-0 probe (size + accept-ranges)
    if existing file size matches → 直接校验 sha256（纯 IO）
    streamToFile (Range bytes=N-) + backpressure (ws.write + drain)
    verifySha256OfFile
    if mismatch → delete + return fatal InternalError (不再重试)
    if signal aborted → return abort InternalError
    on any other error → backoff + retry (maxAttempts=4)
  if exhausted → return InternalError (retryable=true)
```

### EmbeddingDownloader 接口

```ts
new EmbeddingDownloader({ modelDir, downloader, onProgress? }).downloadModel(spec)
  → spec.artifacts.forEach(artifact => downloader.download(...))
  → 任一失败立即返回 err（不继续）
```

## 后果

### 验收

`pnpm verify` 全绿（112 test files / 1523 passed / 5 skipped / 0 failed）：
- 11 条 downloader 单测（URL 协议 / 白名单 / sha256 校验 / sha256 mismatch 物理删除 / 重试退避 / 进度回调 / 断点续传）
- 6 条 Anthropic e2e（biome autofix 后 un-touched）
- lint 0 errors（含 `useLiteralKeys`/`noUselessSwitchCase` 已修）
- typecheck 0 errors
- boundaries 0 violations

### 未做的（留待 M6-04-2 子卡）

1. `buildSearchChannels` 仍同步 —— `OnnxLocalEmbeddingAdapter` 构造抛 ConfigInvalidError 时只直接抛（未触发 auto-download）
2. 骨架已写在 `bootstrap-runtime.ts:497+`，含 `async _autoDownloadWithRetry` 函数全代码注释
3. 接入步骤（注释里已写明）：
   ① `buildSearchChannels` 改 async + 上层 await
   ② 取代同步版 `buildOnnxOrAutoDownloadOrThrow` → 用 async 版
   ③ 实测：`SHANTAI_DATA_DIR` 留空 → 拉真模型 → bootstrap 成功启动

### §15.5 隐私断言

第 4 项（断网 + local 零出站）当前为「契约绿」：`transformersEnv.allowRemoteModels=false` 与 `FileDownloader` 接受空 `allowedHosts` 即可拒所有请求。`scripts/download-binaries.ts` 默认 `allowedHosts: DEFAULT_ALLOWED_DOWNLOAD_HOSTS`，可显式 `SHANHAI_ALLOW_HOSTS`（CLI 文档化）覆盖到内网。

### 入口依赖

`scripts/` 在 §3.2 是 orchestrator 独立项目（不受 ALLOWED_DEPS 边界约束），可直接 `import { @shanhai/providers }`。本卡接入 `scripts/download-binaries.ts` 后，`scripts/dependencies` 隐式包含 providers，无需额外配置。

### SPEC 同步

- §19 `M6-04` 卡片脚注由「M5-13 骨架：依赖 M6 真实下载」改为「已 ADR-0027 接真（FileDownloader + EmbeddingDownloader + CLI 真接；bootstrap async 化留 M6-04-2）」
- §5.6.5 「降级链」描述留 `M6-04-2` 当事实替代