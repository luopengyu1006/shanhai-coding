# ADR-0049 · M3-03 分块器接真 — tree-sitter 节点切分 + 行窗口降级 + token 上限强制二次切分

- **状态**：accepted
- **日期**：2026-10-12
- **关联**：[SPEC §5.6.6 / §8.4 / §19 M3-03](../SPEC.md) · [PROGRESS 当前状态快照 §4](../PROGRESS.md) · ADR-0005（multilingual-e5-small + 512 token 上限）/ ADR-0014（勾选口径）/ ADR-0018（不静默退化）/ ADR-0037（M3-04 语义索引器）/ ADR-0040（M5-06 SPEC 同步收口同型教训）

## 上下文

§19 M3-03 卡片在 `PROGRESS` 历史流水中早已记为「done」（早期 v1.x 阶段三件切块器接真），但 §19 SPEC 的 `[ ]` 勾选从未同步——属 QQ-0003 / ADR-0014 教训的第三次命中（与 M5-06 / M5-07 v1.48 / v1.49 同型）。

`packages/retrieval/src/chunker/chunker.ts` 的实际状态（v1.55 收口时实测）：

| 维度 | 现状 | 与 §19 M3-03 验收要求对照 |
|---|---|---|
| `splitByLineWindow(source, lang, { linesPerWindow, overlapLines })` | ✅ 已实现（§5.6.6 行窗降级 + 末尾换行无幻影空行 + 10 000 步 safety bound） | 「行窗口降级 + 重叠」满足 |
| `parseByTreeSitter(source, lang, parser)` + `splitBySyntaxNodes(source, lang, symbols)` | ✅ 已实现（按 `ParsedSymbol` 升序 + 间隙作为独立 block + parseOk=false 降级到 window） | 「tree-sitter 节点切分 + unknown 语言降级」满足 |
| `enforceTokenLimit(chunk, opts)` | ✅ 已实现（按 `prefix + maxInputTokens × charsPerToken` 阈值强制再切 + 累加 `truncatedInputs` + 单行超长兜底标 `truncated=true`） | 「**必须感知 `EmbeddingModelSpec.maxInputTokens`** + 超限强制二次切分而非交给模型静默截断」满足 |
| `chunkContent(source, parser, opts)` | ✅ 已实现（编排 tree-sitter 主路径 + window 降级 + token 上限守门） | 与 `IndexBuilder` 接入点（v1.33）已就位 |
| `ChunkStats` 字段（`truncatedInputs` 计数） | ✅ 已实现（`createChunkStats` + `recordChunk` 累计） | 「`embedding.truncated_input` 计数正确」满足 |
| 安全边界 | `linesPerWindow <= 0` / `overlapLines >= linesPerWindow` 抛 `ChunkingFailedError`；`enforceTokenLimit` 100 000 步 safety bound | §0.10 守门满足 |

测试覆盖（`packages/retrieval/src/chunker/chunker.test.ts`）：

- 36 / 36 passed（`pnpm --filter @shanhai/retrieval test src/chunker/chunker.test.ts` 实测）
- 覆盖行窗边界 / 重叠 / syntax 节点 / parseOk 降级 / unknown 语言 / token 上限守门 / truncatedInputs 计数 / 单行超长兜底

按 §0.5 DoD 第 1 条 `pnpm verify` 闸门（v1.55 全绿 / 142 files / 2053 passed / 5 skipped / 2 todo）已具备 SPEC 同步条件。

## 决策

按 ADR-0040 / ADR-0041（M5-06 / M5-07 SPEC 同步收口）的同型策略：

1. **§19 M3-03 `[ ]` → `[x]`** + 卡级 v1.56 注记（完整记录实现内容 + v1.55 收口实证）
2. **§20.2 登记 ADR-0049**（索引行）
3. **§21.4 追加 v1.56 变更行**（与现有 v1.48 / v1.49 / v1.54 同型「QQ-0003 教训文档债」）
4. **PROGRESS §67 流水登记**
5. **不动代码**（chunker.ts + test.ts 早已落地且 36 用例全绿；QQ-0003 同步纪律是双向的：SPEC 与 commit 不同步需要补勾选，不需要重写实现）

## 拒绝的备选

- **(a) 把 M3-03 与 M3-01 / M3-02 / M3-04 一起做"完整版"**：M3-01（sqlite-vec 三平台 prebuild）+ M3-02（真 ONNX 模型 sha）受沙箱网络阻断（PROGRESS §49 / ADR-0018 已记录），且语义检索召回质量（命中 `verifyCredentials`）需 M6-04 + M3-04 二者齐备后实证——M3-03 chunker 是**纯函数分块器**，与上述三件正交
- **(b) 在 IndexBuilder 装配链路里再加一层 §5.6.4 三向维度校验**：已在 v1.33 M3-04 收口，chunker 层不重复守门（chunkReason 已分 `syntax` / `window` / `truncated`，上游 QueryService 才决定是否启用）
- **(c) 把 `chunkContent` 切到异步流式 API**：M5-22 性能轮第二弹（IndexBuilder 增量 rebuild）的范围，本卡做窄

## 影响

- §19 M3-03 `[ ]` → `[x]`（首次勾选，v1.56）
- §19 卡片清单精确化：M3 系还差 **M3-01（sqlite-vec 三平台 prebuild）** + **M3-02（真 ONNX 模型 sha）** 两张
- §3.2 ALLOWED_DEPS：retrieval 内部依赖（contracts + tree-sitter parser），不新增跨包依赖
- §20.2 登记 ADR-0049
- §21.4 v1.56 变更行
- `pnpm verify` 全绿（v1.55 闸门不变 / 142 files / 2053 passed / 5 skipped / 2 todo）
- `pnpm --filter @shanhai/retrieval test src/chunker/chunker.test.ts` → 36 / 36 passed

## 验证

| 步骤 | 命令 | 预期 |
|---|---|---|
| 1 | `pnpm --filter @shanhai/retrieval test src/chunker/chunker.test.ts` | 36 / 36 passed |
| 2 | `pnpm verify` | 全绿（biome 0 / boundaries 0 / ci:guard ✓ / typecheck 14 workspace 0 / vitest 142 files 2053 passed / 5 skipped / 2 todo） |
| 3 | SPEC §19 M3-03 字面 | `[ ]` → `[x]` + v1.56 注记（与 v1.55 / v1.54 卡级注记同型） |
| 4 | SPEC §20.2 索引表 | 新增 M3-03 谱系行（与 v1.55 / v1.54 行同型） |
| 5 | SPEC §21.4 变更行 | 追加 v1.56 行 |
| 6 | `git diff SPEC.md docs/adr/0049-m3-03-chunker.md` | 仅文档 + 新 ADR；源码零变更 |

---

**下一步候选（按 SPEC §19 自然顺序）**：

1. **M3-02 / M3-01 同样做文档债收口**（如果代码确实已就位）—— 但 M3-01 沙箱缺 sqlite-vec prebuild 资源、M3-02 缺真模型 sha，**不适用本文档债收口**，需用户提供网络或资源
2. **M3-04 检索质量压测**（M3-04 已勾选，但 §19 验收「10 万 chunk 性能」未压；M5-22 性能轮第二弹范围）
3. **§4 stub #2（CLI runtime skeleton 收口）** —— 把 `shanhai session / task` 全部从 skeleton 推到 SPEC §17.1 完整形态
