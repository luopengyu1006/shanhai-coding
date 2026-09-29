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

### QQ-0004 · 仓库 `git init` 与根目录临时产物处置 — ✅ 已裁决（见「已裁决」表 ADR-0025）

（QQ-0004 全部 4 个子项 (a)(b)(c)(d) 已于 2026-09-29 裁决完成，移入下方「已裁决」表 ADR-0025 行。原始问题描述保留在 git 历史中——本节仅作行级 placeholder 以保持 §20 编号连续性。）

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
| QQ-0006 | 两处「静默假实现」：`ApiEmbeddingAdapter` 恒返回常量向量（余弦相似度恒 1，语义检索静默产出无关结果）+ `NOOP_RG_ADAPTER_FACTORY` 空 generator（lexical 通道恒 0 命中） | **(a)+(b)+(c) 全部采纳**（2026-09-27 裁决）：两处立即接真（rg 真实 spawn + `--json` NDJSON 流式解析 + PATH 三层定位 + 版本探测；API embedding 真实 `POST /v1/embeddings` + 维度校验抛错不填充 + L2 归一化 + 分批保序；local ONNX 留 M6-04）；占位路径**物理删除**（`placeholderVector` / `NOOP_RG_ADAPTER_FACTORY`），缺 transport 抛 `ConfigInvalidError`（不默认接 undici，杜绝静默降级）；三条负向退化断言入测试 + §21.3 新增「embedding 退化向量」发布红线。SPEC v1.10；`M2-13` 脚注移除，`M0-14`/`M3-02`/`M3-05` 脚注保留（二进制三平台放置、local ONNX、生产装配未完成） | [ADR-0018](adr/0018-eliminate-silent-placeholder-implementations.md) |
| QQ-0004 | 仓库 `git init` 与根目录临时产物处置 + `scripts/` 一次性 codemod 残留 + 12 条 lint warning 残留 | **(c) 采「删除」（2026-09-29 E-1 裁决）**：5 个一次性 codemod 全仓 grep 无 import 引用后**物理删除**（`add-run-imports.ts` / `add-run-to-tests.ts` / `fix-ts4111.ts` / `fix-ts4111-v2.ts` / `fix-validate-returns.ts`）；`scripts/check-boundaries.ts` 仍按既有 ALLOWED_DEPS 把 `scripts/` 排除在外，删除不破 §3.2。**(d) 采「改源码消 warning + 不补 build.ts + `biome ci` 漂移收口」（2026-09-29 E-2 裁决）**：12 条 lint warning（`noNonNullAssertion × 9` + `noTemplateCurlyInString × 2` + `noArguments × 1`）**全部改源码**（不加 `biome-ignore`，延续 §13.4 / DEC-01 §14 纪律）——三类类型断言偏好 + `for-of entries` 根除 + 字符串拼接避 `${...}` + `arguments[0]` 改 `ctx.services`（修复潜在 latent bug：`tools-builtin` 唯一 `arguments[]` 用法，artifactReadTool 永远走错分支）；`scripts/build.ts` **不补**——`pnpm build` 已能覆盖；root `package.json` `lint` 脚本 `biome check .` → `biome ci .`（与 §19 `M0-16` 字面对齐，warn 亦阻断 CI）。SPEC v1.17 + §3.1 `scripts/` 目录树注释更新 + §20.2 ADR-0025 登记 | [ADR-0025](adr/0025-e-line-codemod-removal-and-lint-cleanup.md) |
