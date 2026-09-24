# ADR-0010 · Lint/Format 采用 Biome 2.5.14，配置从 1.9.4 迁移

- 状态：已采纳
- 日期：2026-09-23
- 触发：执行 `M0-03` 时 `pnpm add -Dw @biomejs/biome` 解析出 `2.5.14`，而 `SPEC.md` §3.3 的规范性 `biome.json` 钉的是 `1.9.4` schema，实测**无法加载**
- 关联：`SPEC.md` §3.3、§3.5、§15.1、§19 `M0-03`；前序 ADR-0001、ADR-0009

## 背景

`SPEC.md` §3.3 规范性给出的 `biome.json` 以 `"$schema": "https://biomejs.dev/schemas/1.9.4/schema.json"` 开头。`M0-03` 安装时解析到 `@biomejs/biome@2.5.14`（主版本 2）。

把规格原配置原样交给 Biome 2.5.14，得到**三个硬错误 + 一个弃用警告**，并直接以退出码 1 终止：

```
i The configuration schema version does not match the CLI version 2.5.14
i Run the command biome migrate to migrate the configuration file.
× Found an unknown key `organizeImports`.
× Found an unknown key `noConsoleLog`.
× Found an unknown key `ignore`.
biome.json:4:13 deserialize  DEPRECATED
i The use of the recommended field has been deprecated, and will removed in the
  next major version of Biome. Use preset instead.
× Biome exited because the configuration resulted in errors. Please fix them.
```

即：**规格中的 `biome.json` 在 Biome 2 下完全不可用**，`M0-03` 的验收（`pnpm lint` 通过）无法达成。

## 备选项

| 方案 | 评估 |
|---|---|
| A. 锁 `@biomejs/biome@^1.9.4` | 保持规格不变，但 1.x 已停止演进，`recommended` 字段「将在下一个主版本移除」的警告说明 1.x 处于维护末期；且放弃 2.x 的性能与规则改进。**不选** |
| **B. 采用 2.5.14，手工迁移配置并逐项实证**（选定） | 与 ADR-0009 采用 TS 7 的取向一致：跟随当前主版本，但**把已知破坏性变更固化进规格**，避免后续每个实现方重复踩坑 |
| C. 直接跑 `biome migrate` 自动生成 | 能修好，但迁移结果不经审阅就进仓库，无法保证语义等价（尤其 `noConsoleLog` → `noConsole` 会**扩大**规则作用面，见决策 3）。**不选**——本 ADR 采用手工迁移 + 逐项反向验证 |
| D. 换 ESLint + Prettier | 违背 D02/§3.5 已确立的工具链（Biome 单二进制、零插件、速度快），且 §3.5 白名单未登记 ESLint。**排除** |

## 决策

采用 **方案 B**：锁定 `@biomejs/biome@^2.5.14`，并按下表迁移配置。

### 决策 1：1.9.4 → 2.5.14 的映射表（规范性）

| 1.9.4 写法 | 2.5.14 写法 | 变更性质 |
|---|---|---|
| `"organizeImports": { "enabled": true }` | `"assist": { "enabled": true, "actions": { "source": { "organizeImports": "on" } } }` | **顶层键移除**，能力迁入新的 `assist` 段 |
| `"linter": { "rules": { "recommended": true } }` | `"linter": { "rules": { "preset": "recommended" } }` | **弃用**（2.x 仍容忍但警告，下个大版本移除） |
| `"files": { "ignore": ["**/dist/**", ...] }` | `"files": { "includes": ["**", "!**/dist", ...] }` | **键移除**，语义反转为「包含 + `!` 排除」；模式不再需要尾部 `/**` |
| `"suspicious": { "noConsoleLog": "warn" }` | `"suspicious": { "noConsole": { "level": "warn", "options": { "allow": ["error", "warn"] } } }` | **规则移除**（`× Unrecognized option noConsoleLog`），替代品作用面更宽，必须配 `allow` 才能语义等价 |
| `"$schema": ".../1.9.4/schema.json"` | `"$schema": ".../2.5.14/schema.json"` | 版本号 |
| （无） | `"vcs": { "enabled": true, "clientKind": "git", "useIgnoreFile": true }` | 2.x 推荐新增：让 Biome 直接复用 `.gitignore` |

保持不变且已验证仍被接受的键：`complexity.noExcessiveCognitiveComplexity`、`suspicious.noExplicitAny`、`style.useNodejsImportProtocol`、`style.noNonNullAssertion`、`correctness.noUnusedImports`、`correctness.noUnusedVariables`、`formatter.{indentStyle,indentWidth,lineWidth}`、`javascript.formatter.{quoteStyle,semicolons,trailingCommas}`、`files.ignoreUnknown`。

### 决策 2：启用 `vcs.useIgnoreFile: true`

让 Biome 复用 `.gitignore`，避免在 `files.includes` 里重复维护一份忽略清单（`node_modules/`、`dist/`、`tmp/`、`resources/models/`、`eval/reports/` 等已在 `.gitignore` 中）。仍显式保留 `!**/dist`、`!**/node_modules`、`!**/*.gen.ts`、`!resources/models` 作为**双保险**——因为 `*.gen.ts` 不在 `.gitignore` 里（生成物需要被版本控制），而 `vcs` 段未来可能被关闭。

副作用（已实测）：`useIgnoreFile: true` 要求 `.gitignore` 存在，否则报 `internalError/fs × Biome couldn't find an ignore file`。本仓库根目录有 `.gitignore`，满足。

### 决策 3：`noConsoleLog` → `noConsole` 不是直译

`noConsole` 会对**所有** `console.*` 报警，而 `noConsoleLog` 只针对 `console.log`。直接替换会破坏两个合法场景：

1. `packages/cli`（`bin/shanhai`）的**产物本身就是控制台输出**（§14.5）；
2. §15.1 规定 Logger 在未初始化前的兜底路径可能用到 `console.error`。

故采用 `options.allow: ["error", "warn"]`，只禁 `console.log` 与其他方法，**语义与原规格等价**。实测确认精度：探针文件中 `console.log`（第 6 行）触发 `lint/suspicious/noConsole`，而 `console.error`（第 7 行）与 `console.warn`（第 8 行）**均未触发**。

后续若 CLI 包噪声仍大，应在 `biome.json` 的 `overrides` 中按路径关闭该规则，而**不是**放宽全局等级。

### 决策 4：Markdown 不交由 Biome 管理

实测 `biome check .` 在本仓库只处理 **3 个文件**（`biome.json`、`package.json`、`tsconfig.base.json`），**完全不触碰 `.md`**：运行 `pnpm format` 前后 `SPEC.md` 与 `docs/**` 全部文件的 SHA256 **完全未变**。

这是必须确认的一点——`SPEC.md` 是 4600 行的手工编排规范文档，含大量表格与嵌套代码块，若被格式化器重排会造成不可逆的语义损伤。结论：Markdown 的排版一致性由 `.editorconfig` 与人工审阅保证，不引入额外格式化工具。

## 证据（`M0-03` 实测，§0.1 硬规则 10）

**① 旧配置确实不可用** —— 见「背景」中的原始报错，退出码 1。

**② 新配置被完整接受** —— `biome check .` 与 `biome format --write .` 均退出码 0，输出分别为 `Checked 3 files` / `Formatted 3 files ... No fixes applied`，无任何 configuration 错误。

**③ 五条目标规则反向验证，5/5 命中**（探针文件 `lint-probe.ts`，验证后删除）：

| 探针代码 | 命中规则 | 位置 |
|---|---|---|
| `import { readFileSync } from 'fs'` | `lint/style/useNodejsImportProtocol` | 1:30 |
| `export const bad: any = ...` | `lint/suspicious/noExplicitAny` | 3:19 |
| `console.log(a)` | `lint/suspicious/noConsole` | **6:3（仅此行）** |
| `console.error(...)` / `console.warn(...)` | 未命中（`allow` 生效） | 7 / 8 |
| `return a!` | `lint/style/noNonNullAssertion` | 9:10 |
| `const unusedLocal = 1` | `lint/correctness/noUnusedVariables` | 12:7 |

`noUnusedImports` 未触发是正确的——探针中 `readFileSync` 确实被使用了。

**④ Markdown 未被触碰** —— `SPEC.md` 与 `docs/**` 的 SHA256 前后一致。

## 后果

### 对 `SPEC.md` 的修改

1. §3.3 的 `biome.json` 规范性代码块**整体替换**为 2.5.14 版本，并附映射表与三条说明（`assist` 取代 `organizeImports`、`noConsole` 的 `allow` 不可省略、Markdown 不在 Biome 管辖内）。
2. §3.5 登记 `@biomejs/biome@^2`。
3. §19 `M0-03` 勾选完成并补全实证验收项。

### 对实现的具体约束

- 任何新增 lint 规则前，先用 `biome explain <ruleName>` 确认该规则在 2.5.14 中存在；**不得**从 1.x 文档或旧博客复制规则名（`noConsoleLog` 就是这样进来的）。
- 升级 Biome 主版本必须走新 ADR，并至少执行：`biome migrate` 的 dry 审阅 + 本 ADR「证据 ③」的反向验证探针重跑。
- `biome.json` 自身也在 Biome 的管辖范围内（`lineWidth: 100`），故配置文件的书写宽度必须 ≤ 100 列，否则 `pnpm lint` 会因配置文件自身格式不合规而失败。

### 风险

| 风险 | 缓解 |
|---|---|
| Biome 2 的规则集与 1.x 有增删，`preset: "recommended"` 的实际覆盖面可能与原预期不同 | `M0-05` 各包骨架建好后跑一次全量 `biome check`，把噪声规则逐个评估并显式记入配置，而非静默容忍 |
| `noConsole` 的 `warn` 级不阻断 CI，可能被长期忽视 | `M0-16` 的 CI 用 `biome ci` 命令（把所有诊断视为错误），届时 `warn` 也会阻断；本 ADR 阶段 `pnpm lint` 用 `biome check` 便于开发期迭代 |
| Biome 未来若加入 Markdown 格式化并默认启用 | §3.3 已声明 Markdown 不在管辖内；升级时必须重新验证 `SPEC.md` 的 SHA256 不变 |
