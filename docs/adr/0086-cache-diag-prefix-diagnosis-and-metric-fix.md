# ADR-0086 — 缓存前缀诊断插桩 +「前缀命中率」口径修正

- 状态：已采纳（Accepted）
- 日期：2026-11-03
- 决策者：Runtime Team
- 关联：ADR-0033（cache 前缀改造）、ADR-0085（工具目录留在稳定段的隐患）
- 标签：cache-diag / prefix-cache / observability

## 1. 问题陈述

用户反馈：桌面端「逐轮命中」面板显示的**覆盖率**与**前缀命中率**在「新会话第一轮」极低
（覆盖 1.8% · 前缀 6.7%），新开一个会话输入「哈哈哈」也是同样结果，怀疑是配置或代码 bug。

实测数据（`C:\Users\69551\AppData\Roaming\@shanhai\desktop\shanhai.db`，MiniMax-M3）：

```
#4028  prompt=10367 cached=183   cacheable=2743 → 覆盖 1.8%  前缀 6.7%   ← 你好会话第 1 次
#4029  prompt=13389 cached=182   cacheable=2743 → 覆盖 1.4%  前缀 6.6%
#4030  prompt=13551 cached=13321 cacheable=2743 → 覆盖 98.3% 前缀 485%
#4034  prompt=84030 cached=181                     ← 断链
#4035  prompt=87796 cached=83739                   ← 命中 ≈ 上一条的 prompt
#4046  prompt=105990 cached=105248                 ← 99.3%
#4047  prompt=107039 cached=128                    ← 断链（掉到 0.1%）
#4048  prompt=108360 cached=106880                 ← 命中 ≈ 上一条的 prompt
```

## 2. 三个关键发现

### 2.1 provider 缓存的是「整个请求前缀」，按内容匹配

`cached(N+1) ≈ prompt(N)` 在上表**无一例外**（4035 的 83739 ≈ 4034 的 84030；4048 的 106880 ≈ 4047 的 107039 …）。

即 provider 做的是 OpenAI 式**自动前缀缓存**：缓存单元 = 整个请求
（`tools` + `system` + `history` + 当前消息），匹配依据是**内容**而非我们设置的 `prompt_cache_key`。

**推论**：P3「cacheKey 去 sessionId」在 MiniMax 上对命中率**零贡献**（`prompt_cache_key` 是 OpenAI 的归组语义，
兼容端按内容前缀匹配）。新会话第一轮低命中是**物理必然**：该请求在「本会话特有的 history / user 消息」处
与任何已缓存条目分叉，只能命中公共开头（实测 ~180 token）。

### 2.2 「前缀命中率」这个指标本身是错的

`prefixHitRatio = cached / cacheable`：

- `cacheable` = 我们自设的「稳定 system 段」（实测 2743 token）；
- `cached` = provider 命中的**整个请求前缀**（可达 10 万 token）。

两者不是同一个缓存单元 → 比值可以 > 1（实测 **485% / 490% / 511%**），UI 只能截断成 100% 显示，
**掩盖了真相**。该指标已删除。

### 2.3 真正的问题：断链点远在稳定段内部

所有断链的 `cached` 都只剩 **128~183 token**（远小于 2743 的稳定段），
说明请求**最开头**的一段内容就变了 —— 而稳定段内部最靠前的两段是：

| 段 | 内容 | 是否稳定 |
|---|---|---|
| `system.core` | 静态模板（454 字符） | ✅ 恒定 |
| `system.capabilities` | **工具目录**（按 stage / select() 预算 / MCP 连断会变） | ⚠️ 会抖 |

ADR-0085 已明确预警「工具集合变化会让整个 history 缓存作废」，当时把
`tool_selection_guide` / `workflow` 移出了前缀，但**工具目录本身仍留在前缀内**。
一次抖动 = 8 万 token 的 history 缓存清零（#4046 99.3% → #4047 0.1%）。

## 3. 决策

### D1：新增缓存前缀诊断插桩（`§Cache-diag / P4`）

新增 `packages/kernel/src/orchestrator/cache-diag.ts`，每次 LLM 请求落一条 JSON：

```json
{"t":"2026-11-03T11:36:33.412Z","sid":"s-...","run":"run_...","model":"MiniMax-M3",
 "prompt":84030,"cached":181,"cacheable":2743,"cov":0.0022,
 "sections":{"core":"ab12cd34","capabilities":"ef56gh78","project":"11223344","session_stable":"55667788"},
 "tools":"99aabbcc","toolsCount":38,"stableMessages":4,"prefix":"ddeeff00",
 "changed":["capabilities","tools[]"]}
```

- `sections`：每个 `system.*` 段的 sha256 前 8 位；
- `tools`：`body.tools` 的 schema hash（tools 在 provider 缓存前缀里，但不在我们的 messages 里）；
- `changed`：**与上一次请求相比变了哪些段**（跨会话可比）→ 断链那一轮直接定位到具体段。

落盘路径：`runtime bootstrap` 默认设 `SHANHAI_CACHE_DIAG_FILE=<dataDir>/cache-diag.log`
（dev = `<repo>/.shanhai-dev/`，打包版 = `%APPDATA%\@shanhai\desktop\`）。

开关：

| env | 效果 |
|---|---|
| `SHANHAI_CACHE_DIAG=0` | 完全关闭（不写文件、不打 console） |
| `SHANHAI_CACHE_DIAG=1` | 额外打 console（默认静默，避免刷屏） |
| `SHANHAI_CACHE_DIAG_FILE=<path>` | 自定义落盘路径（默认 `<dataDir>/cache-diag.log`） |

诊断失败不影响主流程（写文件全 try/catch）。

### D2：删除 `prefixHitRatio`，改为「复用上轮 + 断链」

`SessionCacheHitRequestPointView` / `SessionCacheHitRequestRow`：

- 删除 `prefixHitRatio`；
- 新增 `prevPromptTokens: number | null`（上一条请求的 prompt，null = 本会话第 1 条）；
- 新增 `isChainBreak: boolean`（`cached < prevPrompt × 20%` → 前缀在**早期**就分叉了）。

UI（仪表盘「逐轮命中」）改为：

```
#3 · 冷启动    覆盖 1.8% · —
#4             覆盖 95.4% · 复用上轮 99.6%
#5             覆盖 0.2% · ⚠ 断链
```

## 4. 影响面

| 文件 | 变更 |
|---|---|
| `packages/kernel/src/orchestrator/cache-diag.ts` | 新增（诊断模块） |
| `packages/kernel/src/orchestrator/cache-diag.test.ts` | 新增（5 例） |
| `packages/kernel/src/orchestrator/orchestrator.ts` | 采集快照 + 落诊断行 |
| `packages/kernel/src/runtime/bootstrap-runtime.ts` | 默认设置诊断日志路径 |
| `packages/storage/src/repos/usage-repository.ts` | 删 `prefixHitRatio`，加 `prevPromptTokens` / `isChainBreak` |
| `packages/contracts/src/types/ipc.ts` | 同上（IPC 视图） |
| `packages/desktop/src/ipc/ipc-router.ts` | 透传新字段 |
| `apps/renderer/**` | 类型 + 展示文案 |

迁移：无（`cacheable_tokens` 列保留，只是不再参与「前缀命中率」计算）。

## 5. 后续（待插桩数据确认后决策）

1. 若 `changed` 显示断链轮次里 `capabilities` 变了 → 把工具目录移出 cache 前缀，
   或保证其逐字节稳定（stage 无关 + 预算裁剪不进目录）。
2. 若 `changed` 显示 `tools[]` 变了 → 说明 provider 缓存前缀包含 tools schema，
   需把工具集固定，或在工具集变化时接受一次断链。
3. 结论落地后，应在 ADR-0085 里补一句「工具目录在稳定段内」的显式约束。
