# ADR-0037 · §19 M5-19 全局日 / 月费用上限熔断 CLI 端到端收口（v1.45 / 2026-10-11）

- 状态：采纳（2026-10-11）
- 触发方：用户指令「按照你的推荐推进」（2026-10-11）；承接 [PROGRESS §54](file:///d:/Agent/deerflow-local-code/codeL/docs/PROGRESS.md) 收口后继续推 M5-19
- 关联卡：`M5-19`（§16.2 / §19 / §17.2 退出码表）
- 受影响章节：[SPEC §19 M5-19](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md#L4520) / [§16.2](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md#L4111) / [§17.2 退出码](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md#L4225) / [§0.1 硬规则 10](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md)

## 1. 背景

v1.43 / v1.45（PROGRESS §54 收口后）已落地：
- `GlobalCostCap.check()`（[packages/kernel/src/cost/global-cost-cap.ts](file:///d:/Agent/deerflow-local-code/codeL/packages/kernel/src/cost/global-cost-cap.ts)）+ `UsageRepositoryHandle.dailyCost/monthlyCost`（[packages/storage/src/repos/usage-repository.ts](file:///d:/Agent/deerflow-local-code/codeL/packages/storage/src/repos/usage-repository.ts)）
- `Orchestrator.start()` 首行 `checkCostCap()` → 超限 → 拒 + emit `cost.cap.exceeded` 事件 + run.status='rejected'（[packages/kernel/src/orchestrator/orchestrator.ts](file:///d:/Agent/deerflow-local-code/codeL/packages/kernel/src/orchestrator/orchestrator.ts#L141)）
- `RuntimeBootstrapOptions` 接受 `dailyCostUsdCap` / `monthlyCostUsdCap`（[packages/kernel/src/runtime/bootstrap-runtime.ts](file:///d:/Agent/deerflow-local-code/codeL/packages/kernel/src/runtime/bootstrap-runtime.ts#L197)）

缺失（v1.44 时）：
- CLI `executeRun` 不读 cap、不透传给 `bootstrapRuntime` → cap 配置对 headless run 无效
- CLI 不订阅 `cost.cap.exceeded` 事件 → 用户看不到友好提示
- CLI 退出码 `rejected → INTERRUPTED=5` 与 §17.2 退出码表（`rejected` 应映射到 `BUDGET_EXCEEDED=4` 当 costCapExceeded）冲突
- `~/.shanhai/config.json` schema 不含 cap 字段 → 用户无法持久化 cap
- `shanhai status` 不显示 cap + used + remaining → 用户无法验证当前 cost 预算

## 2. 决策

### 2.1 ProfileConfig 字段扩（§16.2 / §19 M5-19）

[packages/cli/src/config.ts](file:///d:/Agent/deerflow-local-code/codeL/packages/cli/src/config.ts)：

```ts
export interface ProfileConfig {
  // ... 原 6 字段不变 ...
  // M5-19（§16.2 / §19 M5-19 全局费用熔断）：profile 级别 USD cap
  dailyCostUsdCap?: number | null;
  monthlyCostUsdCap?: number | null;
}
```

`normalizeUsdCap` helper 严格校验：
- `undefined` / `null` → `null`（不限制）
- 合法非负数（含 0）→ 该数字
- 负数 → `0`（§16.2 立即封禁调试用）
- `NaN` / `Infinity` / 非数字 → `null`（保守 §0.4 兜底）

### 2.2 env 覆盖（§17.1 / 与 §24.2 其它 env 同型）

`SHANHAI_DAILY_CAP_USD` / `SHANHAI_MONTHLY_CAP_USD` 走 `mergeEnvOverrides`：

```ts
function readUsdEnv(name: string): number | null | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.length === 0) return undefined;  // → 走 profile
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;                          // 非法 → §0.4 兜底
  if (n < 0) return 0;                                            // 负数 → 封禁
  return n;
}
```

`resolveProfileCostCaps(profile)` 抽 helper 把 `profile.dailyCostUsdCap`（可能 undefined）归一为 `number | null`（undefined → null 与 env unset 语义对齐），并保证两个 cap 字段都消费。

### 2.3 CLI executeRun 透传

[packages/cli/src/program.ts](file:///d:/Agent/deerflow-local-code/codeL/packages/cli/src/program.ts) `executeRun`：

```ts
const effectiveProfile = mergeEnvOverrides(resolved.profile);
const costCaps = resolveProfileCostCaps(effectiveProfile);

const rt: RuntimeHandle = await bootstrapRuntime({
  dataDir,
  workspaceRoot: workspace,
  providers: { chat: chatAdapter(provider) },
  // ...
  ...(costCaps.dailyCostUsdCap !== null ? { dailyCostUsdCap: costCaps.dailyCostUsdCap } : {}),
  ...(costCaps.monthlyCostUsdCap !== null
    ? { monthlyCostUsdCap: costCaps.monthlyCostUsdCap }
    : {}),
});
```

### 2.4 cost.cap.exceeded 事件订阅 + 退出码映射

`createEventCollector` 新增 `costCapExceeded` 字段：

```ts
let costCapExceeded: { scope: 'daily' | 'monthly'; usedCostUsd: number; capCostUsd: number; reason: string } | null = null;
// ACCUMULATORS['cost.cap.exceeded']: 捕获 + 守门四个字段
```

`exitCodeForRunOutcome(status, costCapExceeded?)` 扩第二参数：

```ts
if (status === 'rejected' && costCapExceeded !== null) return EXIT.BUDGET_EXCEEDED;  // 4
if (status === 'interrupted' || status === 'rejected') return EXIT.INTERRUPTED;     // 5
```

§17.2 退出码表：
- `cost_exceeded` 触发 → orchestrator 返 `rejected` + emit `cost.cap.exceeded` 事件 → CLI 检测到 `costCapExceeded` → 返 `BUDGET_EXCEEDED=4`（§17.2 字面「`budget_exceeded` → 4」+ §19 M5-19「超限后新 run 被拒并提示」语义）
- 其它 `rejected`（如 dup session_id）→ 保留 `INTERRUPTED=5`（保持向后兼容）

`emitSummary` text 模式增友好提示：

```text
shanhai run: cost cap exceeded (daily)
  used: $1.2345 | cap: $1.0000
  reason: daily cost cap exceeded: 1.2345 / 1.0000 USD
  fix: 调高 dailyCostUsdCap / monthlyCostUsdCap，或清空 usage_record 后重试
```

### 2.5 `shanhai status` 扩 costCap 字段

[packages/cli/src/program.ts](file:///d:/Agent/deerflow-local-code/codeL/packages/cli/src/program.ts) `runStatus` 返回结构扩 `costCap`：

```ts
costCap: {
  daily: { capUsd: number | null; usedUsd: number; remainingUsd: number | null };
  monthly: { capUsd: number | null; usedUsd: number; remainingUsd: number | null };
  activeProfile: string;
} | null;
```

- 两个 cap 都 null → `costCap: null`（profile 没设 cap，不显示冗余字段）
- 任一 cap 非 null → 查 `usage_record` 聚合 used + 计算 remaining（capUsd - usedUsd，≤ 0 时钳位 0）

主流程拆四个 helper 控制 cognitive complexity ≤ 15：
- `readSecretsCount(dir)` → 读 secrets.json 数组长度
- `readIndexStats(dbPath)` → 读 sqlite meta + index_chunk count
- `readStatusCostCap(config, dbPath)` → 决议要不要查 usage
- `readCostCapUsage(dbPath, caps)` → 真查 dailyCost / monthlyCost 聚合

### 2.6 §0.1 hard rule 10 兼容

所有 schema 读字段缺 / 非法都走兜底：
- `dailyCostUsdCap` 不存在 → 当 `null` 处理（不限制）
- `SHANHAI_DAILY_CAP_USD=abc` → 兜底 `null`（§0.4 显式失败兜底）
- DB 不存在 / usage_record 表不存在 → `usedUsd=0` + `remainingUsd=capUsd`
- §0.4 拒绝抛 Result.err 阻断 run

## 3. 偏离登记

- **CLI 接受 `EXIT.BUDGET_EXCEEDED=4` 而非 `rejected`** —— §17.2 退出码表字面没有「rejected」对应到 `BUDGET_EXCEEDED` 的描述。本卡通过 `costCapExceeded` 二参区分两种 rejected 路径，保持 §17.2 表语义对齐（`budget_exceeded → 4`）。
- **`shanhai status` 在 §19 M5-19 / §17.2 表中没明确列出 costCap 字段** —— §44 §45 status 命令原始定义未包含 cost；本卡扩 `costCap` 字段（向后兼容，原字段保留）。

## 4. 测试与守门

新增 [packages/cli/src/program.cost-cap.test.ts](file:///d:/Agent/deerflow-local-code/codeL/packages/cli/src/program.cost-cap.test.ts) **10 用例全绿**：

- 5× ConfigSchema + env 覆盖（profile cap=null / profile cap=10 / env 覆盖 / 负数 → 0 / 非法 → null）
- 3× `shanhai status` costCap 字段（profile 未设 → null；profile 50 + db 不存在 → cap=50+used=0+remaining=50；env 覆盖 profile cap=100 → daily=200）
- 2× plumbing（profile cap → `resolveProfileCostCaps` 解析出真值；env 覆盖 plumbing）

守门：`pnpm verify` 全绿（1812 passed / 5 skipped / 2 todo — 净 +10 用例）。

`kernel/orchestrator.test.ts` M5-19 段已有 17 个 cap 决策 + 事件 + exit code 端到端用例（fake `costCap` 注入 `Orchestrator.runLoop` 实测 7 个 case），与本卡 CLI plumbing 互不重叠。

## 5. 后果

- `§19 M5-19` 可勾选（CLI 端到端 cap 流程全链路打通：config → env → executeRun → bootstrapRuntime → orchestrator → event → exit code）
- `§17.2` 退出码表保持 + 扩 `rejected` 双路径语义（cost / 其它）
- `§16.2` dailyCapUsd / monthlyCapUsd 字段在 profile + env 双层持久化
- §0.5 DoD 第 1/2 条继续成立
- 后续卡 `M5-21` baseline CI 可加 `cost_cap.test.ts` 单测到 smoke suite

## 6. 关联

- [ADR-0027](file:///d:/Agent/deerflow-local-code/codeL/docs/adr/0027-cli-config-and-session-list.md)（G 线 → config 持久化 + profile）：本卡扩 `ProfileConfig.dailyCostUsdCap / monthlyCostUsdCap`，与 env 覆盖保持同型
- [ADR-0031](file:///d:/Agent/deerflow-local-code/codeL/docs/adr/0031-cli-format-alias-and-exit-codes.md)（I 线 → §17.2 输出协议）：本卡扩 `exitCodeForRunOutcome` 第二参数保持 §17.2 表语义
- [ADR-0036](file:///d:/Agent/deerflow-local-code/codeL/docs/adr/0036-cli-doctor-and-export-bundle.md)（M5-14 doctor 真探测 + export-bundle）：与本卡同波次提交，本弹 `verify` 全绿基线 +19 → +10 = +29 用例

---

**变更行**：[SPEC v1.45](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md) `§21.4` 已追加；§19 `M5-19` 已勾选（卡片尾部 v1.45: 标记）。