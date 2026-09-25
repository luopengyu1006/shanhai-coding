# QUESTIONS · 待人类裁决事项

本文件登记实现过程中发现的、规格未覆盖或自相矛盾的问题（`SPEC.md` §0.1 第 1 条、§21.2）。
每条问题在获得裁决前，实现方应继续推进最不具争议的部分，并在 `PROGRESS.md` 中把受影响任务卡标记为 `blocked`。

裁决后必须按 ADR-0001 的四步流程处理：写 ADR → 回写 SPEC.md → 更新 §20.2/§20.3 → 递增文档版本。

---

## 待裁决

### QQ-0002 · `.vscode/extensions.json` 是否纳入版本控制

- 提出时间：2026-09-23
- 提出时机：执行 `M0-01`（编写 `.gitignore`）
- 阻塞任务卡：无

**问题**

`.gitignore` 当前忽略 `.vscode/*` 但保留 `!.vscode/extensions.json`。项目主力开发方式是 LLM 驱动 + Electron，团队是否统一使用 VS Code 未知。保留该例外意味着未来可能提交一份无人维护的推荐扩展清单。

**倾向**：保留例外（成本为零，且 CodeMirror / Biome / Vitest 确有对应扩展值得推荐）。若确认不使用 VS Code，可移除该例外。

---

### QQ-0003 · `pnpm verify` 全红：`SPEC.md` §19 已勾选的 111 项是否回退

- 提出时间：2026-09-24
- 提出时机：执行 `AUDIT-01`（文档 vs 代码全量校真，见 `PROGRESS.md` 文首「当前状态快照」）
- 阻塞任务卡：**全部后续任务卡**（§0.5 DoD 第 1 条要求 `pnpm verify` 全绿）

**问题**

2026-09-24 实测：`pnpm lint` 84 errors、`pnpm typecheck` **728 个去重错误 / 107 文件 / 12 包全中**、`pnpm test` **293 用例失败**、`apps/renderer` **0 个用例被执行**、`plugins` 无测试文件。而 `SPEC.md` §19 中 `M0`（16 卡 + 5 项验收 = 21）、`M1`（34 卡 + 8 项验收 = 42）、`M2`（21 卡 + 6 项验收 = 27）、`M3-05`~`M3-21`（17 卡）+ `M3` 验收 4 项 = 21，**合计 111 项已勾选 `[x]`**（全表另有 84 项未勾选，分布在 `M3-01`~`M3-04` + `M3` 验收 2 项 + `M4` 27 + `M5` 29 + `M6` 22）。`PROGRESS.md` 对应流水行还写着「`pnpm -r typecheck` EXIT=0（12 包全过）」。

按 §21.4「禁止代码与文档不一致但没人管」，必须二者取一。这不是实现方能自行裁决的：回退勾选等于宣告 M0–M3 未完成，会改变里程碑基线。

**三个备选方案**

| 方案 | 做法 | 优点 | 代价 |
|---|---|---|---|
| A（推荐） | **保留 §19 勾选不动**，另立一组 `FIX-01`~`FIX-04` 修复卡（对应「当前状态快照」§9 的 P0~P3），并在 §19 加一条脚注声明「勾选记录的是任务卡的实现交付范围，构建健康度以 `PROGRESS.md` 当前状态快照为准」 | 不重写历史，里程碑基线稳定；修复工作有独立可追踪的卡 | 相当于承认 §0.5 DoD 第 1 条历史上未被严格执行，需 ADR 记录这一口径变更 |
| B | 把所有无法举证「`pnpm verify` 全绿」的卡回退为 `[ ]`，修完再逐张重新勾选 | 文档与代码严格一致 | 需回退 111 项勾选 + 重写 SPEC 版本号与 §21.4 变更行；里程碑进度视觉上归零 |
| C | 只回退**功能实为 stub** 的卡（`M0-14` ripgrep、`M2-10` 文件监听、`M3-02`/`M3-04`/`M3-05` 语义通道、`M1-19`/`M1-21` desktop 进程隔离），其余保留 | 精确对应「声称 done 但不可用」的 9 处 | 需要为每张卡写清回退理由，且仍需 A 或 B 处理编译错误 |

**倾向**：**A + C 组合**——保留勾选、另立 `FIX-*` 修复卡推进 P0~P3；同时把 C 列出的 9 处 stub 在 §19 对应卡后加 `（部分：见 PROGRESS 当前状态快照 §4）` 脚注，并把 §19 M3 验收清单中「语义检索能命中同义实现」一项回退为 `[ ]`（该项在 API embedding 返回常量向量的前提下不可能通过）。需按 ADR-0001 写一份 ADR 记录此裁决。

**一条加重情节的旁证**：`tsconfig.base.json` 未设 `noEmitOnError`，故 TS 报错时仍会 emit 声明文件。实测 `tools-builtin/dist/registry.d.ts` 的 re-export 路径与当前**已损坏**的 `src/registry.ts` 错位方式完全一致，说明这批错误在上次构建时就已存在——即历史流水中的「`pnpm -r build` EXIT=0（12 包全过）」「typecheck EXIT=0」很可能是**从未真正核验过的记录**，而非「曾经绿过后来被改坏」。这直接影响方案选择：若采信此判断，则 B（全量回退）在事实层面更诚实，但代价也更大；A 的价值在于把有限精力导向修复而非重写文档。**建议裁决时一并确认：是否要求今后所有 PROGRESS 流水行必须附带可复现的命令与实际输出片段，禁止只写「EXIT=0」。**

---

### QQ-0004 · 仓库 `git init` 与根目录临时产物处置

- 提出时间：2026-09-24（`PROGRESS.md` 自 2026-09-23 `M0-03` 起即列为「遗留」，至今未处理）
- 提出时机：执行 `AUDIT-01`
- 阻塞任务卡：`FIX-01`（P0 第 1 条）；间接阻塞全部修复工作

**问题**

1. **仓库至今未 `git init`**（`git rev-parse` 返回 `fatal: not a git repository`）。后果：① ADR-0001 规定的「ADR 一经采纳即为不可变历史」**无法执行**；② `.gitattributes`（ADR-0008 三层行尾防护）与 `.gitignore` **完全不生效**；③ 修复 728 个类型错误的过程**没有任何回滚安全网**，改坏即不可恢复。
2. **根目录堆积 9 个未被忽略的临时 `.txt`（共 173 KB）**：`test-output.txt`(108 KB)、`lint-out.txt`(17.7 KB)、`lint.txt`(17.5 KB)、`d.txt`(16.8 KB)、`lintout.txt`(7.0 KB)、`test-output2.txt`(6.0 KB)、`rt-test.txt`(1.9 KB)、`rt2.txt`(1.9 KB)、`test-out3.txt`(0 B)。`.gitignore` 含 `*.log` 与 `tmp/`，但**不含根目录 `*.txt`**，一旦 init 会被整体提交。另有 **43 个 `*.log`（共 412 KB）** 已被 `*.log` 规则覆盖、不会入库，但同样应清理。
3. **`scripts/` 混入 5 个一次性 codemod**（`add-run-imports.ts`、`add-run-to-tests.ts`、`fix-ts4111.ts`、`fix-ts4111-v2.ts`、`fix-validate-returns.ts`），不属 §3.1 规范的 `scripts/` 内容（规范只列 `download-binaries.ts` 与 `build.ts`）；而规范要求的 **`build.ts` 反而缺失**。

**需裁决**

- (a) 是否现在执行 `git init` + 首次提交？（`PROGRESS.md` 原记录为「等待人类明确指示后再执行 init 与首次提交」）
- (b) 首次提交前是否先清理根目录临时产物，还是先原样提交一个「审计基线」commit 再清理？
- (c) 5 个一次性 codemod 是删除、移入 `scripts/codemods/`（需同步修 §3.1 目录树），还是保留在原位？其中 `fix-ts4111-v2.ts` 对 `FIX-02`（RC-3 的 300 处 TS4111）仍有复用价值。
- (d) 是否需要补 `scripts/build.ts`（§3.1 规范要求但缺失）？

**倾向**：(a) 立即 init；(b) 先补 `.gitignore`（加 `tmp-*`、`/*.txt` 并保留 `!docs/**/*.txt` 之类白名单）再提交，避免噪声进历史；(c) 移入 `scripts/codemods/` 并同步 §3.1；(d) 暂不补，`pnpm build` 已能覆盖，若补则须写清与 `tsc -b` 的分工。

**裁决进度（2026-09-24，`FIX-01` 执行时）**

| 子项 | 状态 | 结果 |
|---|---|---|
| (a) `git init` | ✅ 已裁决并执行 | 已 init 到 `main` 分支，基线 commit **`1f1717c`**（347 文件；不含 `node_modules` / `dist` / `tmp` / `*.tsbuildinfo`） |
| (b) 清理与提交顺序 | ✅ 已裁决并执行 | 采「先清理再提交」：`.gitignore` 补 `/tmp-*`、`/*.txt`、`/*.log` 三条仅根目录规则；9 个 `.txt` + 43 个 `.log` 共 52 个文件**移入 `tmp/archive-20260924/`（未删除，可还原）**；同时剥离 177 个源文件的 BOM |
| (c) 5 个一次性 codemod 的去留 | ⏳ **仍待裁决** | 未动。注意 `fix-ts4111-v2.ts` 对 `FIX-02`（RC-3 的 300 处 TS4111）有复用价值，裁决前建议保留原位 |
| (d) 是否补 `scripts/build.ts` | ⏳ **仍待裁决** | 未动 |

> 因 (c)(d) 未决，本条**不移入「已裁决」表**；且按 ADR-0001 流程，(a)(b) 的执行属卫生处理、未改变任何规范性定义，故本轮未写 ADR。若后续裁决 (c) 需要改 §3.1 目录树，则必须补 ADR 并递增 SPEC 版本号。

---

### QQ-0005 · `ALLOWED_DEPS` 与 `SPEC.md` §3.2 依赖图不一致（含 `telemetry ↔ kernel` 真实循环）

- 提出时间：2026-09-24
- 提出时机：执行 `AUDIT-01`，发现 `pnpm check:boundaries` 是「假绿」（入口守卫在 Windows 下永不匹配，主逻辑从未执行）；绕过守卫直接调 `checkBoundaries()` 得到 **17 条违规**
- 阻塞任务卡：`FIX-01`（P0 第 2、5 条）、`M0-06` 的有效性

**问题**

`scripts/check-boundaries.ts` 的 `ALLOWED_DEPS` 把 `desktop`、`telemetry`、`retrieval` 一律钉死为 `['contracts']`，而 §3.2 的依赖图是：

```
contracts ← 所有包
   ├── config, telemetry, storage      （基础设施层，可被上层依赖）
   ├── guard, retrieval, providers, plugins
   ├── tools-builtin
   └── kernel
        ├── cli, desktop               ← 图中明确允许 desktop → kernel
```

实测 17 条违规可分三类，**性质完全不同**：

| 类别 | 违规 | 判定 |
|---|---|---|
| ① 真实循环（必须改代码） | `telemetry → kernel`（`eval/runner.ts:11`），而 §3.2 允许 `kernel → telemetry` | **真违规**。Eval runner 直接 `import { makeNoopSnapshot } from '@shanhai/kernel'`，形成循环。应改为依赖注入：由 kernel 或 desktop 侧提供 eval 装配，telemetry 只暴露纯 runner 接口 |
| ② 脚本未跟随规格更新（应改 `ALLOWED_DEPS`） | `desktop → kernel / storage / guard`（`runtime-bootstrap.ts`，即 M1-21 的 DI 容器装配）；`retrieval → storage`（M3-01 引入的 `VectorIndexRepository`） | §3.2 图中 `desktop` 与 `cli` 同层、允许依赖 `kernel`；`storage` 属基础设施层、允许被上层依赖。故这两项**符合 §3.2 图但不符合脚本表**，属 `M0-06` 交付后未随 M1-21 / M3-01 维护 |
| ③ 声明缺失（应改 `package.json` / `tsconfig.json`） | `telemetry` 的 `references` 与 `dependencies` 各缺 `kernel`/`providers`/`storage`/`tools-builtin` 4 项 | 是 ① 的连带产物；①解决后 `telemetry` 只剩 `contracts`，此项自动消失 |

同时 `telemetry → providers / storage / tools-builtin` 三项介于 ① 与 ② 之间：Eval runner 需要 `MockProvider`、`openDb`、`readFileTool` 才能跑离线评测。若按 §3.2「telemetry 是基础设施层」严格执行，则 **Eval runner 不应放在 telemetry 包内**。

**需裁决**

- (a) `ALLOWED_DEPS` 按 §3.2 图放宽（`desktop: ['contracts','config','telemetry','storage','guard','retrieval','providers','tools-builtin','kernel']`、`retrieval: ['contracts','storage']`）并同步 §3.2 文字？
- (b) Eval runner 的归属：留在 `telemetry`（则须放宽 telemetry 的允许依赖，破坏分层）、移到 `kernel`（kernel 已允许依赖 telemetry，但 eval 是测试基建，放内核不妥）、还是**新建 `eval/` 顶层项目**（§3.1 已有 `eval/{datasets,reports}` 目录，可扩为一个 workspace 项目，允许依赖任意包）？
- (c) 三处入口守卫（`check-boundaries.ts:190` / `ci-guard.ts:150` / `download-binaries.ts:39`）的 Windows 失效属**明确缺陷**，无需裁决即可修；但是否同时给 `scripts/check-boundaries.test.ts` 补一条「入口守卫在 Windows 路径形态下必须命中」的回归测试，以防再次假绿？

**倾向**：(a) 是，按图放宽并回写 §3.2 文字；(b) 新建 `eval/` workspace 项目（最干净，且与 §3.1 既有目录吻合），`telemetry` 回归纯日志/trace/metrics；(c) 必须补回归测试——这是本项目第三次踩「退出码 0 ≠ 检查生效」（前两次为 ADR-0007、ADR-0011），应升级为 §0.1 硬规则 10 的一条明确子条款：**所有 Node 入口脚本的 `import.meta.url` 守卫必须用 `pathToFileURL` 且有跨平台单测覆盖**。此条建议写入 ADR。

**裁决进度（2026-09-24）**：人类选择「**只让门禁说真话**」，即本轮不追求 `check:boundaries` 转绿，只求它诚实。

| 子项 | 状态 | 结果 |
|---|---|---|
| 入口守卫缺陷（无需裁决部分） | ✅ 已修 | 3 处守卫改用新抽出的 `scripts/is-main-module.ts` 的 `isMainModule()`；附 `scripts/is-main-module.test.ts` 14 个跨平台用例（Windows 上 18 passed / 5 skipped）。修后 `check:boundaries` 如实报出违规、`ci:guard` 三条守卫首次真实执行 |
| (a) 按 §3.2 放宽 `ALLOWED_DEPS` | ✅ 已执行（**代码侧**） | `desktop: ['contracts','storage','guard','kernel']`、`retrieval: ['contracts','storage']`；违规 17 → **13** |
| (a) 回写 §3.2 文字 | ⏳ **未做** | `SPEC.md` 本轮零字节改动。§3.2 的图本身已允许这两条边，属脚本未跟随，故严格说无需改图；但若要显式写明「同层不得互相依赖」以覆盖 `retrieval → providers`，则需改 §3.2 并递增版本号 |
| (b) `telemetry ↔ kernel` 真循环 / Eval runner 归属 | ⏳ **仍待裁决，本轮不解** | 13 条违规（`telemetry` 12 + `retrieval → providers` 1）已锁进 `scripts/check-boundaries.test.ts` 的**棘轮基线**：新增违规立即失败、总数只减不增、修好后须同步删减清单否则第 3 个用例报警。`pnpm check:boundaries` 因此保持退出码 1，属预期 |
| (c) 跨平台回归测试 | ✅ 已做 | 除 `is-main-module.test.ts` 外，另修 `scripts/vitest.config.ts` 的 `include` 白名单（原只列 `check-boundaries.test.ts`，导致 **`ci-guard.test.ts` 自 M0-16 交付以来从未被执行**）→ 改为 `['*.test.ts']` |
| 升级为 §0.1 硬规则 10 子条款 + 写 ADR | ⏳ **待办** | 建议条目：「所有 Node 入口脚本的 `import.meta.url` 守卫必须走统一的 `isMainModule()`，禁止就地拼 `file://` 字符串；且必须有覆盖 Windows 路径形态的单测」。需按 ADR-0001 新建 ADR 并回写 §0.1 |

> **P0 期间额外发现（与本条同源，同属「Windows 专属假绿」）**：`ci-guard` 的 `guardPnpmConfig` 用 `execFileSync('pnpm', ...)`，在 Windows 上报 `spawnSync pnpm ENOENT`（`pnpm` 是 `.cmd` 垫片），而 Node ≥ 20.12 出于 CVE-2024-27980 又禁止无 `shell` 地 spawn `.bat`/`.cmd`。即**入口守卫修好后这条守卫在 Windows 上依然过不了**。已修（仅 win32 加 `shell: true`，参数全为静态字面量故无注入面），并对三条守卫逐条做了反向验证（造 `.npmrc` → `[no-project-npmrc]` 报错退出 1；造 BOM 探针文件 → `[utf8-no-bom-no-crlf]` 报错退出 1；还原后退出 0）。证据见 `PROGRESS.md` §10.4。

---

### QQ-0006 · 两处「假实现」的处置：API Embedding 与 ripgrep 适配器

- 提出时间：2026-09-24
- 提出时机：执行 `AUDIT-01`
- 阻塞任务卡：`M3-02` / `M3-04` / `M3-05` / `M2-13` 的验收有效性；§21.3 发布红线（`embedding.prefix_violation` 与向量维度三向校验均依赖真实 embedding）

**问题**

两个被记为 `done` 的能力实际是占位，且**占位方式会静默产出错误结果**（比抛错更危险）：

1. **`ApiEmbeddingAdapter.embed()` 恒返回常量向量**。`packages/providers/src/embedding/prefix.ts:202-203` 即使调用方注入了 `fetchImpl`，实现体仍是 `return inputs.map(() => this.placeholderVector())`（全 `1/√dims`）。后果：所有向量互相余弦相似度为 1，语义检索会**返回一批看起来合理但完全无关的结果**，且不报任何错。同文件 L150 的注释声称「未传 fetch 则抛 unimplemented」，与实现不符。
2. **`NOOP_RG_ADAPTER_FACTORY.search()` 是空 generator**。`packages/retrieval/src/rg/ripgrep.ts:95-112` 的 `version()` 返回 `'0.0.0-placeholder'`；`locateRipgrep()` 只做路径探测，从不 spawn 子进程。后果：`retrieval_search` 的 lexical 通道恒返回 0 命中，三通道融合实际只剩 syntax 一路。`M0-14` 的验收要点是「三平台可执行」，与此不符。

**需裁决**

- (a) 是现在就接真（`ApiEmbeddingAdapter` 补真实 `fetch`；`RgAdapter` 补 `child_process.spawn` + `--json` 解析），还是先把 §19 中 `M0-14` / `M3-02` 的勾选回退、按里程碑顺序排到 `M6-03` / `M6-04`？
- (b) 若暂不接真，是否至少把「静默返回占位结果」改为**显式抛错或返回 `degraded` 标记**？`retrieval` 侧已有 `degradationReason: 'backend_unavailable'` 的契约（M3-05 落地），但 embedding 侧没有任何降级信号，调用方无从判断结果是否可信。
- (c) 是否给这两处加一条 §15.5 风格的**负向断言测试**（「若 embed 返回的所有向量两两余弦相似度均为 1，则测试失败」），防止占位实现被误当成真实能力？

**倾向**：(a) `RgAdapter` 现在就接真（纯 `child_process`，无新依赖，且 lexical 通道是检索的基座）；`ApiEmbeddingAdapter` 的真实 `fetch` 也现在接（`undici` 已在 `providers` 使用），但 **local ONNX 通道按原计划留到 `M6-04`**（需 `onnxruntime-node` + 模型下载器）。(b) 必须加：在未接真之前，占位实现必须抛 `ShanhaiError` 而非返回常量向量，否则违反 §0.4「不得吞异常」的精神。(c) 加，并把该断言写入 §21.3 发布红线。

---

### QQ-0007 · `useLiteralKeys`（Biome recommended）与 `noPropertyAccessFromIndexSignature`（tsconfig）规范性互斥

- 提出时间：2026-09-24（首次登记于 `FIX-06` commit `3c96a1d` message）；**2026-09-25 补录进本文件**——登记与补录之间的漂移经过见 `PROGRESS.md` §12.5 第 1 条
- 提出时机：执行 `FIX-06`（P1-d，清零 300 处 TS4111）
- 阻塞任务卡：无硬阻塞（info 级诊断不使门禁失败）；软阻塞阶段 1 lint 清理的方向选择，以及 403 处括号访问是否回改为具名 Row 类型的决策

**问题**

`SPEC.md` §3.3 内的两个规范性代码块对同一代码形态的要求**互斥**：

1. **tsconfig 模板**（SPEC.md L448，磁盘 `tsconfig.base.json` L12 与其逐字一致）：`"noPropertyAccessFromIndexSignature": true` —— `Record<string, unknown>` 等索引签名对象的属性访问**必须**用 `obj['prop']`，点号访问报 TS4111。该开关是 ADR-0009 九个严格开关之一，M0-02 靶场曾反向验证其生效。
2. **biome.json 模板**（SPEC.md L540，磁盘 `biome.json` L29 与其逐字一致）：`"preset": "recommended"` —— 含 `lint/complexity/useLiteralKeys`，要求相反：能写成 `obj.prop` 的**不得**写 `obj['prop']`。

即：对索引签名对象，tsc 强制括号、Biome 推荐点号，**二者不可能同时满足**。

**现状（2026-09-25 实测）**

- `FIX-06` 按 tsc 一侧执行：28 文件 403 处 `obj.prop` → `obj['prop']`（TS4111 301 → 0，typecheck 由此走向全绿）；`FIX-11` 又按全库惯例新增 1 处（`process.env['SHANHAI_USER_DATA']`），合计 **404 处**。
- 这 404 处表现为 `useLiteralKeys` 诊断，**info 级**：实测 `pnpm lint`（`biome check .`）与 `biome ci . --reporter=summary` 均将其计为 `404 infos` 而非 error（ci 模式下亦未升级），**不阻断门禁**。当前 lint 的 78 errors 属另一批规则（`noExcessiveCognitiveComplexity` 57 + `noAssignInExpressions` 14 等），与本条无关。
- `biome.json` 与 SPEC 规范块逐字一致，按 §0.1 硬规则 1，实现方**不得单方面改动任何一侧**。
- 注意：`PROGRESS.md` §11.5 P1-d 原本建议「优先把 `Record<string, unknown>` 换成具名 Row 类型而非改 `['x']` 下标」，`FIX-06` 实际选择了下标方案（更快且机械可验证），与本条 (c) 选项的关系需裁决时一并权衡。

**需裁决（三选一或组合）**

- (a) `biome.json` 显式 `"complexity": { "useLiteralKeys": "off" }` —— 改 §3.3 规范块 + 写 ADR + 递增 SPEC 版本号；404 条诊断清零，括号访问正式成为全库约定。
- (b) tsconfig 去掉 `noPropertyAccessFromIndexSignature` —— 削弱 ADR-0009 九开关之一（该开关正是防「索引签名对象被当具名类型误用」的类型安全防线），需 ADR 部分推翻 ADR-0009 结论。
- (c) 维持双规则，把高频 `Record<string, unknown>` 行对象替换为**具名 Row 类型**（如 `MemoryRow`、`EventRow`——storage 已有先例），具名类型不受索引签名约束，可全部还原点号访问；需预算 404 处回改 + 逐文件定义 Row 类型。

**倾向（补录方，供裁决参考）**：短期 (a)——显式关闭 `useLiteralKeys` 并写 ADR，一次消除 404 条噪声（info 虽不阻断，但长期堆积会淹没真实信号，重演「退出码 0 ≠ 没问题」）；中期对错误密集文件（`storage/src/repos/memory-repository.ts` 44 处、`tools-builtin/src/fs-tools.ts` 56 处）渐进落实 (c)，每还原一个文件即减少一批 info，可做成棘轮。**不推荐 (b)**：它降低的是类型安全下限，而 (a)/(c) 降低的只是风格一致性上限。

---

### QQ-0008 · `SnapshotPort` 宽版（contracts 现状）vs §11.5 窄版（规范正文）

- 提出时间：2026-09-24（首次登记于 `FIX-08` commit `11785f8` message）；**2026-09-25 补录进本文件**——登记与补录之间的漂移经过见 `PROGRESS.md` §12.5 第 2 条
- 提出时机：执行 `FIX-08`（P1 收尾，统一 SnapshotPort 双份定义）
- 阻塞任务卡：`M5-01` / `M5-03` / `M5-04`（ShadowGit 全量实现、端口切换、checkpoint 工具组）的设计基线；§21.4「禁止代码与文档不一致但没人管」

**问题**

1. **SPEC §11.5（L2994-3008，规范性）**定义的 `SnapshotPort` 是**窄版四成员**：`backend` / `isReady` / `capture` / `restore`。设计意图：写操作工具只依赖「打快照 + 还原」的最小面。
2. **`packages/contracts/src/types/snapshot.ts` L13-33** 的 `SnapshotPort` 多出两个成员：`list()`（注释「M5-04：checkpoint_list 工具需要」）与 `diff()`（注释「M5-04：checkpoint_diff 工具需要」）。
3. **`FIX-08` 事实上采纳了宽版**：kernel `tool-pipeline.ts` 原内嵌一份窄版 `SnapshotPort`（5 处 TS2739 的根因），为消除双份定义已改为 `export type { SnapshotPort } from '@shanhai/contracts'` 转发（L14-15 注释：「§11.5 的 SnapshotPort 唯一权威定义在 contracts；此处仅转发，避免双份定义漂移」）。**但 §11.5 规范正文仍是窄版**——实现偏离规格，属 §21.4 必须消除的不一致。

**补录核验补充（2026-09-25 发现，非原 commit 登记内容，建议并入同一次裁决）**

同文件 `ShadowGit` 接口（`snapshot.ts` L42-57）相对 §11.5 规范块（SPEC L3013-3020）亦有签名漂移：

| 成员 | SPEC §11.5 | contracts 现状 |
|---|---|---|
| `snapshot()` 返回 | `Promise<CheckpointId>` | `Promise<Checkpoint>` |
| `diff()` 参数 | `(from, to)` | `(from, to, workspaceRoot)` |
| `restore()` 参数 | `(checkpointId, opts)` | `(checkpointId, workspaceRoot, opts)` |
| `gc()` 参数 | `(keepDays, keepMax)` | `(workspaceRoot, keepDays, keepMax)` |

contracts 版为全部方法追加了 `workspaceRoot`（与快照库按 `<userData>/shadow-git/<projectKey>/` 隔离的存储布局一致），`snapshot()` 返回值放宽为完整 `Checkpoint` 对象。

**需裁决**

- (a) **回写 SPEC 采纳现状**：把 §11.5 的 `SnapshotPort`（加 `list`/`diff`）与 `ShadowGit`（含 `workspaceRoot` 参数与 `Checkpoint` 返回值）两个代码块改为 contracts 现版本 + 写 ADR + 递增版本号。依据：M5-04 验收明确要「快照时间线 UI + diff 预览」，查询能力本就是快照体系的一部分；且 `FileBackupSnapshot` 的 `list()` 已是真实实现（扫描 `_manifest.json`，`file-backup-snapshot.ts` L114-153）、`diff()` 是显式降级实现（返回受影响 path 列表而非精确 diff，L156 起）——宽接口在两个后端上都**非纯占位**。
- (b) **改回窄版 + 另立查询端口**：`SnapshotPort` 还原 §11.5 四成员；`list`/`diff` 拆出独立 `CheckpointQueryPort`，仅 `checkpoint_list` / `checkpoint_diff` 工具与时间线 UI 依赖它。依据：接口隔离——写工具无需查询面，`DisabledSnapshotPort` 也不必携带空 `list`/`diff`。代价：contracts / guard / kernel / desktop 四包的实现与装配链需要重构。

**倾向（补录方，供裁决参考）**：(a)。理由：① 宽版已是事实标准且有两个后端的真实实现与测试覆盖（FIX-08~FIX-14 期间 guard 84/84、kernel 32/32 全绿均基于宽版）；② (b) 的接口隔离收益集中在「`DisabledSnapshotPort` 少两个空方法」，而重构要动四包装配链，代价大于收益；③ 漂移的 `ShadowGit` 签名（`workspaceRoot` 参数化）是存储布局的必然结果，回写规格比削足适履更诚实。裁决后按 ADR-0001 四步执行：写 ADR → 回写 §11.5 → 更新 §20.2/§20.3 → 递增版本号；**建议与 QQ-0003（勾选口径）及 vitest.workspace 漂移（`PROGRESS.md` §12.5 第 3 条）合并为同一批 SPEC 回写**，减少版本号抖动。

---

## 已裁决

| 编号 | 问题 | 裁决 | ADR |
|---|---|---|---|
| — | 包管理器版本与原生构建批准策略（`pnpm@9.15.0` 与实机 pnpm 11.17.0 冲突；pnpm 10+ 默认阻断构建脚本会导致 `better-sqlite3` 等静默未构建） | 锁 `pnpm@11.17.0` + 显式 `onlyBuiltDependencies` 白名单六项 | [ADR-0006](adr/0006-pnpm-11-and-native-build-allowlist.md) |
| — | pnpm 配置文件位置（`M0-01` 验收实证：项目级 `.npmrc` 被 pnpm 11 静默忽略，`engineStrict` 完全未生效，而 §3.3 却声称它是包边界的运行时保障） | 删除 `.npmrc`，配置集中到 `pnpm-workspace.yaml`（camelCase 键名）；反向验证证实 `engineStrict` 现已生效；§0.1 新增硬规则 10 作为流程防线 | [ADR-0007](adr/0007-pnpm-config-in-workspace-yaml.md) |
| QQ-0001 / SPEC `Q11` | `.gitattributes` 与 V4A 的 CRLF 测试夹具（静态夹具会被 git 归一化成 LF，导致 §9.3.7.7 的 CRLF 用例静默失效） | 三层防护：①`* text=auto eol=lf`；②`*.cmd`/`*.bat`/`*.ps1` 强制 `eol=crlf`，静态夹具用 `*.crlf-fixture` 等扩展名豁免；③**行尾类夹具一律运行时以二进制生成、不提交静态文件**，且断言前先校验夹具字节（如 `expect(raw.includes(0x0d)).toBe(true)`）。`.gitattributes` 已随 M0-02 创建 | [ADR-0008](adr/0008-line-endings-and-fixtures.md) |
| — | TypeScript 主版本与每包 tsconfig（`pnpm add` 解析出 `typescript@7.0.2` 与 `@types/node@26.6.2`；实测 **TS 7 已移除 `baseUrl`**，报 TS5102） | 采用 `typescript@^7.0.2`；`@types/node` 锁 `^22` 与 `engines.node` 下界对齐（否则类型面放行 Node 22 不存在的 API，运行时才崩）；**禁用 `baseUrl`**；包间引用走 pnpm 链接 + `exports` + project references 而非 `paths`；§3.3 固化 Node 侧与 renderer 两套每包 tsconfig 模板。靶场实证：九个严格开关 9/9 命中、composite + references 构建与增量正常 | [ADR-0009](adr/0009-typescript-7-and-per-package-tsconfig.md) |
