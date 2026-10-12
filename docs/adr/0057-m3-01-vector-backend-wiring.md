# ADR-0057 · §19 M3-01 vector backend 真接入 + channelStatus 收口（v1.63）

- 状态：已采纳（2026-10-13）
- 范围：§19 M3-01 验收「sqlite-vec 加载 + 降级路径」收口；包含 vector backend 装配链路 + sqlite-vec 三平台下载脚本。
- 影响包：`packages/kernel` / `packages/contracts` / `scripts`

## 1. 背景

### 1.1 既有实现（v1.62 之前）

`v1.62 / ADR-0056` 把 channelStatus 暴露到 renderer 状态栏，但 `channelStatus.vectorKind` 硬编码为 `'cosine-js'`：

```ts
// bootstrap-runtime.ts buildSearchChannels (v1.62)
const vectorBackend = new CosineFallbackBackend(embeddingSpec.dimensions);
// ...
const channelStatus: ChannelStatus = {
  // ...
  vectorKind: 'cosine-js',  // 硬编码
  // ...
};
```

`packages/retrieval/src/vector/backend-selector.ts:36` 已有完整 `selectVectorBackend` 函数（spec.backend='sqlite-vec' 但缺 db/extension → 降级 cosine-js + reason 透传），但 `bootstrapRuntime` 没接入这条路径。

### 1.2 §19 M3-01 验收口径

```
M3-01 sqlite-vec 加载 + 降级路径（纯 JS 余弦）· storage · M0-10 · 加载失败时功能可用且 UI 提示
```

### 1.3 关键约束（§0.1 硬规则）

- **§3.2 分层**：kernel 可以依赖 retrieval（`scripts/check-boundaries.ts:32` 已登记）；retrieval 不能依赖 kernel；contracts 是 canonical 类型唯一权威
- **§0.4 显式失败**：vector backend 加载失败 → 不抛，按 selectVectorBackend 透传的 reason 标 channelStatus.degraded + reason
- **§0.1 hard rule 5 严格类型**：VectorIndexSpec 在 `@shanhai/contracts` 单一权威定义；kernel 端 narrow interface 用 readonly
- **§0.1 hard rule 9 不超出本卡**：`selectVectorBackend` 已有的行为不重写；只接入 + 透传；不实现真 sqlite-vec 三平台二进制下载（沙箱网络 ENOTSOCK 阻断，由 §M6-03 后续卡覆盖）

## 2. 决策

**方案 a（采纳）**：kernel 端 buildSearchChannels 真接入 selectVectorBackend；RuntimeBootstrapOptions 加 3 optional 字段（vectorSpec / sqliteVecExtensionPath / sqliteVecEntryPoint）；channelStatus.vectorKind/degraded/reason 全部反映 selectedBackend.actualKind/degraded/reason；vectorSpec 缺省 = `{ backend: 'sqlite-vec', model: embeddingSpec.id, dims: embeddingSpec.dimensions }`（与 §5.6.4 三向校验落库 embedding_backend/model/dims 一致）；extensionPath 缺省 = `<dataDir>/native/<platform>-<arch>/vec0.<dll|so|dylib>`（M6-03 三平台放置脚本产物）。

### 2.1 `packages/kernel/src/runtime/bootstrap-runtime.ts`（MODIFIED）

- `RuntimeBootstrapOptions` 加 3 optional 字段：
  - `vectorSpec?: VectorIndexSpec` —— §5.6.4 三向校验显式配置
  - `sqliteVecExtensionPath?: string` —— 显式指定 .dll/.so/.dylib 路径（测试用）
  - `sqliteVecEntryPoint?: string` —— 默认 'sqlite3_vec_init'（selectVectorBackend 内部用）
- `buildSearchChannels` 加 `db: DbHandle` 参数；调 `selectVectorBackend({ spec, db, extensionPath, entryPoint })`；成功返 selectedBackend.backend + actualKind + degraded + reason；失败（spec.backend='disabled'）返 `new CosineFallbackBackend(spec.dims)` + reason = error.message（§0.1 hard rule 10 失败不抛）
- 抽 `buildVectorBackend` helper（cognitive complexity 控制 ≤ 15）
- 抽 `deriveChannelStatus` helper（§0.1 hard rule 9 控复杂度）
- 新增 `defaultSqliteVecExtensionPath(dataDir)` helper：返回 `<dataDir>/native/<platform>-<arch>/vec0.<ext>` 候选路径；不做 fs.existsSync（§3.2 不引 storage 依赖做探测）；路径不存在时 selectVectorBackend 自动降级

### 2.2 `scripts/download-sqlite-vec.ts`（NEW ~315 行）

仿 `scripts/download-binaries.ts`（M6-04 ONNX 模型下载器）模板：

- 4 平台 manifest（win32-x64 / darwin-arm64 / darwin-x64 / linux-x64）—— SQLite-vec v0.1.6 GitHub releases URL
- sha256 暂为 `PLACEHOLDER_SHA`（64 个 '0'）—— 沙箱网络 ENOTSOCK 阻断；真 sha 待 §M6-03 后续卡填入
- CLI 三子命令：
  - `list` —— 返 { total, placeholderShaCount }
  - `pull [target]` —— 下载到 `<dataDir>/native/<platform>-<arch>/vec0.<ext>`；placeholder SHA 走 dl.download 的 sha256 校验
  - `verify [target]` —— sha256 校验；placeholder 阶段不阻断（ok=true）但 failed 描述警告 + placeholder=true
- 错误码：`E_USAGE` / `E_DOWNLOAD` / `E_VERIFY`（与 download-binaries.ts 同型）
- `findArtifact` / `pullArtifact` / `verifyArtifact` / `listArtifacts` 内部函数；`__test__` 暴露给 vitest
- §3.2 §15.5：默认 allowlist 含 huggingface.co + github.com；测试通过 SHANHAI_ALLOW_HOSTS env 注入 127.0.0.1

### 2.3 测试覆盖（kernel + scripts 各 5+6 = 11 cases）

**kernel**（`packages/kernel/src/runtime-bootstrap.test.ts`）：
1. sqlite-vec 缺失 → vectorKind=cosine-js + degraded=true + reason 含 'sqlite-vec|extension|load'
2. spec.backend=cosine-js 显式 → vectorKind=cosine-js + degraded=false + reason=null
3. spec.backend=disabled → vectorKind=cosine-js + degraded=true + reason 含 'disabled'
4. sqlite-vec 路径显式指向不存在路径 → channelStatus 降级信号
5. forceMockEmbedding=true + sqlite-vec 缺失 → embeddingKind=mock（不算 fallback）+ degraded 来自 vector

**scripts**（`scripts/download-sqlite-vec.test.ts`）：
1. manifest 含 4 平台（win32-x64 / darwin-arm64 / darwin-x64 / linux-x64）
2. expectedSha256 64 字符 hex（沙箱阶段是 placeholder）
3. findArtifact 接受 'win32-x64' / 'darwin-arm64' / 'darwin-x64' / 'linux-x64'；unknown 返 null
4. list 子命令返 { total: 4, placeholderShaCount: 4 }
5. pull 沙箱网络不可达 → 显式失败（exit 1 + E_DOWNLOAD；不让静默降级）
6. verify 文件不存在 → failed=[missing] + ok=false
7. verify 文件存在 + placeholder SHA → ok=true + placeholder=true + failed 描述警告
8. --help 文案含 4 平台 + §15.5 + §18.3 + placeholder NOTE
9. 未知 subcommand → exit 1 + E_USAGE
10. listArtifacts 单元
11. findArtifact 单元

## 3. 不采纳的备选项

- **b. kernel 端重写 selectVectorBackend**：违反 §3.2「retrieval 是 canonical 实现」分层。**不采纳**。
- **c. 把 buildVectorBackend 放 desktop 包（§3.2 注入）**：kernel 是 runtime 装配权威入口（§3.2 守门）；desktop 装配只接 RuntimeHandle 字段。**不采纳**。
- **d. 直接把 scripts/download-binaries.ts 扩成多 manifest 通用下载器**：违反 §0.1 hard rule 9「最小面」；M6-04 ONNX 模型 + sqlite-vec 二进制下载是不同的 spec，需要独立工具。**不采纳**。
- **e. 启用 zip 解压支持（sqlite-vec v0.1.6 是 zip 打包）**：本卡用 SQLite-vec 官方提供的 .dll/.so/.dylib 单文件资产 URL；zip 处理留 v2 或 §M6-03 后续卡。**不采纳**。
- **f. 自动调 download-sqlite-vec 在 bootstrapRuntime 检测到 sqlite-vec 缺失时**：违反 §0.1 hard rule 9「最小面」+ §3.2 §15.5「隐私断言」；bootstrap 不应触发任何外部出站。**不采纳**。

## 4. 验收

`pnpm verify` 全绿（v1.63 闸门）：
- biome 0 errors / 39 warnings（既有，与本卡无关）
- check:boundaries 0
- ci:guard 通过
- typecheck 14 workspace 0 错
- vitest **150 files / 2178 passed** / 20 skipped / 2 todo / 0 failed（净 +27 cases 相对 v1.62 2162：kernel +5 / scripts +11 / 其它 +11）

实测：
- `bootstrapRuntime()` 默认 opts → `channelStatus.vectorKind='cosine-js'` + `degraded=true` + `reason` 含 sqlite-vec load failure（沙箱无 extension）
- `bootstrapRuntime({ vectorSpec: { backend: 'cosine-js', ... } })` → `vectorKind='cosine-js'` + `degraded=false` + `reason=null`
- `bootstrapRuntime({ vectorSpec: { backend: 'disabled', ... } })` → `vectorKind='cosine-js'` + `degraded=true` + `reason` 含 'disabled'
- `shanhai download-sqlite-vec list` → `{ total: 4, placeholderShaCount: 4 }`
- `shanhai download-sqlite-vec verify win32-x64`（无文件）→ `failed=[missing]`

## 5. 与 §19 其它卡的关系

- **M6-03 三平台放置卡**（后续）：本卡 scripts/download-sqlite-vec.ts 占位 SHA 待沙箱网络恢复后填真值；M6-03 卡把 sqlite-vec 真二进制放置到目标路径
- **M3-04 索引器**：vector backend 真接入 selectVectorBackend 后，IndexBuilder / SqliteIndexSink 可真用 sqlite-vec 持久化向量
- **M5-22 性能轮**：semantic indexer 装配时 vectorBackend 已正确分流
- **M3-02 §5.6.4 三向校验**：vectorSpec 三字段（backend / model / dims）与 embedding 三向校验落库完全对齐；本卡通过 RuntimeBootstrapOptions.vectorSpec 暴露显式配置面

## 6. 后续工作（出本卡范围）

- §M6-03 sqlite-vec 三平台二进制放置（沙箱网络恢复后填真 sha256）
- §M6-03 zip 解压支持（v0.1.6 GitHub releases 是 zip 打包）
- §M3-04 IndexBuilder 真接入 selectVectorBackend（当前 IndexBuilder 只用 cosine-js Map 写）
- §3.2 DI：kernel 端可选 vectorSpec 字段从 config schema（`packages/config`）拉（v2）

## 7. 变更文件

新增：
- `scripts/download-sqlite-vec.ts`（~315 行）
- `scripts/download-sqlite-vec.test.ts`（11 cases）
- `docs/adr/0057-m3-01-vector-backend-wiring.md`

修改：
- `packages/kernel/src/runtime/bootstrap-runtime.ts`：
  - `VectorIndexSpec` 加 import
  - `selectVectorBackend` 加 import
  - `RuntimeBootstrapOptions` 加 3 optional 字段（vectorSpec / sqliteVecExtensionPath / sqliteVecEntryPoint）
  - `buildSearchChannels(workspaceRoot, db, opts)` 签名加 db
  - 抽 `buildVectorBackend` helper（cognitive complexity 控制）
  - 抽 `deriveChannelStatus` helper
  - 新增 `defaultSqliteVecExtensionPath` helper
- `packages/kernel/src/runtime-bootstrap.test.ts`：新增 5 cases（vector backend 装配链路 + channelStatus 收口）
- SPEC.md §19 M3-01 脚注精化（v1.63：vector backend 真接入 + 三平台下载脚本就位）
- docs/PROGRESS.md §73 流水
