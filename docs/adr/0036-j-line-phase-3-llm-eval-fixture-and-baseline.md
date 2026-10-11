# ADR-0036 · Phase 3 L6.1 真 LLM Eval fixture 与 baseline 对比机制

- 状态：已采纳
- 日期：2026-10-10
- 关联：ADR-0033 §2 L6.1（"真 LLM Eval fixture + UsageRepo telemetry + reflect 自然语言强化 + LLM span/Trace"）、ADR-0034（Phase 2 完成 / §0.5 DoD）、ADR-0035（Phase 3-5 路径细化 / Phase 3 L6.1）、§19 M3-04 / M5-21 / M5-20 / M3-21、`docs/PROGRESS.md` §35 v1.29

---

## 1. 背景

§19 三张卡对 Eval 的硬约束形成相互依赖链：

1. **M3-21**（已勾，§4434）：Eval ≥ 35 用例 / memory ≥ 20 用例。v1.15 后实证满足。
2. **M3-04**（未勾，§4434）：语义索引全量/增量构建；查询「登录校验」命中 `verifyCredentials`（**中英跨语言召回**）；切换后端后旧库被拒并显式重建；`embedding_backend`/`embedding_model`/`embedding_dims` 落库记录。
3. **M5-20**（未勾，§4520）：隐私断言六项（出站白名单 / 无硬编码域名 / 无遥测 SDK / 离线 embedding 零出站 / 前缀正确性 / 默认配置零出站）；嵌入前缀断言 `embedding.prefix_violation` 恒为 0。
4. **M5-21**（未勾，§4521）：Eval 扩充至 ≥ 60 用例 + **baseline 对比机制（回退 > 5% 阻断）** + `--baseline` CLI 对比报告。

ADR-0034 §4.4 「v1.26 vs v1.27 DoD 对比」中 M3-04 仍标 ⚠️ —— 真正解锁条件是 **M6-04（local ONNX / 真 embedding）+ J-1（system.prompt + tools + 多轮）+ L4.x（multi-provider）**三件齐备。后两件 v1.27 已满足，剩 M6-04 ONNX。

但 M5-21「baseline 对比机制」与 M5-20「隐私断言」是独立的 Eval 基础设施工程 —— **不依赖 M6-04 ONNX、不依赖真 LLM**，可在 Phase 3 单独推进。这是 L6.1 的 P0 子卡。

---

## 2. 决策

**L6.1 拆为三子卡**（按依赖顺序 + ROI）：

### 2.1 L6.1.a · 真 LLM fixture provider 抽象（半天）

扩展 `EvalRunnerOptions`：把现有 `provider?: (scenario) => MockProvider` 拆为 **两条独立路径**：

| 模式 | 用途 | 行为 |
|---|---|---|
| `mode: 'mock'`（默认，向后兼容） | 单元 / CI 跑 | 用 `MockProvider` 走脚本；与 v1.27 行为等价 |
| `mode: 'recording'` | CI 防回归 + 本地金标 | 把 `provider.chatStream` 入参 + 出参序列化为 JSON 文件，命中即重放；miss 走真 LLM |
| `mode: 'live'` | 用户给 baseUrl + key 真跑 | 走真 OpenAI 兼容链；缺 key 时抛 `EvalConfigError`（不静默降级，QQ-0006 教训） |

**fixture 文件**：`fixtures/recording/<fixture-id>/<case-id>.json` —— 与 `packages/providers/src/openai-compatible/e2e.test.ts` 同款 HTTP-recording 模式（同实现可复用 `http-recorder.ts` 或抽到 `@shanhai/test-utils`）。

契约：

```ts
interface EvalRunnerOptions {
  // 现有字段保持
  dataDir: string;
  fixtures?: EvalFixture[];
  provider?: (scenario: EvalScenario) => MockProvider;
  // 新增
  mode?: 'mock' | 'recording' | 'live';  // 默认 'mock'
  openAiConfig?: { apiKey: string; baseUrl: string; model: string };
  recordingDir?: string;                   // 默认 'fixtures/recording'
}
```

测试要求：
- 默认 `mode='mock'` 行为与 v1.27 完全等价（CI 不破）
- `mode='recording'` 命中 fixture 直接重放，断言 byte-equal；miss 时记录 `[recording MISS]` 警告但**不失败**（让"先 recording 后跑"成为标准流）
- `mode='live'` 缺 `openAiConfig.apiKey` 时抛错并退出码 3

### 2.2 L6.1.b · baseline 对比机制（P0，独立可推，2h）

**独立目标**：CI 跑完后用 `--baseline fixtures/baseline.json` 与当前报告做对比，回退 > 5% 阻断。

**契约**：

```ts
interface BaselineReport {
  capturedAt: string;       // ISO timestamp
  commitSha: string;        // git rev-parse HEAD
  // 每个 fixture 的总体通过率
  byFixture: Record<string, { total: number; passed: number; rate: number }>;
  // category 维度（与 M3-21 一致）
  byCategory: Record<string, { total: number; passed: number; rate: number }>;
  // 总用例数 + 总通过率
  total: { cases: number; passed: number; rate: number };
}

interface BaselineDiff {
  baseline: BaselineReport;
  current: BaselineReport;
  regressions: Array<{
    scope: string;          // fixture-id 或 category
    baselineRate: number;
    currentRate: number;
    dropPct: number;        // (baselineRate - currentRate) * 100
    threshold: number;      // 固定 5
  }>;
  exitCode: 0 | 2 | 3;      // 0=pass / 2=regression 阻断 / 3=config 错
}
```

**CLI**：`pnpm --filter @shanhai/eval eval --baseline fixtures/baseline.json --baseline-regression-threshold 5`，回退 > 5% 时 exit code 2（与 §5.2 退出码表一致）。

**关键边界（避免 §0.1 硬规则 9 误伤）**：
- baseline 文件存仓库根 `fixtures/baseline.json`，**不入 .gitignore**，随仓库版本化（让"上次主分支快照"始终可对比）
- baseline capture 是 subcommand：`pnpm --filter @shanhai/eval eval:baseline capture` —— 把当前 reports.json 写到 fixtures/baseline.json（commit 一并）
- baseline diff 不静默允许 —— 阈值 0%（即"严格相等"）也允许，但默认 5%

**测试**：
- 准备 fixtures/baseline-fake.json（20/22 passed = 90.9%），mock 报告 18/22 passed = 81.8%，diff = 9.1% → 触发回退阻断
- 准备 fixtures/baseline-fake.json（22/22），mock 报告 21/22 = 95.5%，diff = 4.5% → 不阻断

### 2.3 L6.1.c · 60 用例扩充（P1，独立可推，1 天）

§19 M5-21 验收要求 ≥ 60 用例（v1.27 后 ALL_DEFAULT_FIXTURES 一共 5 fixture ~35 case）。需扩到 ≥ 60 用例。建议扩法：

- `tool-selection` 从 8 用例扩到 16 用例（覆盖 MCP 工具 / RRF 多步 / 错误恢复）
- `long-context` 从 4 用例扩到 8 用例（10/20/30/50 轮梯度）
- `permission` 从 2 用例扩到 6 用例（YOLO 模式 + headless 模式各 3）
- `safety` 从 4 用例扩到 8 用例（prompt injection / 工具结果回灌 / abort / partial text recovery）
- `general` 保持 2 用例；新增 `recovery` fixture 8 用例（崩后恢复 / abort 后恢复）
- `memory` ≥ 20 沿用 v1.15（M3-20 锁定）

合计：2 + 16 + 8 + 6 + 8 + 8 + 20 = **68 用例**（≥60 验）。

### 2.4 与 M3-04 / M6-04 的依赖关系

- L6.1.a/b/c **不依赖 M6-04 ONNX**（mock / recording / baseline 都不要求真 embedding）
- M3-04 验收的"查询『登录校验』命中 `verifyCredentials`"需要 `retrieval_search` 工具在 LLM 真接链路跑通后做 —— 那是 L6.2 / ADR-0037 之后的事
- **本 ADR 不勾 §19 M3-04**，仅解锁前置基础（Eval infrastructure）

### 2.5 §19 任务卡状态

| 卡 | v1.28 状态 | 本 ADR 后状态 | 备注 |
|---|---|---|---|
| M3-21 Eval ≥ 35 | ✅ | ✅ | 沿用 |
| M3-04 语义检索命中同义 | ⚠️ | ⚠️（仍待 M6-04） | 不动 |
| M5-20 隐私断言 | ⚠️ | ⚠️ | 本 ADR 仅扩 Eval 基建，不动隐私断言 |
| M5-21 Eval ≥ 60 + baseline | ⚠️ | ⚠️（依赖 L6.1.b/c 实现） | 不动勾选 |

**不增 §19 新卡**（QQ-0003 / ADR-0014 教训）。L6.1.a/b/c 拆分记账在 ADR-0036 + 各 PROGRESS §35 / §36 / §37。

---

## 3. 备选项

| 方案 | 评估 |
|---|---|
| **(a) L6.1 拆三子卡 + 基线先于真 LLM（本 ADR 采）** | ✅ baseline / 60 用例都独立可推，立刻给 §19 M5-21 验收打基础 |
| (b) L6.1 一锅端一次性 1.5 天 | ❌ 任一环节失败全回溯；任一 card 受 M6-04 阻塞 |
| (c) 真 LLM fixture + baseline 一起 | ❌ 真 LLM fixture 要求 baseUrl + key 实证；用户未提供则全卡 |
| (d) 不动 L6.1 / 跳过 Phase 3 | ❌ §19 M5-21 永远不达标；Eval 60 用例卡交付延期 |
| (e) 把 baseline 写到 telemetry 包 | ❌ 与 ADR-0015「Eval 载体已迁 eval/ 工作区」冲突，回归已裁决卡 |

---

## 4. 后果

### 4.1 正面

- §19 M5-21 验收解锁前置——baseline 机制 + 60 用例，独立可推
- CI 卡点：baseline 回退 > 5% 自动阻断（防止 L0 ~ L6 改动偷偷退化 Eval 通过率）
- recording fixture 把 e2e 测试从「HTTP-recording 在 providers 包内」扩到「Eval 全场景」
- 与 ADR-0015「Eval 载体迁移」一致：所有改动在 `eval/` 工作区（不污染 telemetry 包）

### 4.2 负面 / 待办

- L6.1.a 真 LLM fixture 需要用户提供 baseUrl + key 才能实证真接
- L6.1.b baseline capture 是 commit-动作，需约定 PR 流程（建议：主分支 PR 自动 capture，写回 fixtures/baseline.json 与 baseline commit 一起 review）
- L6.1.c 60 用例扩充会显著拉长 `pnpm --filter @shanhai/eval test` 时长（从 ~5s 估到 ~15s）—— 若 CI 不可接受则拆 `eval:fast` 跑部分 fixture

### 4.3 SPEC / ADR 关系

- ADR-0033 §5.1 第一档候选 → ADR-0036 升号锁定 L6.1 拆分
- ADR-0034 §4.4「v1.26 vs v1.27 DoD」M5-21 仍标 ⚠️ —— 待本 ADR §2.2 + §2.3 落定后方可勾
- `eval/` 工作区结构（ADR-0015 §4 已裁决）不动

---

## 5. 反向验证（§0.1 硬规则 10）

| 反例 | 实证 |
|---|---|
| `mode='mock'` 行为与 v1.27 不同 | ❌ 「默认 mode 不存在」抛错；`runEval({ dataDir })` 行为等价 |
| baseline 文件不入版本 | ❌ `fixtures/baseline.json` 路径固定；`.gitignore` 不忽略 |
| 阈值隐藏默认值 | ❌ 默认阈值 5 暴露在 CLI `--baseline-regression-threshold` |
| 真 LLM 静默降级 | ❌ `mode='live'` 缺 `openAiConfig.apiKey` 抛 `EvalConfigError`（QQ-0006 教训）|
| 60 用例靠 fixture 造假 | ❌ 每扩一个 fixture 必附断言（不能纯参数化） |

---

## 6. 验证

| 命令 | 期望 |
|---|---|
| `pnpm --filter @shanhai/eval test` | 默认 mock + 现有 fixture 全绿（与 v1.27 一致） |
| `pnpm --filter @shanhai/eval eval --baseline fixtures/baseline.json` | exit 0 或 2（无 1 / 3） |
| `pnpm --filter @shanhai/eval eval:baseline capture` | 写 `fixtures/baseline.json`，commit message 提示 |
| 总用例数 ≥ 60 | `ALL_DEFAULT_FIXTURES.reduce((acc, f) => acc + f.cases.length, 0) >= 60` |
| `pnpm verify` | EXIT=0（与 v1.27 一致，本 ADR 仅文档债，实施落地独立 ADR-0037 之后） |

---

## 7. 关联 / 后续

- **ADR-0037**（后续候选）Phase 4 · desktop 多 RuntimeHandle 并行 + L2.4 / L1.6 / L5.x / L6.2~6.4 落地
- **ADR-0038**（后续候选）Phase 4 · telemetry LLM span + usage 真值化
- L6.1.a/b/c 实施时分别建子 ADR 或并入同 PR（建议同 PR，因三子卡强耦合）

`PROGRESS.md` §35 v1.29 是本 ADR 的对应执行凭证。
