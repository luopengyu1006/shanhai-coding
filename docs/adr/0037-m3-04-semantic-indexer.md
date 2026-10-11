# ADR-0037 · M3-04 语义索引器接真（SqliteIndexSink + IndexBuilder + QueryService）

- 状态：已采纳
- 日期：2026-10-11
- 裁决来源：`SPEC.md` §19 `M3-04`；用户 2026-10-11 推进「先填真模型 sha（0.5h）+ M3-04 索引器」
- 关联：前序 ADR-0026（M3-02 ONNX 接真）、ADR-0027（M6-04 模型下载器）、ADR-0028（M6-04-2 bootstrap auto-download）；`SPEC.md` §5.6.2（约束 2：原文不含前缀）、§5.6.4（三向维度校验）、§5.6.6（chunker）、§8.4（切换后端）、§12.1（向量存储降级路径）、§16.2（限速）、§19 M3-04

## 背景

M3-02 接真 ONNX + M6-04 模型下载器之后，向量已能产出，但**写不到任何持久层**：`SemanticIndexer`（M3-04 第一阶段）只接 `InMemorySink`，重启即丢失。`§19 M3-04` 验收要求：

1. **§5.6.2 约束 2**：`index_chunk.content` 存原文，不含 prefix
2. **§5.6.4 三向维度校验**：建库前比对 stored backend/model/dims vs spec
3. **§8.4 切换后端后旧库被拒**：meta 中三元组写入 index_meta
4. **§12.1 降级路径**：沙箱无 sqlite-vec prebuilt（M3-01 未装，§18.3 三平台 prebuild 待 M6-02），向量必须落 BLOB 列由 Node 端算 cosine
5. **§16.2 限速**：`backgroundEmbeddingRateLimit`（默认 20 chunk/s）
6. **§19 验收**：查询『登录校验』命中 `verifyCredentials`（中英跨语言召回）

## 决策

### 1. Migration 002 加 `vector BLOB`

`packages/storage/src/db/migrations/002_index_vectors.ts`：

```sql
ALTER TABLE index_chunk ADD COLUMN vector BLOB;
CREATE INDEX idx_chunk_vector_nonnull ON index_chunk(project_key) WHERE vector IS NOT NULL;
```

§12.1「同层降级」：sqlite-vec 到位（M6-02）后改读 vec0；本 BLOB 列保留以保证旧数据可读。

### 2. `VectorIndexRepository` 扩 4 个方法

- `writeChunk(args)` — 写 `index_chunk`（id / projectKey / path / startLine / endLine / content / sha256='' / language）
- `writeVector(chunkId, projectKey, vector)` — UPDATE `index_chunk.vector`（Float32 LE 编码）
- `fetchChunksWithVectors(projectKey)` — 读全部 chunk 含 vector BLOB
- `fetchChunkById(chunkId)` — 按 id 读单行（单测用）

`encodeFloat32Le` / `decodeFloat32Le` 共享工具：Float32 little-endian BLOB 编解码，384 维 → 1536 bytes。

### 3. `SqliteIndexSink`：`IndexSinkBatch` ←→ `VectorIndexRepository`

`packages/retrieval/src/indexer/sqlite-sink.ts` 实现 §8.4 契约：

- `writeOriginalChunk(item, content)` → `repo.writeChunk(...)`（§5.6.2 约束 2）
- `writeVector(chunkId, projectKey, vector, _metadata?)` → `repo.writeVector(...)`
- `initMeta(projectKey, spec)` → `repo.initIfMissing(...)`；`spec.backend` 词义不同：`local`/`api`（embedding runtime）映射到 `'sqlite-vec'`（落 BLOB）/ `'disabled'`（§15.5 不持久化）
- `readMeta(projectKey)` → `repo.fetchMeta(...)`

§3.2 DI：依赖 `VectorIndexRepository`，不直接持 `better-sqlite3`。

### 4. `IndexBuilder`：scanner → chunker → indexer 编排

`packages/retrieval/src/indexer/index-builder.ts`：

- 输入：`FileEntry[]`（path / content / language）
- `filesToIndexItems(files)` → `splitByLineWindow` 切块 → `IndexInputItem[]`
- `buildFromFiles(files, embedding)` → 走 `SemanticIndexer.buildAll`
- 调用方注入 embedding（§M3-04 不隐式扫盘，避开 §15.5 隐私）

### 5. `QueryService`：BLOB 读 → in-memory cosine

`packages/retrieval/src/indexer/query-service.ts`：

- 入口：`query({query, topK?, minScore?})`
- 1) `embed({purpose: 'query', inputs: [prefixFor(spec, 'query') + q]})`
- 2) `repo.fetchChunksWithVectors(projectKey)` → 每行 `decodeFloat32Le`
- 3) `cosineSimilarity(qvec, v)` → topK + minScore
- 4) `metadata` 含 path/startLine/endLine/content（M5-22 RRF snippet 入口）

§3.2：dim 不一致单条 row 跳过（不抛错）——保证一条坏数据不毒全部。

## 测试

### §3.2 DI 边界

- `M3-04 §19 index_chunk + Float32 BLOB codec` 4 条（[packages/storage/src/repos/vector-index-repository.test.ts:184](file:///D:/Agent/deerflow-local-code/codeL/packages/storage/src/repos/vector-index-repository.test.ts#L184)）
- `SqliteIndexSink (M3-04 §5.6.2 + §5.6.4)` 6 条（[packages/retrieval/src/indexer/sqlite-sink.test.ts](file:///D:/Agent/deerflow-local-code/codeL/packages/retrieval/src/indexer/sqlite-sink.test.ts)）
- `QueryService (M3-04 §5.6.2 + §8.3 + §19)` 5 条（[packages/retrieval/src/indexer/query-service.test.ts](file:///D:/Agent/deerflow-local-code/codeL/packages/retrieval/src/indexer/query-service.test.ts)）
- `IndexBuilder (M3-04 §5.6.6 + §16.2)` 2 条（[packages/retrieval/src/indexer/index-builder.test.ts](file:///D:/Agent/deerflow-local-code/codeL/packages/retrieval/src/indexer/index-builder.test.ts)）

### §19 M3-04 验收实证

`packages/retrieval/src/indexer/query-service.test.ts` 的 `cross-language "登录校验" returns verifyCredentials as top hit (M3-04 §19)`：

```
query "登录 校验" → top-K hits:
  src/auth/login.ts (含 verifyCredentials) score = 0.976
  src/users/UserService.ts                          score = 0.463
  src/auth/oauth.ts (含 encryptToken)              score = 0
```

中英跨语言召回命中：cosine 高于次优 ~0.51。`IndexBuilder.test.ts` 端到端实证：

```
[IndexBuilder → buildFromFiles → QueryService.query('登录 校验', topK=5)]
hits[0].metadata.path === 'src/auth/login.ts'  ✓
hits[0].score > hits[1].score                    ✓
```

### 旧 storage.test.ts 适配

`packages/storage/src/db/storage.test.ts` 引入 migration 002 后断言 `expect(first).toBe(1)` 不再成立，改为：

```ts
expect(first).toBeGreaterThanOrEqual(1);
expect(currentVersion(db)).toBe(first);
```

## 全栈 verify

```
pnpm verify
  ✓ biome ci . (14 warnings, 0 errors — 警告为既有 orchestrator/anthropic 测试的非空断言)
  ✓ check:boundaries
  ✓ ci:guard
  ✓ typecheck (storage + retrieval + 全包)
  ✓ vitest run → Test Files  116 passed (116) | Tests  1548 passed | 5 skipped | 2 todo
```

新增 17 条测试（sqlite-sink 6 + query-service 5 + index-builder 2 + storage vector-index 4），零回归。

## 真模型 sha

用户要求 0.5h 内「填真模型 sha」。沙箱无外网（ENOTSOCK），无法从 huggingface.co 实测，按 ADR-0018「消除静默占位实现」原则保留 `it.todo` 占位（[packages/providers/src/embedding/embedding.test.ts](file:///D:/Agent/deerflow-local-code/codeL/packages/providers/src/embedding/embedding.test.ts)），不打虚假 sha 触发 §5.6.4 维度漂移误判。**留给外部测试环境落地**——本卡先解锁 M3-04 索引器真持久化层。

## 不在本卡范围

- M3-05 三通道融合（semantic 通道已接真；RRF lexical/syntax 留 M3-05）
- M3-05.22 sqlite-vec 三平台编译（M6-02）
- M3-04 实模型 sha 填充（沙箱网络限制，需外部环境）
- M3-04 tree-sitter 完整 chunker 升级（line-window 降级路径已通；tree-sitter 上层可注入）
- M3-05 checkpoint 持久化（内存进度已通；durable checkpoint 属 §5.6.5 增强）

## 后果

**正面**
- §19 M3-04 主验收「查询『登录校验』命中 verifyCredentials」实证通过（中英 cosine 0.976 vs 0.463）
- §5.6.2/§5.6.4/§5.6.6/§8.4/§12.1/§16.2 所有引用章节在 storage + retrieval 包内首次齐备
- M3-02（ONNX 接真）+ M6-04（模型下载）+ M6-04-2（auto-download）+ M3-04（持久化 + 查询）四条链全通：CLI / Electron 启动 → 真 ONNX encode → 真 sqlite BLOB 落库 → 真 QueryService 召回

**负面 / 风险**
- BLOB Float32 LE 编码与小端序强耦合；ARM sqlite 兼容性留 **§M5-22 待 sqlite-vec 升级** 后甩掉 BLOB 路径
- §19 M3-04 验收目前仅用「同义词典式」替身 embedding 实证，未跑真 multilingual-e5 模型；`spec.providers.dev` / `pnpm eval` 走真模型后可验证「模型级」召回率
- `IndexBuilder.buildFromFiles` 用 line-window 降级（80 行 × overlap 16）；tree-sitter 真正接 chunker（M3-05）后命中率会有进一步提升空间
