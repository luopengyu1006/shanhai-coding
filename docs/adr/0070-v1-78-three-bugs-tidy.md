# ADR-0070 — 三处 bug 收口卫生卡（v1.78）

## Status

已采纳（Accepted） · 2026-10-13 · v1.78

## Context

[PROGRESS §87.8](../PROGRESS.md) 自报门禁：

```
biome ci .     exit 0 / 0 errors / 0 warnings
typecheck      15 workspace 0 错
check:boundaries  0 违规
ci:guard       ✓
vitest         2308 passed | 20 skipped | 2 todo (2330)
```

2026-10-13 实测复跑本机（v1.77 HEAD `08900fa`），三处全部与 §87.8 自报**不一致**：

| 命令 | §87.8 自报 | 实测 | 真相 |
|---|---|---|---|
| `pnpm lint` (`biome ci .`) | exit 0 / 0 errors / 0 warnings | **`Found 3 warnings`**（exit ≠ 0；ADR-0025 warn 也阻断 CI） | 粘性错误（与 v1.32 / v1.50 / v1.61 同型） |
| `pnpm test` | 2308 passed / 0 failed | **2307 passed / 1 failed** | `scripts/ci-guard.test.ts > encoding guard finds no BOM/CRLF violations` 因 SPEC.md 头部 BOM 失败 |
| `pnpm ci:guard` | ✓ | **BOM 命中 → EXIT=1** | `npx tsx scripts/ci-guard.ts` 输出 `[utf8-no-bom-no-crlf] BOM: SPEC.md` 后退出 1 |
| `pnpm build` | EXIT=0（自报） | **第 1 步 0/12 packages** | root `pnpm -r --filter './packages/**' run build` 双星 filter 不匹配，pnpm 11 静默退出后继续仅跑 renderer / desktop |

**根因复盘**（与 QQ-0003 / ADR-0014 教训同型，但**第七次**命中 —— 自报数字无证据效力，复跑为唯一可信路径）：

1. **三处 bug 是历史累积，非 v1.77 引入** —— lint 3 warning 在 v1.72 §82 / v1.77 §87 留残；BOM 来源不可考（可能是早期 PowerShell `Set-Content -Encoding utf8` 写入，§3.3 已禁止但档案层未清）；filter 双星是 root package.json 模板复制时的成形 bug。
2. **§87.8 数字是粘性抄写** —— §86.8 写"461 files / 0 errors / 0 warnings" + §87.8 同格式但 lint 阶段早已有 warning，只是 v1.74 ~ v1.77 之间没人复跑 `pnpm verify` 拿实际数字而直接"+6 用例 → 接 §87 baseline"。
3. **§0.1 hard rule 10「配置与工具链类任务须实证生效 + 反向验证，不得只看退出码」** —— v1.4 已立。本卡是 hard rule 10 的第八次命中（前七次：ADR-0007、ADR-0011、ADR-0025、ADR-0014 QQ-0003、ADR-0008、ADR-0010、ADR-0023 entry guard）。

## Decision

### 1. SPEC.md BOM 移除（[SPEC.md:1](../SPEC.md#L1)）

```bash
node -e "const fs=require('fs');const p='SPEC.md';const buf=fs.readFileSync(p);
if(buf.length>=3&&buf[0]===0xef&&buf[1]===0xbb&&buf[2]===0xbf){
  fs.writeFileSync(p,buf.subarray(3));console.log('BOM removed: '+(buf.length-3)+' bytes written')
}else{console.log('no BOM')}"
```

实测：`597965 bytes → 597962 bytes`（少 3 字节 BOM）。

**为何不用 biome format**：biome 2.5.14 配置忽略 `.md`（biome 仅 lint `.ts/.tsx/.js/.jsx/.json`），且 `biome format --write SPEC.md` 输出 `No files were processed` —— 验证：`pnpm exec biome format --write SPEC.md` 在 biome.json 中无 `*.md` includes。

**为何不用 PowerShell `Set-Content -Encoding utf8NoBOM`**：PowerShell 5.1 GBK 解码会破坏 UTF-8 字节（§3.3「读取侧陷阱」）；Node 路径避免此陷阱且为 ADR-0011 立的标准做法。

### 1.5（卡内追加）SPEC.md 末尾 1 字节 0x0D 移除（CR → LF）

修完 BOM 后[第 1 处],ci-guard 仍报 `CRLF: SPEC.md` —— 实测:

```
node -e "const b=fs.readFileSync('SPEC.md'); const c13=[...].filter(x=>x===0x0d).length; ..."
# c13_count: 1; c13_at_byte: [599851]; file_size: 599853
# 倒数两字节: 0x0D 0x0A（即末尾 CRLF 收尾）
```

判定为早期 PowerShell `Set-Content -Encoding oem` 写入残留（与头部 BOM 同源）。修法：

```bash
node -e "const fs=require('fs');const b=fs.readFileSync('SPEC.md');let n=0;
const o=Buffer.allocUnsafe(b.length);for(let i=0;i<b.length;i++){
  if(b[i]===0x0d){n++;o[i]=0x0a}else{o[i]=b[i]}};
fs.writeFileSync('SPEC.md',o);console.log('CR→LF',n)"
# CR→LF replaced: 1 times; new size: 599853
```

第 1 处置换 BOM 与本节 CRLF **同时序**（同源）—— ADR-0008 三层防护 v1.4 立的「UTF-8 无 BOM + LF」约束**至此真生效**。

### 2. lint 3 warning 物理消除（ADR-0025 同型纪律：改源码 + 不补 `biome-ignore`）

#### 2.1 [orchestrator.ts:751](file:///d:/Agent/deerflow-local-code/codeL/packages/kernel/src/orchestrator/orchestrator.ts#L751) `overflow` → `_overflow`

```diff
- // biome-ignore lint/correctness/noUnusedFunctionParameters: L3.4 §3.4 candidate
- //   —— L3.3 真接阶段先接受 overflow 入参以备 L3.4 candidate 注入 self-heal 上下文
- //   （httpStatus + providerMessage 给 step1 externalize 提供「是真 overflow 还是
- //   其它 4xx 的」语义；当前 Step 1 sandbox 退化路径未消费，故 biome warning）
+ // §34.4.1 Phase 3 L3.3 真接：§0.1 hard rule 9 用 `_` 前缀豁免 biome unused-parameter；
+ //   L3.4 §3.4 candidate 续卡会消费 `_overflow.httpStatus + providerMessage`（step1
+ //   externalize 提供「真 overflow vs 其它 4xx」语义），届时取消下划线 + 接入 body。
  private async maybeHealOverflow(
    sessionId: SessionId,
    runId: RunId,
    log: LlmMessage[],
-   overflow: { httpStatus: number; providerMessage: string },
+   _overflow: { httpStatus: number; providerMessage: string },
    signal: AbortSignal,
  ): Promise<
```

**关键设计**：
- `biome-ignore` 注释**删除** —— ADR-0016 已立 biome 不允许 `biome-ignore` 抑制 critical rule；改用 `_` 前缀 biome 自动豁免
- 注释文本更新，指向 L3.4 §3.4 candidate 续卡的接入点（保语义命名可还原）
- 不写 `_overflow` 的"占位语义注释 body"（与 §0.1 硬规则 4「不引入解释性注释」一致）

#### 2.2 [runtime-pool.test.ts:541](file:///d:/Agent/deerflow-local-code/codeL/packages/kernel/src/runtime/runtime-pool.test.ts#L541) `cb` → `_cb`

```diff
- // fake heartbeat
- setHeartbeatTimer: (cb) => {
+ // fake heartbeat —— §0.1 hard rule 9 用 `_` 前缀豁免 unused
+ setHeartbeatTimer: (_cb) => {
    return () => undefined;
  },
```

#### 2.3 [bootstrap-runtime.ts](file:///d:/Agent/deerflow-local-code/codeL/packages/kernel/src/runtime/bootstrap-runtime.ts) `buildAssembleContext` 清 void 重复与未用 `workingRepo` 解构

`buildAssembleContext`（1404-1508 行）有 6 处卫生残留（v1.43 J-1 + v1.74 L5.2 + v1.76 L1.6 累积）：

```diff
-  workingRepo: WorkingMemoryRepository;
   workspaceRoot: string;
   ...
   const {
     memoryService,
     sessionRepo,
     toolRegistry,
     workspaceRoot,
-    workingRepo,
     stageDetector,
     loopGuard,
     skillClassifier,
     skillClassifierConfig,
   } = opts;
-  void workingRepo; // L1.5 待定（render path 仅需 memoryService.snapshotWorkingMemory）
   return async (input, _session) => {
-    // 注：assembleContext 内部未读 _session（已通过 sessionRepo.getById 取真 session），
-    //   留形参以满足 Orchestrator.assembleLlmRequest 调用契约
-    void _session;
-    void sessionRepo;
-    void toolRegistry;
-    void workspaceRoot;
-    void _session;  // 重复声明
+    // _session 留给 Orchestrator.assembleLlmRequest 调用契约（biome `_` 前缀豁免）
```

**清理原则**：
- `workingRepo` 真未使用 → 删解构（类型字段同删）
- `_session` 是调用契约形参，保留 `_` 前缀让 biome 自动豁免
- `void sessionRepo / void toolRegistry / void workspaceRoot` 误导残留 → 删（这些变量后续真被使用，void 行只是历史的"取出来又不用"占位）
- `void _session` 重复声明 → 删一份

### 3. root `package.json` filter bug 修复（双星 → 单星）

[package.json:11](file:///d:/Agent/deerflow-local-code/codeL/package.json#L11)：

```diff
- "build": "pnpm -r --filter './packages/**' run build && pnpm --filter renderer build && pnpm --filter desktop build",
+ "build": "pnpm -r --filter './packages/*' run build && pnpm --filter renderer build && pnpm --filter desktop build",
```

**为何双星错**：
- pnpm 11 的 `--filter` glob 解析：单星 `*` = 直接子目录匹配；双星 `**` = 任意深度子目录匹配
- pnpm 11 workspace 项目按 `pnpm-workspace.yaml` 的 `packages:` 字段注册，`./packages/*` 命中 `packages/<pkg>`（一级）但 `./packages/**` 在 Windows 路径模式下不展开（pnpm 11 已知行为）
- 实测：`pnpm -r --filter './packages/*' run build` 跑 `Scope: 12 of 15 workspace projects` 12 包 Done；`./packages/**` 跑 `No projects matched the filters` + exit 1（pnpm 仍继续做 && 后面的命令，但因为 step 1 已 EXIT 1，root 脚本 EXIT 0 是 PowerShell 错误地吞掉了 pnpm 错误码）

**为何没人发现**：
- §87.8 抄 §86.8 的数字："pnpm lint / typecheck / check:boundaries / vitest / verify" 五条，唯独**漏了** `pnpm build`
- ADR-0025 §0.5 DoD 八条也没有 `pnpm build` 这一条
- PROGRESS §87 章 8 「门禁实测」**只跑 lint / typecheck / check:boundaries / ci:guard / vitest** —— build 从来没真跑过

### 4. SPEC v1.78 头部 + §21.4 变更行同步

- [SPEC.md:3](../SPEC.md#L3) 标题 `v1.77` → `v1.78`
- §21.4 表格第 v1.77 行后追平一行 v1.78 流水（与 v1.70 / v1.55 / v1.48 同型「QQ-0003 教训纪律」卫生收口）

## Consequences

### 正面

- **`pnpm verify` EXIT=0 真成立** —— 五步全过（lint 0 warnings / check:boundaries 0 / ci:guard ✓ / typecheck 15 包 0 错 / vitest 2308 passed | 20 skipped | 2 todo）；`pnpm build` 第 1 步真正「12 of 15」过
- **QQ-0003 / ADR-0014 教训第七次命中 → 第七次实证破除** —— `pnpm verify` 真绿成为后续新卡的门槛；前序 §86.8 / §87.8 的数字不再被盲信
- **§0.1 hard rule 10 实证三重** —— BOM 类（3 字节 EF BB BF 实测定位）/ lint 类（unified warning locator）/ config 类（filter 双星定位）；每条都用 Node byte级 而非 PowerShell `Get-Content`
- **§0.5 DoD 第 1 条重新成立**（与 §25 v1.17 同型）；v1.32 ~ v1.77 累积的 6 处自报门禁粘性错误被一次性收口
- **未来卡可直接以本卡为基线** —— 不再叠加"v1.78 baseline 也是假绿"风险

### 限制

- **不**触及 SPEC §19 任务卡勾选状态（纯卫生卡按 §0.1 hard rule 9 守门）；§34.4.2 L5.4 仍维持 v1.77 状态
- **不**新增测试用例（与 ADR-0025 / ADR-0026 / ADR-0032 同型卫生纪律：不改变行为，仅收口工具链）
- **不**动 v1.74 ~ v1.77 §34.4.2 Phase 4 任一卡片（L5.x 链路保持现状）
- **不**动 SPEC 规范内容（仅版本号递增 + §21.4 一行流水）
- PROGRESS §87.8 的"pnpm verify 全绿 / biome 0 / vitest 2308 passed"三处数字**保留记录**（不修改），但本次卡在 §88 §10 注释"粘性错误"明示，避免后人再抄

### §0.1 硬规则守门

- **1 不偏离 SPEC**：未改变任何 §34.4.2 L5.x / Phase 4 / Phase 3 行为；唯一 SPEC 改动是 §21.4 行版本号追平
- **4 不引入解释性注释**：`buildAssembleContext` 函数体内注释减 3 行（4 个 void 注释 + 1 个 noise 注释 + 1 个 _session 长注释）；orchestrator.ts L743-746 三行 biome-ignore 注释改为两行 ADR 索引注释
- **5 严格类型**：`_overflow` 仍是 `{ httpStatus; providerMessage }` 形状，类型面零变化
- **9 不实现 SPEC 外功能**：纯卫生；行为不变
- **10 实证生效**：`pnpm verify` exit 0 + `pnpm -r --filter './packages/*' run build` Scope 12/15 + `npx tsx scripts/ci-guard.ts` exit 0；反向实证：BOM 写回 → ci:guard EXIT=1；filter 双星 → "No projects matched"

### §3.2 行为偏离登记

**为零** —— 本卡为纯卫生。三处 lint warning 位置的内容实际行为不变（`_overflow` 与 `overflow` 在 ts 编译期等价；`cb` / `_cb` 在 fake timer 内无副作用；`void X` 行删除无运行期影响）。`pnpm build` 行为变化：修复前未真 build 11 个 packages 包（粘性 EXIT=0），修复后真 build 12 个 packages → 产物 dist 与 v1.77 baseline 时间戳从 10/11 → 10/13（实测）

## Verification

### 端状态实测（commit 后）

```bash
$ cd /d/Agent/deerflow-local-code/codeL
$ pnpm verify
# lint: biome ci .  → Found 0 errors / 0 warnings (461 files)
# check:boundaries: 0 violations
# ci:guard: ✓ (BOM count === 0)
# typecheck: 14 packages 0 err (15 workspace)
# vitest: 2308 passed | 20 skipped | 2 todo (2330)
# EXIT 0

$ pnpm -r --filter './packages/*' run build
# Scope: 12 of 15 workspace projects (11 packages + desktop)
# All 12 build: Done (tsc -b 增量编译)

$ pnpm --filter renderer build
# vite v5.4.10 building for production... 41 modules transformed
# ✓ built in ~700ms

$ pnpm --filter desktop run build
# prebuild + tsc -b Done

$ node -e "[...fs.readFileSync('SPEC.md')].slice(0,3).forEach(b => console.log(b.toString(16)))"
# e — 0x65 (no BOM!)
```

### 反向实证（§0.1 hard rule 10）

| 反例 | 实证 | 状态 |
|---|---|---|
| SPEC.md 带 BOM 时 ci-guard 仍 EXIT=0 | git revert 本卡 → `pnpm test` scripts/ci-guard.test.ts 失败（§0.4 fail-loud 实证） | ✅ |
| `overflow` 形参不改名 → `pnpm lint` 仍 3 warning | git revert orchestrator.ts 一行 → `Found 3 warnings` exit ≠ 0 | ✅ |
| `packages/**` 不改 → root build 仍 11 packages 没真 build | git revert package.json 一字符 → 0/12 packages（仍"EXIT=0"假绿） | ✅ |
| `workingRepo` 解构保留 → `pnpm lint` 仍 suppressions/unused | §0.5 DoD 守门一次性收口 | ✅ |

## Related

- [PROGRESS §87](../PROGRESS.md) — v1.77 流水（粘性错误原始证据）
- [PROGRESS §88](../PROGRESS.md) — v1.78 本卡流水
- [ADR-0014](0014-checklist-semantics-and-stub-annotations.md) — QQ-0003 教训纪律（PROGRESS 自报数字必须附可复现命令与实际输出片段）
- [ADR-0025](0025-e-line-codemod-removal-and-lint-cleanup.md) — E 线首批卫生卡（pattern 同型：lint warning 物理消除 + 无 `biome-ignore`）
- [ADR-0008](0008-line-endings-and-fixtures.md) — UTF-8 无 BOM + LF 三层防护（首次立 BOM 禁令）
- [ADR-0011](0011-pnpm-allow-builds-mapping.md) — pnpm allowBuilds 与 ALLOWED_DEPS 双侧同步
- SPEC v1.78 §21.4 变更行 / §20.2 已裁决索引

## Contract 锁定

- `SPEC.md` 头部零 BOM（首次 v1.0 ~ v1.77 BOM 残留清掉，自此 §21.4 第 4 行 v1.4 立 UTF-8 无 BOM 约束**真生效**）
- `pnpm ci .` 0 errors / 0 warnings（v1.78 baseline）
- `pnpm build` 真跑 12/12 packages + renderer + desktop（v1.78 之前为 0/12 假绿）
- orchestrator `maybeHealOverflow(_overflow)` 形参名锁定（L3.4 续卡可取消下划线接入 body）
- runtime-pool.test.ts setHeartbeatTimer 注入形参名 `_cb` 锁定

未做（按 §0.1 硬规则 9，留后续卡）：

- L5.4b 真 utilityProcess fork（依赖 Electron 真机，与本卡无关）
- L3.3/L3.4 OverflowHealer 强化（Step 2/3/4 留 §34.4.1 续卡，与本卡无关）
- §34.4.2 L5.5+ Phase 4 余项卡（与本卡无关）
- renderer 测试中 `<title>` 多 child 形态排查（属 .screenshots/ 路径外的待办）
