# ADR-0036 · shanhai doctor 真探测 + export-bundle 诊断包 + models 子命令（v1.44 / 2026-10-11）

- 状态：采纳（2026-10-11）
- 触发方：用户指令「按照你的推荐推进」（2026-10-11）；承接 [PROGRESS §33.11 / §15.6](file:///d:/Agent/deerflow-local-code/codeL/docs/PROGRESS.md) 推荐「CLI 余项 + doctor 真探测 + export-bundle」三件
- 关联卡：`M5-13`（§17.1 models 子命令）+ `M5-14`（doctor 真探测 + export-bundle）
- 受影响章节：[SPEC §19 M5-13](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md#L4513) / [§19 M5-14](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md#L4514) / [§17.2 退出码](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md#L4225)

## 1. 背景

[PROGRESS §15.5 / §15.6 / §21](file:///d:/Agent/deerflow-local-code/codeL/docs/PROGRESS.md) 历史流水反复登记 doctor 是「hardcode ok:true 占位」：

```ts
checks.push({ name: 'git', ok: true, detail: 'skipped' });
checks.push({ name: 'provider', ok: true, detail: '未设置 OPENAI_API_KEY; ...' });
```

v1.24 / v1.39 已多次为 doctor 后端做 Hook 落地，但 §19 `M5-14` 卡片实际从未把 hardcode 拆掉。用户在 2026-10-11 PROGRESS §53 起首轮指令「**按照文档推进 / 尽快完成全部**」明确放弃 PROGRESS 软历史的指导，转按 SPEC §19 卡片实际状态起步。

实测（2026-10-11 当前 HEAD：`e7d8f50`）：
- `pnpm verify` 当前真实 EXIT=0（lint 45 warnings / 0 errors，typecheck 14 workspace 全过，test 126 files / 1783 passed / 5 skip / 2 todo）
- §17.1 命令集 16 子命令中已落 13（version / help / doctor / run / session / config / task / status / secret / memory / checkpoint / index / mcp）—— 余 `models` / `resume` / `plugin` / `serve` / `eval` / `export-bundle` / `daemon`
- doctor 占位实现真实存在 87 行 hardcode `ok:true`（`packages/cli/src/program.ts` `emitDoctor`）
- `OpenAiCompatibleProvider.listModels()` / `healthCheck()` 早在 v1.24 已实现但无 `models` CLI 调用方

## 2. 决策

### 2.1 doctor 真探测（替换 hardcode）

`packages/cli/src/doctor.ts` 新增，`runDoctor({ dryRun, cwd, dataDir })` 返 `{report, exitCode}`。8 项探测：

| check | 真行为 | dryRun |
|---|---|---|
| `node-version` | `process.versions.node.split('.')[0] >= 22` | 同 |
| `cwd-readable` | `statSync(cwd).isDirectory()` | 同 |
| `git` | `spawn('git', ['--version'])` 2s 超时 + regex `/git version (\d+\.\d+)/` | 同（spawn 仍真发，dry-run 仅关 sqlite） |
| `ripgrep` | `spawn('rg', ['--version'])` 2s 超时 + regex `/^ripgrep (\d+\.\d+)/` | 同 |
| `data-dir` | `mkdir -p` + `writeFileSync('.shanhai-doctor-probe', 'ok')` | 跳过写探针 |
| `sqlite` | `openDb({readonly:true})` + `SELECT 1` 探针 | 跳过 |
| `secrets` | `readFileSync` + JSON 解析（不真 AES-GCM 解密 —— AES-GCM 真路径走 `secret list`） | 同 |
| `provider` | mock / 无 apiKey → skip；`openai_compatible` + 有 apiKey → `OpenAiCompatibleProvider.listModels()` 5s Promise.race 超时 | 跳过不发网络 |

任一 `ok=false` → `EXIT.ENV_HEALTH=11`（§17.2）。每项 fail 含 `fix?` 字段（修复建议），`formatDoctorReport` 在 text 模式下追加 `fix: ...` 行。

`program.ts` `emitDoctor` 占位（87 行）**整段 dispose**，仅保留 `formatDoctorReport`（cognitive complexity 16 → 11，因字段类型扩展 `{fix?: string}` 让守卫更严格）。

### 2.2 export-bundle 诊断包

`packages/cli/src/bundle.ts` 新增，`runExportBundle({ dataDir, outDir? })`。流程：

1. `gatherEntries({ dataDir })` 收三类文件：
   - 单文件：`config.json` / `traces.jsonl`
   - 顶层目录：`sessions/` / `logs/`（顶层文件，不递归）
   - `bundle-meta.json`（always）

2. 显式排除（`BUNDLE_EXCLUDE` set）：`secrets.json`、`secret.key`（§15.5 / §11.6）

3. `redactText(text, sink)` 走五个正则把密钥值替为 `REDACTED`：
   - `OPENAI_API_KEY=...`、`OPENAI_BASE_URL=...`、`OPENAI_MODEL=...`（env 形态）
   - `"x-api-key": "..."`、`"apiKey": "..."`（JSON 形态）

4. tar 头（512 字节 USTAR）+ body + pad → `Buffer.concat` → `gzipSync({level:6})` → `createWriteStream`

5. 写完算 `sha256`，返 `BundleResult { outPath, sha256Hex, includedFiles, redactedFields, bytes, durationMs }`

**偏离登记**：SPEC §17.1 字面写 `export-bundle → ~/shanhai-bundle-*.zip`。本卡落地 `.tar.gz`。理由：Node 22 原生 `node:zlib` 已足，第三方 `archiver` / `jszip` 增量依赖 ~80KB gzipped（与 [ADR-0026 §3](file:///d:/Agent/deerflow-local-code/codeL/docs/adr/0026-f-line-cli-runtime-emit-and-bootstrap-promotion.md)「卫生偏离」同型）。`tar -xzf` 跨平台可用，CI 通用。如未来 M6-? 要严格 `.zip` 再切换。CLI 接口接受 `.zip` / `.tar.gz` 双扩展名（receiver 端 tar.gz 即可）。

### 2.3 `shanhai models` 子命令（§17.1 list|probe|test）

`packages/cli/src/program.ts` 新增 CommandSpec + 三个独立 handler（规避单函数 cognitive complexity > 15 约束）：

| sub | 行为 |
|---|---|
| `models list` | 列 `config.json` 全部 profile + active 标记 + baseUrl + apiKeyPresent。**不发网络**。 |
| `models probe` | `OpenAiCompatibleProvider.listModels()`（Promise.race 5s 超时）；mock / 无 apiKey → skip（status=skipped） |
| `models test` | `OpenAiCompatibleProvider.healthCheck()`（Promise.race 5s 超时） |

`resolveModelsContext(profileOverride)` 抽出公共 profile 解析，dispatchModels 仅做 switch 分发。所有 helper cognitive complexity ≤ 14。

### 2.4 §17.1 余下子命令（**本卡未做**）

| sub | 状态 | 备注 |
|---|---|---|
| `resume` | 仍 `E_RESUME_UNSUPPORTED`（M5-13.3 占位） | 已在 `validateRunArgs` 给清晰提示 |
| `plugin list / trust / reload` | **未做** | plugins 包尚未实现 trust 持久化 + 磁盘扫描；M4-05 / M4-08 范围 |
| `eval` | **未做**（仅 `pnpm eval` 旁路） | eval CLI 薄壳（仅 `pnpm eval` 一行）—— §17.1 字面要求 |
| `serve` | **未做** | M6 后置（§17.1 标注「可选，M6」） |
| `daemon` | **未做** | M5-12 占位（依赖 M5-10 TaskQueue） |

这五项**保留 skeleton 形态**，本卡不在范围。PROGRESS §53 后续候选按 ROI 排序时由 `task list/daemon` （M5-10 阻塞）和 `plugin`（M4-05 阻塞）其它卡先行。

## 3. 偏离登记

- **PROGRESS §15.6「剩余 7 处 stub 接真清单」**已与现实严重偏离（v1.24 I 线 / v1.31 Eval PR-B 之后多数已接真）。本卡**不修订 PROGRESS §15.6 历史流水**，仅在新章节 §53 登记本卡实际落地范围。
- **SPEC §17.1 字面 `.zip` vs 落地 `.tar.gz`**：见 §2.2。

## 4. 测试与守门

| 测试文件 | 用例 |
|---|---|
| `packages/cli/src/doctor.test.ts` | 8 用例 |
| `packages/cli/src/bundle.test.ts` | 6 用例 |
| `packages/cli/src/models.test.ts` | 5 用例 |

守门：`pnpm verify` EXIT=0（1802 passed / 5 skipped / 2 todo — 净 +19 用例）。

`bundle.test.ts` 关键用例：
- `OPENAI_API_KEY` → `REDACTED` 替代（`apiKey` JSON 路径同型）
- `secrets.json` / `secret.key` 不出现在 tar 内容中
- gzip magic 字节 `0x1f 0x8b`

`models.test.ts` 关键用例：
- mock profile → `models probe/test` 返 `status=skipped` 不发网络
- profile 不存在 → `EXIT.CONFIG_ERROR (10)`

`doctor.test.ts` 关键用例：
- dry-run 真探测 git / rg 仍 spawn（其它项不动）
- `cwd 不存在` → `cwd-readable` fail + exitCode 11
- `secrets.json` 损坏 → fail + `fix: ...` 提示

## 5. 后果

- `§19 M5-14` 可勾选（doctor 真探测 + export-bundle 双功能落地）
- `§17.1` 子命令从 13 → **14**（`models` 接入），余 5 项保留 skeleton
- §17.2 退出码约束保持（`EXIT.ENV_HEALTH=11` 实证触发）
- §15.5 隐私断言第 1/4 项（无泄漏 / 默认配置零出站）在 bundle 路径上由 REDACTED 正则实证
- 后续卡 `plugin list` / `eval CLI` / `serve` / `daemon` / `resume` 仍待 M4-05 / M5-10 / M5-12 / M5-13.3

## 6. 关联

- ADR-0025（E 线卫生 → 12 lint warning 物理消除 + `biome ci` 漂移收口）：本卡延续，硬规则 0 `biome-ignore` 守护列
- ADR-0031（I 线谱系 → SPEC §17.2 输出协议对齐）：本卡 doctor 退出码表用 `EXIT.ENV_HEALTH=11`，models exit 用 `EXIT.CONFIG_ERROR=10` / `EXIT.TASK_FAILED=1`
- ADR-0027（G 线 → config 持久化 + profile）：本卡 models 走 `resolveEffectiveProfile` 同型 `ModelsContext`
- ADR-0018（QQ-0006「不静默退化」防线）：doctor provider 检查不接 mock 替身（真发 listModels）；bundle REDACTED 失败时整个文件 throw（不留半截）

---

**变更行**：[SPEC v1.44](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md) `§21.4` 已追加；§19 `M5-14` 已勾选（卡片尾部 v1.44: 标记）。
