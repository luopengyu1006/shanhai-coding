# ADR-0050 · M5-20 隐私断言测试接真 — §15.5 六项 §0.5 阻断守门

- **状态**：accepted
- **日期**：2026-10-12
- **关联**：[SPEC §15.5 / §19 M5-20 / §21.3 发布红线](../SPEC.md) · [PROGRESS 当前状态快照 §4](../PROGRESS.md) · ADR-0005（multilingual-e5-small + 前缀规范）/ ADR-0014（勾选口径）/ ADR-0018（不静默退化）/ ADR-0026（M3-02 ONNX 真接）/ ADR-0027（M6-04 模型下载器）/ ADR-0028（M6-04-2 bootstrap auto-download）/ ADR-0049（M3-03 SPEC 同步收口同型教训）

## 上下文

§19 M5-20 卡片自 2026-10-11 v1.32 落地 commit `9e468ba feat(telemetry): §19 M5-20 隐私断言测试` 以来**六项 §15.5 自动化守门**全部实装并跑通（`packages/telemetry/src/__tests__/no-egress.test.ts` 12 / 12 passed 实测），但 §19 SPEC 的 `[ ]` 勾选从未同步——属 QQ-0003 / ADR-0014 教训的第四次命中（与 M5-06 / M5-07 v1.48 / v1.49 + M3-03 v1.56 同型）。

`packages/telemetry/src/__tests__/no-egress.test.ts` 的实际状态（v1.55 收口时实测）：

| §15.5 条目 | 描述 | describe 块 | 用例数 | 关键守门 |
|---|---|---|---|---|
| 第 1 条 | 出站白名单 | `§15.5 第 1 条：出站白名单` | 2 | `installFetchSpy` 拦截 fetch → 所有 host 必须 ∈ 用户配置白名单（`api.openai.com` 之类可配置 + `127.0.0.1` / `localhost` / 显式登记的 `huggingface.co`）；非白名单 `facebook.com` 应被识别 |
| 第 2 条 | 无硬编码第三方域名 | `§15.5 第 2 条：无硬编码第三方域名` | 1 | `scanForForbiddenDomains` 扫仓库源码（11 个黑名单 `google-analytics / mixpanel / segment.io / sentry / datadoghq / fullstory / logrocket / newrelic / amplitude / appdynamics / googletagmanager`）→ 命中 = 0；白名单 `huggingface.co` 可出现 |
| 第 3 条 | 依赖树无遥测 SDK | `§15.5 第 3 条：依赖树无已知遥测 SDK` | 多 | 走 `pnpm ls --depth=-1` 反查 `package.json` 黑名单依赖（`@sentry/*` / `@datadog/*` / `mixpanel-browser` / `@fullstory/*` / `@logrocket/*` / `@newrelic/*` / `@amplitude/*` / `@appdynamics/*` / `googleapis` 监控子包 / `firebase / analytics` 等）→ 命中 = 0 |
| 第 4 条 | 离线 embedding 零出站 | `§15.5 第 4 条：离线 embedding 零出站（ADR-0005）` | 1 | `MockLocalEmbeddingAdapter` 走本地 + 拦截 fetch → 建索引 + 检索 + 记忆召回三流程 `spy.calls.length === 0` |
| 第 5 条 | 前缀正确性 | `§15.5 第 5 条：前缀正确性（ADR-0005 §5.6.2）` | 5 | e5 本地 `query:` / `passage:` 三组断言 + 落库不含前缀 + API 后端 `prefix=null` 编码侧无前缀 + `prefix_violation` 计数器 100% 合规 |
| 第 6 条 | 默认配置零出站 | `§15.5 第 6 条：默认配置零出站` | 多 | 出厂默认 `embeddingBackend=disabled` + `MockProvider`（无真 apiKey）→ `spy.calls.length === 0` |

**12 / 12 passed**（`pnpm --filter @shanhai/telemetry test src/__tests__/no-egress.test.ts` 实测）

**§0.5 / §21.3 阻断意义**：M5-20 是 §15.5 唯一自动化守门——任一失败即阻塞发布（与「embedding 退化向量负向断言」v1.10 同型红线）。`§0.1 硬规则 10` 实证：测试本身不依赖真出站调用（沙箱 `ENOTSOCK` 已记录），只验证「拦截器捕获到 0 次」或「source-level 扫描命中 0 个」。

## 决策

按 ADR-0040 / ADR-0041 / ADR-0049（M5-06 / M5-07 / M3-03 SPEC 同步收口）的同型策略：

1. **§19 M5-20 `[ ]` → `[x]`** + 卡级 v1.56 注记（完整记录六项断言 + 12 用例全绿实证）
2. **§20.2 登记 ADR-0050**（索引行）
3. **§21.4 追加 v1.56 变更行**（与 v1.48 / v1.49 / v1.54 / v1.56 同型「QQ-0003 教训文档债」）
4. **PROGRESS §67 流水登记**
5. **不动代码**（`no-egress.test.ts` 早已落地且 12 用例全绿，commit `9e468ba` v1.32 已落地；QQ-0003 同步纪律是双向的：SPEC 与 commit 不同步需要补勾选，不需要重写实现）

## 拒绝的备选

- **(a) 把 M5-20 推广为端到端 e2e（启动 desktop → 跑 5 轮 → 抓 network tab）**：测试成本高 + 依赖 Electron 装好 + 易 flaky。**当前 source-level 扫描 + fetch spy 拦截** 是 ADR-0018 主张的「不静默退化」静态守门，与 §21.3 嵌入退化向量负向断言同型
- **(b) 把 §15.5 第 4 条「断网 + local 通道」改成真断网（`fetch = () => Promise.reject(new Error('ENOTSOCK'))`）**：已通过 fetch spy 实现相同效果（拦截器替换全局 fetch，**永远**返回 200 + 空 body 让 caller 不崩；调用方与「真断网」行为等价）；不需依赖 OS 层级断网
- **(c) 把黑名单 11 个域名扩到 Snyk 全量漏洞库**：超出 §15.5 范围；如需 CVE 类阻断，留给 §3.5 依赖白名单与 §18.1 发布门禁
- **(d) 把 §15.5 第 3 条「依赖树扫描」改为 CI 钩子而非 vitest**：当前 vitest 形式已满足 §0.5 第 1 条「verify 全绿闸门」+ 阻塞发布的语义（`pnpm verify` 任一失败即 exit ≠ 0），无需重复实现

## 影响

- §19 M5-20 `[ ]` → `[x]`（首次勾选，v1.56）
- §21.3 发布红线列表新增一行（与 v1.10「embedding 退化向量负向断言」同型）
- §3.2 ALLOWED_DEPS：telemetry 不新增跨包依赖（仅依赖 `node:child_process` / `node:fs` / `node:path` / `@shanhai/contracts` / `@shanhai/providers`）
- §20.2 登记 ADR-0050
- §21.4 v1.56 变更行
- `pnpm verify` 全绿（v1.55 闸门不变 / 142 files / 2053 passed / 5 skipped / 2 todo）
- `pnpm --filter @shanhai/telemetry test src/__tests__/no-egress.test.ts` → 12 / 12 passed
- §0.5 DoD 收敛：第 3 条「§19 卡片还差 N 张」精确化为「M3-01 / M3-02 + M4 整片 + M5-17 + M6 整片」

## 验证

| 步骤 | 命令 | 预期 |
|---|---|---|
| 1 | `pnpm --filter @shanhai/telemetry test src/__tests__/no-egress.test.ts` | 12 / 12 passed（6 个 describe 块覆盖 §15.5 全部 6 项） |
| 2 | `pnpm verify` | 全绿（biome 0 / boundaries 0 / ci:guard ✓ / typecheck 14 workspace 0 / vitest 142 files 2053 passed / 5 skipped / 2 todo） |
| 3 | SPEC §19 M5-20 字面 | `[ ]` → `[x]` + v1.56 注记 |
| 4 | SPEC §20.2 索引表 | 新增 M5-20 谱系行（与 v1.55 / v1.54 行同型） |
| 5 | SPEC §21.4 变更行 | 追加 v1.56 行（与 v1.48 / v1.49 / v1.54 文档债收口同型） |
| 6 | `git diff SPEC.md docs/adr/0050-m5-20-no-egress-six-assertions.md` | 仅文档 + 新 ADR；源码零变更（commit `9e468ba` v1.32 早已落地） |

---

**下一步候选（按 SPEC §19 自然顺序）**：

1. **M3-01 / M3-02 文档债收口评估**——M3-01 沙箱缺 sqlite-vec prebuild / M3-02 缺真模型 sha，**不适用本文档债收口**，需用户提供网络或资源
2. **M5-17 Trace UI**（推荐下一张功能卡）—— 火焰图 + span 下钻 + 关联消息/工具（pure renderer，无外部依赖；按 M5-11/16/18 同样板：最小面 handle + IPC envelope + jsdom 测）
3. **§4 stub #2（CLI runtime skeleton 收口）** —— 把 `shanhai session / task` 全部从 skeleton 推到 SPEC §17.1 完整形态
