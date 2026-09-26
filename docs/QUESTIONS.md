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
| (c) 5 个一次性 codemod 的去留 | ⏳ **仍待裁决** | 未动。**2026-09-26 更新**：`FIX-06` 已把 TS4111 清零，`fix-ts4111-v2.ts` 的复用价值已消失；5 个 codemod 的历史使命全部完成，「删除（git 历史可找回）」成为新的最低成本选项 |
| (d) 是否补 `scripts/build.ts` | ⏳ **仍待裁决** | 未动 |

> 因 (c)(d) 未决，本条**不移入「已裁决」表**；且按 ADR-0001 流程，(a)(b) 的执行属卫生处理、未改变任何规范性定义，故本轮未写 ADR。若后续裁决 (c) 需要改 §3.1 目录树，则必须补 ADR 并递增 SPEC 版本号。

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

**2026-09-26 关联更新**：QQ-0003 裁决（ADR-0014）已把 §19 M3 验收「语义检索能命中同义实现」回退为未勾选，并给 `M0-14` / `M2-13` / `M3-05` 等 8 张 stub 卡加「（部分）」脚注——本条的「文档侧诚实化」已部分完成；剩余裁决点是**接真策略本身**（现在接 vs 排期到 M6 + 是否加抛错护栏与负向断言）。

---

## 已裁决

| 编号 | 问题 | 裁决 | ADR |
|---|---|---|---|
| — | 包管理器版本与原生构建批准策略（`pnpm@9.15.0` 与实机 pnpm 11.17.0 冲突；pnpm 10+ 默认阻断构建脚本会导致 `better-sqlite3` 等静默未构建） | 锁 `pnpm@11.17.0` + 显式 `onlyBuiltDependencies` 白名单六项 | [ADR-0006](adr/0006-pnpm-11-and-native-build-allowlist.md) |
| — | pnpm 配置文件位置（`M0-01` 验收实证：项目级 `.npmrc` 被 pnpm 11 静默忽略，`engineStrict` 完全未生效，而 §3.3 却声称它是包边界的运行时保障） | 删除 `.npmrc`，配置集中到 `pnpm-workspace.yaml`（camelCase 键名）；反向验证证实 `engineStrict` 现已生效；§0.1 新增硬规则 10 作为流程防线 | [ADR-0007](adr/0007-pnpm-config-in-workspace-yaml.md) |
| QQ-0001 / SPEC `Q11` | `.gitattributes` 与 V4A 的 CRLF 测试夹具（静态夹具会被 git 归一化成 LF，导致 §9.3.7.7 的 CRLF 用例静默失效） | 三层防护：①`* text=auto eol=lf`；②`*.cmd`/`*.bat`/`*.ps1` 强制 `eol=crlf`，静态夹具用 `*.crlf-fixture` 等扩展名豁免；③**行尾类夹具一律运行时以二进制生成、不提交静态文件**，且断言前先校验夹具字节（如 `expect(raw.includes(0x0d)).toBe(true)`）。`.gitattributes` 已随 M0-02 创建 | [ADR-0008](adr/0008-line-endings-and-fixtures.md) |
| — | TypeScript 主版本与每包 tsconfig（`pnpm add` 解析出 `typescript@7.0.2` 与 `@types/node@26.6.2`；实测 **TS 7 已移除 `baseUrl`**，报 TS5102） | 采用 `typescript@^7.0.2`；`@types/node` 锁 `^22` 与 `engines.node` 下界对齐（否则类型面放行 Node 22 不存在的 API，运行时才崩）；**禁用 `baseUrl`**；包间引用走 pnpm 链接 + `exports` + project references 而非 `paths`；§3.3 固化 Node 侧与 renderer 两套每包 tsconfig 模板。靶场实证：九个严格开关 9/9 命中、composite + references 构建与增量正常 | [ADR-0009](adr/0009-typescript-7-and-per-package-tsconfig.md) |
| QQ-0003 | `pnpm verify` 全红：§19 已勾选的 111 项是否回退（含「历史流水 EXIT=0 记录很可能从未真正核验」的旁证） | **A+C 组合**（2026-09-26 裁决）：保留全部历史勾选；§19 前言增「勾选口径」脚注（构建健康度以 PROGRESS 快照为准）；8 张 stub 卡（M0-14/M1-13/M1-19/M1-21/M2-10/M2-13/M3-05/M3-08）追加「（部分：见 PROGRESS 当前状态快照 §4）」脚注；M3 验收「语义检索能命中同义实现」回退为未勾选；新纪律：PROGRESS 流水声称门禁通过必须附可复现命令与实际输出片段，禁止只写「EXIT=0」 | [ADR-0014](adr/0014-checklist-semantics-and-stub-annotations.md) |
| QQ-0005 | `ALLOWED_DEPS` 与 §3.2 依赖图不一致（含 `telemetry ↔ kernel` 真实循环 / Eval runner 归属 / 入口守卫 Windows 假绿） | **新建顶层 `eval/` workspace 项目**（`@shanhai/eval`）迁移 Eval runner，telemetry 回归 contracts-only；`retrieval → providers`（测试文件）以本地测试替身消除；棘轮基线清零（2026-09-26 实测 `pnpm check:boundaries` 13 → 0，EXIT=0）；§3.2 增补「同层不得互依 + eval 项目边界」规则；入口守卫统一 `isMainModule()` 升级为 §0.1 硬规则 10 子条款（含 Windows 路径形态单测要求） | [ADR-0015](adr/0015-eval-workspace-and-entry-guard.md) |
| QQ-0007 | `useLiteralKeys`（Biome recommended）与 `noPropertyAccessFromIndexSignature`（tsconfig，ADR-0009 九开关之一）规范性互斥，378 条 info 噪声 | **(a)+(c) 组合**（2026-09-26 裁决）：biome.json 显式 `"useLiteralKeys": "off"`（实测 info 清零、lint 保持 0 errors）；中期对下标访问密集文件（fs-tools 56 处、memory-repository 44 处）渐进以具名 Row 类型替换 `Record<string, unknown>`，棘轮式不回退（kernel 的 `LoosePart` 已示范修法）；**不采纳 (b)**（移除 tsconfig 开关会削弱类型安全下限） | [ADR-0016](adr/0016-use-literal-keys-off.md) |
| QQ-0008 | `SnapshotPort` 宽版（contracts 现状，多 `list`/`diff`）vs §11.5 窄版；`ShadowGit` 签名漂移（`workspaceRoot` 参数化 + `snapshot()` 返回 `Checkpoint`） | **(a) 回写 SPEC 采纳现状**（2026-09-26 裁决）：§11.5 两个规范块替换为 contracts 现版本；查询面并入端口的依据是 M5-04 验收（时间线 UI + diff 预览）且两后端均非纯占位；唯一权威定义在 `packages/contracts/src/types/snapshot.ts`，双侧修改必须同步；与 QQ-0003、vitest.workspace 漂移合并为同一批 SPEC 回写（v1.9） | [ADR-0017](adr/0017-snapshot-port-wide-version.md) |
