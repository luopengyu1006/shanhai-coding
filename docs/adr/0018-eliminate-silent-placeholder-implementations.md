# ADR-0018 · 两处「静默假实现」处置：立即接真 + 占位改抛错 + 负向退化断言红线（QQ-0006 裁决）

- 状态：已采纳
- 日期：2026-09-27
- 关联：`SPEC.md` §5.6 / §8.1 / §15.5 / §19（`M0-14`/`M2-13`/`M3-02`/`M3-05`）/ §21.3、`docs/QUESTIONS.md` QQ-0006、ADR-0005（本地 embedding）、ADR-0014（stub 脚注口径）

## 背景

审计（`AUDIT-01`，PROGRESS 快照 §4）发现两处被记为 done 的能力实为占位，且**占位方式静默产出错误结果**（比抛错更危险）：

1. **`ApiEmbeddingAdapter.embed()` 恒返回常量向量**（全 `1/√dims`）——即使调用方注入了 `fetchImpl` 也不发请求。后果：所有向量两两余弦相似度恒为 1，语义检索返回「看似合理但完全无关」的结果且零报错；文件头注释声称「未传 fetch 则抛 unimplemented」，与实现不符。
2. **`NOOP_RG_ADAPTER_FACTORY.search()` 是空 generator**，`version()` 返回 `'0.0.0-placeholder'`，`locateRipgrep()` 只做路径探测从不 spawn。后果：`retrieval_search` 的 lexical 通道恒 0 命中，三通道融合实际只剩 syntax 一路；`RgLocation.source` 的 `'fallback'` 枚举与 `minSupportedVersion` 选项均为死代码。

两者分别使 §21.3 发布红线（`embedding.prefix_violation`、向量维度三向校验）与 `M0-14` 验收（「三平台可执行」）形同虚设。

## 备选项

| 方案 | 评估 |
|---|---|
| (a) 现在就接真 | `RgAdapter` 纯 `child_process`、零新依赖，lexical 通道是检索基座；`ApiEmbeddingAdapter` 的真实 HTTP 与 `OpenAiCompatibleProvider.embed()`（`/v1/embeddings`）同构，模式已验证。local ONNX 通道仍需 `onnxruntime-node` + 模型下载器，按原计划留 `M6-04` |
| (a') 排期到 M6-03/M6-04 + 回退勾选 | 风险窗口太长：静默假结果会在 Eval 与日常使用中持续产出不可信数据 |
| (b) 占位改显式抛错 / degraded 标记 | 未接真前的最小诚实化；§0.4「不得吞异常」的直接要求 |
| (c) 负向断言测试 + 写入 §21.3 | 把「不允许退化回占位」固化为可执行契约而非文档承诺（§15.5 隐私断言的同款手法） |

## 决策

人类裁决（2026-09-27）：**(a) + (b) + (c) 全部采纳**。

1. **接真（本 ADR 同批落地）**：
   - `RgAdapter`：真实 `spawn`（无 shell、直连二进制路径）+ `rg --json` NDJSON 流式解析（`StringDecoder` 增量解码、跨 chunk 残行拼接、`bytes` base64 形态支持）+ 字节偏移→字符列号换算（中文行不错位）+ 退出码语义（0=有命中 / 1=无命中正常 / ≥2 抛错携 stderr）+ `maxResults` 达上限 kill 提前终止 + `rg --version` 真实探测与 `minSupportedVersion` 裁决 + `locateRipgrep` 三层定位（env → well-known → **PATH 扫描**，激活 `'fallback'` 枚举）。`NOOP_RG_ADAPTER_FACTORY` **删除**，以 `RG_ADAPTER_FACTORY` 取代——占位工厂从模块面上消失，杜绝误用。
   - `ApiEmbeddingAdapter`：真实 `POST {baseUrl}/v1/embeddings`（`model`/`input`/可选 `dimensions`；`content-type` + `Bearer` 认证头）+ 响应校验（`data` 长度、`index` 排序保序、非有限数拒绝）+ **维度不匹配抛 `EmbeddingDimMismatchError`，严禁零填充/截断**（§5.6.4 四类禁止行为）+ `spec.normalize` 时编码侧 L2 归一化（§5.6.3）+ `maxBatch=100` 串行分批保序 + HTTP 状态映射（401/403→auth、429→rate-limited、4xx→bad-request、5xx/网络异常→unavailable，§0.4 错误分类）。`placeholderVector()` **删除**。
   - **local ONNX 通道维持原计划留 `M6-04`**（`MockLocalEmbeddingAdapter` 是 §5.8 意义上的合法测试基建，不属本条「假实现」——它有确定性 hash 语义且不冒充真实能力）。
2. **护栏 (b)**：`ApiEmbeddingAdapter` 在缺 transport（`baseUrl`/`fetchImpl`）时抛 `ConfigInvalidError`（`E_CONFIG_INVALID`，`retryable=false`——装配错误重试无意义），**刻意不默认接 undici**：无注入即显式失败，杜绝静默降级。`RgAdapter` 侧 spawn 失败抛 `E_RG_NOT_FOUND`（携 errno 与 cause）、版本探测不到 `ripgrep x.y.z` 行即拒绝把其他二进制当 rg。
3. **红线 (c)**：providers 测试新增三条负向断言（占位回归即失败）：① 无 transport 必须抛 `ShanhaiError` 且不得有返回值；② 不同输入的输出向量两两余弦相似度必须 < 1−1e-9；③ 输出不得等于 `fill(1/√dims)` 常量形态。retrieval 测试断言模块不再导出任何 `NOOP*` 工厂、`version()` 不再是占位串。**§21.3 新增发布红线**：「embedding 退化向量负向断言失败 → 立即阻断」。

## 后果

- 正面：两处「静默假结果」源头删除（不是包一层，是物理移除占位路径）；lexical 通道与 API 语义通道成为真实能力；红线测试把回归防线固化为可执行契约；`M2-13` 的「（部分）」脚注随之移除（lexical 通道接真），`E_RG_VERSION_INCOMPATIBLE` 死码激活（补上一直缺失的 `RgVersionIncompatibleError` 类）。
- 负面 / 边界：`M0-14` 脚注**保留**——「下载并放置 ripgrep 二进制（三平台）」仍未完成（`resources/bin` 不存在，本轮网络不可达无法验证 `download-binaries.ts` 三平台产物），当前真实可用依赖 env/well-known/PATH 定位；`M3-02`/`M3-05` 脚注**保留**——local ONNX 通道（断网可用的默认路径）仍待 `M6-04`，API 通道的生产装配（config → transport 注入）属 runtime bootstrap（`M1-21`/`M5-*`）范围；M3 验收「语义检索命中同义实现」保持未勾选，需接真后端端到端实测后再勾。
- 约束：任何未来的 embedding 后端实现（含 ONNX）必须通过红线 ②③（退化向量检测）才可声称接真；`RG_ADAPTER_FACTORY` 进 runtime 装配时，`grep` 工具与 `retrieval_search` lexical 通道必须共用同一定位结果（避免二次探测漂移）。
