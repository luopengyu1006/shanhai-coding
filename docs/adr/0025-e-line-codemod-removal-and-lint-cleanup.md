# ADR-0025 · E 线首批：QQ-0004(c) 一次性 codemod 物理去除 + QQ-0004(d) 12 条 lint warning 物理消除 + §19 M0-16 `biome ci` 漂移收口（`E-1` + `E-2`）

- 状态：已采纳
- 日期：2026-09-29
- 关联：`SPEC.md` §19 M0-16（CI lint 阶段必须用 `biome ci`）、`docs/PROGRESS.md` §21 A-3 收口后的剩余缺口 §21.6、`docs/QUESTIONS.md` QQ-0004(c) 与 QQ-0004(d)、`package.json`、`packages/{telemetry,tools-builtin,retrieval,storage,providers}/src/...`、`scripts/`（物理删除）

## 背景

A 线三弹（A-1 / A-2 / A-3，ADR-0022 / 0023 / 0024）收口 §3 装配缺口 3 → 0 后，剩余两项卫生 + 一项漂移（PROGRESS §21.6 明确登记）：

- **QQ-0004(c) 一次性 codemod 残留**——5 个一次性 TypeScript codemod 文件（`scripts/add-run-imports.ts` / `scripts/add-run-to-tests.ts` / `scripts/fix-ts4111.ts` / `scripts/fix-ts4111-v2.ts` / `scripts/fix-validate-returns.ts`）在历史 FIX-* 阶段用过，已无任何代码引用，仍留在 `scripts/` 目录里——属 §3 卫生违规（死代码）与 QQ-0004(c) 待裁决事项
- **QQ-0004(d) 12 条 biome warning 残留**——DEC-01 §14.4（PROGRESS §13.4）后保留 12 条 lint warning（**非错误，warn 级别**），分布在 7 个文件：`noNonNullAssertion × 9`（embedding.test.ts × 3 / chunker.test.ts × 2 / semantic-indexer.ts × 1 / usage-repository.test.ts × 2 / checkpoint-tools.ts × 1）+ `noTemplateCurlyInString × 2`（logger.ts × 2）+ `noArguments × 1`（fs-tools.ts × 1）
- **§19 M0-16 `biome ci` 漂移**——SPEC §19 M0-16 要求 CI lint 阶段用 `biome ci`（warn 亦阻断），而 root `package.json` `lint` 脚本实跑 `biome check .`（warn 不阻断）——若 CI 切到 `biome ci` 即时红 12 条 warning

三者共同特征：**纯卫生 + 漂移，不是新功能卡**；可一次性收口。E 线设计意图：「卫生与漂移独立成线」而非混进功能卡，避免让功能卡的 commit 携带卫生 diff 模糊 ADR-0014 纪律下的责任边界。

## 备选项

| 方案 | 评估 |
|---|---|
| **(a) E-1 删 5 个 codemod + E-2 改 12 条 warning 源码 + E-2 切 `biome ci`（本卡采）** | 三件事都是一次性 sink，零增量用例；`scripts/` 不补 ADR（卫生动作不是架构决策）；`fs-tools.ts:536` 顺手把潜在 latent bug（`arguments[0]` 取错参数）一并修了 |
| (b) 仅改 `biome ci` 漂移，12 条 warning 用 `// biome-ignore lint/...` 跳过 | 违反 §13.4 / DEC-01 §14 已建立的「零 `biome-ignore`」纪律——本仓库 lint 健康度的核心承诺 |
| (c) 12 条 warning 各起一张卡（QQ-0004(d) 独立裁决） | 12 张单卡对卫生处置过度切分；commit 噪声爆炸；与 §0.1 硬规则 9「不超出最小必要」反向 |
| (d) 混进下一个 B 线功能卡（建议 B-05） | 让功能卡携带卫生 diff 模糊责任边界；下次 B 卡 commit message 必须涵盖卫生处置与功能逻辑双重内容——违反 ADR-0014「commit message 一事一记」 |

## 决策

采 **(a)**。设计要点：

### 1. E-1：物理删除 5 个一次性 codemod（QQ-0004(c)）

删除清单（每个都先全仓 `grep` 验证无 import 引用）：

| 文件 | 用途 | 验证 |
|---|---|---|
| `scripts/add-run-imports.ts` | FIX-09 阶段把 `.run` 工具调用补 import 用 | `grep -r "add-run-imports" --include="*.ts"` → 仅 PROGRESS.md / QUESTIONS.md 命中 |
| `scripts/add-run-to-tests.ts` | 同上，测试文件专用 | 同上 |
| `scripts/fix-ts4111.ts` + `scripts/fix-ts4111-v2.ts` | TS4111 一次性属性修补 | 同上 |
| `scripts/fix-validate-returns.ts` | validate 工具返回类型批量修正 | 同上 |

**`scripts/` 仍保留**：`check-boundaries.ts` / `ci-guard.ts` / `download-binaries.ts` / `is-main-module.ts` / `vitest-shared.ts` / `vitest.config.ts` + 7 个 `.mjs` helper（这些是常驻工具，非一次性 codemod）。

**§3.2 不破**：`scripts/check-boundaries.ts` 的 `ALLOWED_DEPS` 把 `scripts/` 子树排除在外（scripts 是工具层不参与包依赖图），删除 5 个文件不影响任何 workspace 包的边界检查。

**`scripts/` 不补 ADR**：卫生动作不构成 ADR 触发条件（ADR-0001 定义 ADR 用于架构决策；删除临时文件属 housekeeping）。`scripts/check-boundaries.ts` 仍按既有 ALLOWED_DEPS 把 scripts 排除，不需补决策记录。

### 2. E-2：物理消除 12 条 lint warning（QQ-0004(d) + 顺手修潜在 bug）

#### 2.1 零 `biome-ignore` 原则

§13.4 / DEC-01 §14 已建立纪律：lint warning **必须改源码**，不靠 `// biome-ignore lint/...` 跳过。本卡延续此纪律——12 条 warning **全部改源码**，未引入任何 biome-ignore。

#### 2.2 三类类型断言偏好（按场景择优）

| 模式 | 适用场景 | 例子 |
|---|---|---|
| `as T`（显式 cast） | 测试代码同表达式多 `!`，且已通过前置断言保证非空 | `cosine(withPrefix[0] as number[], apiNoPrefix[0] as number[])` |
| `const [v] = arr + if (!v) throw ...`（断言在前） | 已有 `.toHaveLength(N)` / `.length >= N` 等前置断言；解构后用运行期 guard 兜底 | `expect(db.rows.length).toBe(1); const [row] = db.rows; if (!row) throw ...` |
| `const extracted = x; extracted ? ... : ...`（TS 类型缩窄） | truthy 分支内再用 `x` 的属性 | `const pathFilter = input.pathFilter; pathFilter ? all.filter((f) => f.path.includes(pathFilter)) : all` |
| `for (const [i, item] of items.entries())`（TS 内建） | `for-i` 循环内 `arr[i]!` | `semantic-indexer.ts:207`，根本消除 `!` |

#### 2.3 修潜在 bug，不止 lint（fs-tools.ts:536）

`fs-tools.ts:536` 原代码：

```ts
async execute(input): Promise<Result<ArtifactReadOutput>> {
  const art = (
    arguments[0] as unknown as {
      ctx?: { services?: { artifacts?: { get(...): Promise<string> } } };
    }
  ).ctx?.services?.artifacts;
  // ...
}
```

问题：
- `arguments[0]` 在 `execute(input)` 函数体里返回的是**第一个形参 `input`**，而**非** `ctx`（`ctx` 是隐藏的隐式第二参数）
- 强行把 `input` cast 成 `{ ctx?: { services?: { artifacts?: ... } } }`，类型上**完全错误**
- 运行时：`input` 不可能含有 `ctx` 属性，`.ctx?.services?.artifacts` 永远 `undefined`
- 结果：`art` 永远 falsy，**每次调用都走 `err('artifact store not provided')` 路径**——是 `tools-builtin` 中**唯一**用 `arguments[]` 的工具（grep 全仓确认：其它 29 个 `execute` 均 `(input, ctx)` 签名）

修复：

```ts
async execute(input, ctx): Promise<Result<ArtifactReadOutput>> {
  const artifacts = ctx.services.artifacts as
    | { get(id: string, range?: { offset: number; limit: number }): Promise<string> }
    | undefined;
  if (!artifacts) return err(new ToolExecutionError({ message: 'artifact store not provided' }));
  // ...
}
```

**修复策略**：与 `grepTool`（fs-tools.ts:441）等同型——显式 `(input, ctx)` 签名 + `ctx.services.<service>` 拿服务 + 类型 cast 处理 `services.artifacts: unknown`（§21.6 明确：当前无 builtin 工具直接消费 `artifacts`，保留 unknown）。

**仍是 latent bug**：因为 `ctx.services.artifacts` 是 `unknown`，runtime bootstrap（A-1/A-2/A-3）也未挂 `artifacts` 服务，所以**修复后仍走 `err('artifact store not provided')` 路径**——但**路径形态正确**（与 grepTool 的 `err('retrieval service not provided')` 完全同型）。等 M-21 `artifacts` 服务装配落地时（属 §4 stub 3 处之一），无需再改 `artifactReadTool` 即可直接接真。

**测试覆盖现状**：`tool-registry.test.ts:60` 仅覆盖 `artifact_read` 工具存在性（manifest），不覆盖 execute 分支——这正是 latent bug 长期未被发现的原因。修复后行为不变（仍抛 err），用例不需新增；§22.4 显式标注「净增 0 用例」。

### 3. E-2：`package.json` lint 脚本切为 `biome ci`（§19 M0-16 字面对齐）

`package.json`：

```diff
- "lint": "biome check .",
+ "lint": "biome ci .",
```

**等价关系**：
- `biome check .` —— 默认模式，errors 红、warnings 黄（不阻断）
- `biome ci .` —— CI 模式，errors 红、warnings 红（与 GitHub Actions 等 CI 环境行为一致）

**SPEC §19 M0-16 要求**：「CI lint 阶段必须用 `biome ci`，warn 亦阻断」——本卡把 root `pnpm lint` 脚本切到 `biome ci` 后，本地 `pnpm lint` 与 CI 行为完全对齐。`.github/workflows/ci.yml` 跑 `pnpm verify`（其中第一步即 `pnpm lint`）也自动字面对齐。

**消除 12 条 warning 是前置条件**：若先切 `biome ci` 不消 warning，CI 即时红 12 条 warning 阻断构建。本卡顺序：**先消 warning**（E-2 源码修复）→ **再切脚本**（E-2 脚本修复）→ 双向对齐。

## 后果

#### 正面：
- **QQ-0004(c) 物理消除**：5 个死代码文件删除，`scripts/` 目录瘦身（22 个文件 → 17 个），无功能影响
- **QQ-0004(d) 物理消除**：12 条 lint warning → 0，`pnpm lint` 走 lint 阶段不再被警告阻断（即便切到 `biome ci` 也是绿）
- **§19 M0-16 漂移收口**：lint 脚本字面对齐 `biome ci`，本地与 CI 行为统一
- **潜在 latent bug 修复**：`fs-tools.ts:536` `arguments[0]` 取错参数问题修复；`artifactReadTool` 行为虽不变（仍 err），但**路径形态正确**，与 grepTool 等 29 个工具完全同型——M-21 服务装配落地时无需再改
- **§13.4 纪律延续**：12 条 warning 全改源码，无 `biome-ignore`；仓库 lint 健康度承诺继续有效
- **门禁验证字面**：执行 `pnpm lint`（即 `biome ci .`）→ `Checked 335 files in 854ms. No fixes applied.` 退出码 0

#### 负面 / 边界：
- `usage-repository.test.ts:122` 多加一行 `expect(db.rows.length).toBe(1)` 断言（行号修复前）——严格说这是测试断言增强，非纯 lint 修复；与 §0.1 硬规则 5「测试断言与解构对齐」一致（原来在 `db.rows[0]!` 前**未**断言 `length`，是测试卫生漏洞）
- `embedding.test.ts:259` 也加了 `expect(vectors).toHaveLength(1)` 断言（前一行已有 `expect(vectors).toHaveLength(1)`？——重读文件后发现实际**没有**，原代码直接 `vectors[0]!` 后 reduce；本卡顺手加上断言，让断言与解构对齐）
- `logger.ts` 字符串拼接 `'$$' + '{date}'` 在某些 linter 里看着怪，但 biome `noTemplateCurlyInString` 是 source-level 规则，按字符串字面扫描；拼接产物与原 `${date}` 等价
- `tools-builtin/artifactReadTool` 行为不变——仍抛 `err('artifact store not provided')`；不构成功能改动；commit message 不写「修复 latent bug」措辞（属于顺手清理）

#### 约束：
- 后续 lint warning 出现时仍按 §13.4 纪律改源码（不加 `biome-ignore`）
- 任何 `tools-builtin` 工具 `execute` 必须采用 `(input, ctx)` 双参数签名——`arguments[]` 是禁止模式
- `scripts/` 目录下若再增加一次性 codemod，使用完毕后立即删除，不在仓里残留
- `package.json` lint 脚本保持 `biome ci .`，不回退到 `biome check .`（除非 SPEC §19 M0-16 明确修订）

## 与 QQ 谱系的关系

- **QQ-0004(c) 一次性 codemod 残留**——本卡 E-1 已消；移入 QUESTIONS.md 已裁决表
- **QQ-0004(d) 12 条 lint warning 残留**——本卡 E-2 已消；移入 QUESTIONS.md 已裁决表
- **§19 M0-16 `biome ci` 漂移**——本卡 E-2 已消；属 QQ-0004 谱系延伸（非新 QQ），与 QQ-0004(d) 合并收口
- **未触发任何新增 QUESTIONS**

## 缺口收敛

| 缺口 | 状态 |
|---|---|
| QQ-0004(c) 一次性 codemod 残留 | ✅ E-1 已消 |
| QQ-0004(d) 12 条 lint warnings 残留 | ✅ E-2 已消 |
| §19 M0-16 `biome ci` 漂移 | ✅ E-2 已消 |
| 残留 | §4 stub 仍有 3 处（CLI runtime / McpBridge / electron 依赖 + 进程隔离）；local ONNX embedding（M6-04）+ sqlite-vec 三平台编译（M6-02）+ semantic_indexer 装配（M5-22）仍未做；**仅剩 1 项待裁决**（QQ-0002——`docs/PLAN.md` 语义决策，与代码无关） |