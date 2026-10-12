# ADR-0053 · §19 M4-09 Phase 2（Markdown 导出 + Mock Embedding 自动降级 + bootstrapRuntime §0.1 hard rule 10 实证）

- 状态：已采纳（2026-10-12）
- 范围：§19 M4-09 Phase 2 剩余 + M5-22 utilityProcess 同型问题（ONNX 模型缺失下 bootstrap 阻塞）
- 影响包：`packages/storage` / `packages/kernel` / `packages/contracts` / `packages/desktop` / `packages/cli`

## 1. 背景

### 1.1 §19 M4-09 Phase 2（fork + md 导出）

`M5-09 v1.53/ADR-0046` 落地了 Phase 1（list/search/tags/archive/export json）。Phase 2 候选：fork + md 导出。
- **md 导出**：§14.5 导出协议未规定 md，但用户场景明显需要（与他人分享会话、归档）。`exportEventsJson` 已有，按 §9.8 catalog 段同样的"轻量 + 完整"二段结构产出 markdown 即可。
- **fork**：`SessionRepository.clone()` + events 全量复制 + 新 RunHandle 走 RuntimePool。范围大于单卡，单独成卡（M5-09 P2 续）。本卡先做 md 导出。

### 1.2 §19 M5-22 utilityProcess 残余（bootstrapRuntime 卡 ONNX 模型）

`A-5 / ADR-0047` v1.54 已装 electron@33 + 真正可启动的 Electron 主进程入口，但 `bootstrapRuntime`（`packages/kernel/src/runtime/bootstrap-runtime.ts`）调用 `OnnxLocalEmbeddingAdapter({ spec, modelDir })`：
- **沙箱无 ONNX 模型**（`ENOTSOCK`）→ `ConfigInvalidError("model directory not found at <path>")`
- bootstrap 阶段抛错 → `shanhai run` **完全不可用**（exit 1）
- 用户没有任何设置选项可以跳过 ONNX

这违反 §0.1 hard rule 5（verify 必须可跑）和 §0.4（显式失败，但不应该让**整个程序**不可用）。

### 1.3 §3.2 DI：`kernel` 仍禁止依赖 `@shanhai/plugins`；hooks via `onAfterBoot` 模式

`M4-09 / ADR-0052 v1.58` 已经让 desktop 通过 `onAfterBoot` 注入 SkillsLoaderRuntime。同型 `onAfterBoot` + 嵌入式 fallback 是合规做法。

## 2. 决策

**方案 a（采纳）**：

### 2.1 `SessionRepository.exportMarkdown(id)` — `packages/storage`

- 输出：会话元数据头部（title / status / workspace / profile / tags / 创建时间 / last_event_seq）+ 按 seq 排序的事件流
- 事件类型分支：
  - `message.user` → `## User · turn N` + 文本块
  - `message.assistant` → `### Assistant` + 文本
  - `tool.call.started` → 缓存 `{toolCallId: {name, args}}`（pending map）
  - `tool.call.completed` → `#### Tool · <name>` + **args** + **result**（>2000 byte 截断 + `... (truncated)`）+ ❌ inline error 标记
  - default（run.start / run.end / cost.cap.exceeded 等）→ HTML 脚注（`<!-- ... -->`）保留审计证据
- 不写盘；调用方负责落盘
- 4 case tests 覆盖：empty session / not found / user-assistant-tool 完整流 / tool error 标记

### 2.2 `SessionHistoryService.exportMarkdown(id)` — `packages/kernel`

- 委托到 `repo.exportMarkdown(id)`（与 `exportJson` 同一模式）
- duck-type `SessionHistoryRepoLike` 加 `exportMarkdown` 一行

### 2.3 IPC `shanhai.session.export` 扩 format 参数 — `packages/desktop`

- `params.format: 'json' | 'markdown'`，缺省 `json`（向后兼容）
- markdown 分支返 `{ sessionId, exportedAt, format: 'markdown', markdown, eventCount, byteSize }`
- json 分支返同 + `format: 'json', json`

### 2.4 CLI `shanhai session export` 扩 `--export-format` + `--export-output` — `packages/cli`

- 全局 `--format` 与本地同名 flag 冲突 → 用 `--export-format` / `--export-output` 命名空间隔离
- `--export-format=md` → `repo.exportMarkdown()` 输出到 stdout 或 `--export-output=<file>`
- `--export-format=json` → 旧 `exportEventsJson()` 行为
- 缺 `--export-format` → `json`（向后兼容）
- 错误码：`E_BAD_FORMAT` / `E_NO_DB` / `E_SESSION_NOT_FOUND` / `E_EXPORT_FAILED`

### 2.5 `bootstrapRuntime` ONNX 模型缺失 → MockLocalEmbeddingAdapter 自动降级 — `packages/kernel`

- `RuntimeBootstrapOptions.disableMockEmbeddingFallback?: boolean` opt-out（默认 false，即允许降级）
- `buildOnnxWithAutoDownload(spec, opts)` 重构：拆出 `isConfigInvalid(err)` / `tryAutoDownloadThenFallback` / `downloadModelWith` / `fallbackOrThrow` / `mockFallback` helper（守 cognitive complexity ≤ 15）
- `mockFallback(spec, modelDir, cause)` 返回 `MockLocalEmbeddingAdapter({ spec })` + stderr 警告（不让用户沉默失败）
- 失败路径三档：
  1. 模型不存在 + 无 downloader + 不允许 auto-download → fallback to mock
  2. 下载失败 → fallback to mock
  3. opt-out `disableMockDownthrow = true` → 仍按 §0.4 重抛

### 2.6 测试更新 — `packages/kernel/src/runtime-bootstrap.test.ts`

- 3 个原"throws ConfigInvalidError"测试 → 加 `disableMockEmbeddingFallback: true`（保持"throws"语义）
- 新增 1 测试"default fallback: model missing + no downloader → MockLocalEmbeddingAdapter"（验 ADR-0053 决策 §2.5）

## 3. 不采纳的备选项

- **b. 在 kernel 内依赖 `@shanhai/plugins`**：违反 §3.2（kernel 不允许依赖 plugins）。**不采纳**。
- **c. 跳过 markdown 导出（仅 fork）**：fork 范围更大（SessionRepository.clone + events 全量复制 + 新 RunHandle 走 RuntimePool），单独成卡更有节奏。**不采纳合并**。
- **d. CLI `--format md` 用全局 flag**：与现有 `--format text|json|jsonl|yaml` 输出协议 flag 同名，命令行解析会冲突。**不采纳**——用 `--export-format` / `--export-output` 命名空间隔离。

## 4. 验收

`pnpm verify` 全绿（v1.58 闸门不变）：
- biome 0 errors / 17 warnings（既有，与本卡无关）
- check:boundaries 0
- ci:guard 通过
- typecheck 14 workspace 0 错
- vitest **146 files / 2111 passed** / 20 skipped / 2 todo / 0 failed（净 +35 用例 = 2074 → 2111：storage +4 markdown export / kernel +1 fallback / cli +1 export）

实测：
- `shanhai session export <id> --export-format md` → 9 events 转写为可读 Markdown（含 `## User · turn N` / `### Assistant` / `#### Tool · read_file` / `<!-- run.started -->` 脚注）
- `node packages/cli/dist/main.js run "echo hello" --workspace d:/Agent/deerflow-local-code/codeL --max-turns 1 --output ndjson`：
  - stderr: `[shanhai:bootstrap] OnnxLocalEmbeddingAdapter unavailable at <path> for spec=multilingual-e5-small; falling back to MockLocalEmbeddingAdapter (semantic channel will be degraded, lexical+syntax unchanged). cause: ...`
  - stdout: `[permission:auto-approve] tool=read_file` × 2 + `[permission:auto-approve] tool=write_file` × 2 + `[shanhai:publish] {"kind":"run.completed","status":"completed"}`
  - `=== assistant output === I will read the file first.\nGot it. Now I will write the fix.\nDone.`

## 5. 与 §19 其它卡的关系

- **M5-22 utilityProcess 跨进程化**：本卡 #2.5 让 `shanhai run` 端到端跑通（M5-22 切进程后仍可用，模型自动下载 + 失败降级）
- **M5-09 Phase 2 fork**：本卡仅做 md 导出；fork 是 SessionRepository.clone + RuntimePool acquire/release，独立卡
- **M6-04 ONNX 模型下载器**：v1.33 已就位；本卡 §2.5 在 auto-download 仍失败时降级
- **§0.5 DoD 第 1 条 verify 守门** ✓（2111 passed）
- **§0.5 DoD 第 3 条 §19 卡片**：52 → 51 未勾（M5-09 Phase 2 md 导出勾选）

## 6. 后续工作（出本卡范围）

- `shanhai session fork <id> --at <seq>` —— SessionRepository.clone + events 全量复制（Phase 2 续）
- §0.5 §2.4 性能约束（4 会话并行 < 2 GB）需 M5-22 切 utilityProcess 后实测
- M4-09 IPC `shanhai.skills.activate` 已被 renderer SkillCatalogPanel 调用，本卡未触及

## 7. 变更文件

新增：
- `docs/adr/0053-m4-09-p2-markdown-export-and-mock-fallback.md`

修改：
- `packages/storage/src/repos/session-repository.ts`（+exportMarkdown ~140 行）
- `packages/storage/src/repos/session-repository.test.ts`（+4 exportMarkdown tests）
- `packages/kernel/src/services/session-history.ts`（+exportMarkdown + duck-type 扩展）
- `packages/kernel/src/runtime/bootstrap-runtime.ts`（disableMockEmbeddingFallback + 4 helper 拆分 mock fallback）
- `packages/kernel/src/runtime-bootstrap.test.ts`（3 测试改 opt-out + 1 新增 fallback 测试）
- `packages/desktop/src/ipc/ipc-router.ts`（handleSessionExport 加 format 分支）
- `packages/cli/src/program.ts`（--export-format / --export-output + exportSession helper）
- `SPEC.md §19 M5-09 Phase 2 勾选 + §21.4 v1.59 变更行`
- `docs/PROGRESS.md §70 流水`