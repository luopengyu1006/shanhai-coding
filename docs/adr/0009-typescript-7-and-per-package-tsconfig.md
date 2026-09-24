# ADR-0009 · 采用 TypeScript 7 原生编译器，固化每包 tsconfig 模板

- 状态：已采纳
- 日期：2026-09-23
- 触发：执行 `M0-02` 时 `pnpm add -Dw typescript @types/node` 解析出 `typescript@7.0.2` 与 `@types/node@26.6.2`，两者都需要决策
- 关联：`SPEC.md` §0.1（硬规则 6/10）、§3.3、§3.5、§19 `M0-02`/`M0-05`；前序 ADR-0001、ADR-0007

## 背景

`SPEC.md` 未锁定 TypeScript 版本（D02 只规定「实现语言 TypeScript」，§0.1 硬规则 6 只规定严格性开关）。`M0-02` 执行 `pnpm add -Dw` 时解析到：

```
typescript    7.0.2      ← 全新主版本（Go 原生编译器 tsgo 的正式发布线）
@types/node   26.6.2     ← 对应 Node 26，而 engines.node 是 >=22.0.0
```

两个数字都超出规格的隐含假设，且实测暴露了一个**破坏性变更**：

```
$ tsc -b <含 baseUrl 的 tsconfig>
error TS5102: Option 'baseUrl' has been removed. Please remove it from your configuration.
  Use '"paths": {"*": ["./*"]}' instead.
```

`baseUrl` 在 TS 7 中被**移除**（不是废弃，是硬报错）。这是 monorepo 里极常用的选项，若不提前固化约定，`M0-05` 创建 13 个项目时很可能踩中，且报错发生在每个包上、噪声极大。

## 备选项

### 关于 TypeScript 版本

| 方案 | 评估 |
|---|---|
| A. 锁 `typescript@^5`（回退到成熟线） | 生态最稳，但放弃原生编译器带来的构建提速。本项目 13 个 project-reference 包 + `tsc -b` 全量类型检查，编译耗时是 `pnpm verify` 的主要成本之一，直接影响开发内循环体验。**不选** |
| **B. 采用 `typescript@^7.0.2`，并把已验证的约束固化进规格**（选定） | 实测本项目的全部编译选项与严格开关均正常工作（见下方证据）；破坏性变更已知且可规避 |
| C. 不锁版本，跟随 latest | 主版本升级会在任意时刻打破构建，不可接受。**排除** |

### 关于 `@types/node`

| 方案 | 评估 |
|---|---|
| A. 用解析到的 `^26`（最新） | **错误**。`engines.node: ">=22.0.0"` 声明支持 Node 22，而按 Node 26 的 API 面做类型检查会放行 Node 22 不存在的 API（如较新的 `node:` 子模块、新增重载），编译通过但**运行时才崩**。这是典型的类型-运行时错配 |
| **B. 锁 `^22`，与 `engines.node` 的下界对齐**（选定） | 类型面 = 最低支持运行时的 API 面，编译期即可拦截越界使用 |
| C. 不声明 `types`，让各包自行决定 | 会导致 13 个包各自漂移。**排除** |

**规则（规范性）**：`@types/node` 的主版本号必须等于 `engines.node` 下界的主版本号。提升 `engines.node` 下界时，必须在同一变更中提升 `@types/node`，反之亦然。

## 决策

1. **采用 `typescript@^7.0.2`**，写入 root `devDependencies`。升级到 TS 8 必须走新 ADR。
2. **`@types/node` 锁 `^22.15.3`**，与 `engines.node: ">=22.0.0"` 对齐。
3. **禁止在任何 tsconfig 中使用 `baseUrl`**（TS 7 已移除，报 TS5102）。
   - 需要路径别名时用 `paths`，其模式**相对于该 tsconfig.json 所在目录**解析（TS 5+ 起 `paths` 可独立于 `baseUrl` 存在，TS 7 下这是唯一方式）。
   - **但包间引用不使用 `paths`**：pnpm workspace 已把 `@shanhai/*` 链接进 `node_modules`，配合各包 `package.json` 的 `exports` 字段与 TS project references，`import ... from '@shanhai/contracts'` 可被直接解析到被引用项目的 `.d.ts`。这比 `paths` 更少配置、且与运行时解析路径一致。
4. **固化每包 `tsconfig.json` 模板**（见下），`M0-05` 逐包实例化，不得自由发挥。

### 每包 tsconfig 模板（规范性）

Node 侧包（`packages/*` 全部 12 个 + `packages/desktop`）：

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "composite": true,
    "rootDir": "src",
    "outDir": "dist",
    "types": ["node"]
  },
  "include": ["src/**/*.ts"],
  "references": [{ "path": "../contracts" }]
}
```

- `composite: true` 是 project references 的**硬性前提**；它会隐含开启 `incremental`（实测 `--showConfig` 确认）。
- `references` 必须与 §3.2 的包依赖规则**严格一致**，且 `M0-06` 的 `check-boundaries.ts` 应同时校验 `import` 与 `references` 两处，防止「类型上能引用但依赖图未声明」的漂移。
- `types: ["node"]` 显式声明，避免 TS 默认加载 `node_modules/@types` 下**全部**包（会拖慢编译并引入意外全局）。
- `package.json` 的 `typecheck` 脚本用 **`tsc -b`**，不用 `tsc --noEmit`：`composite` 项目禁止 `--noEmit`（TS6304）。

`apps/renderer`（Vite + React，非 composite）：

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "noEmit": true,
    "lib": ["ES2023", "DOM", "DOM.Iterable"],
    "jsx": "react-jsx",
    "types": ["vite/client"]
  },
  "include": ["src/**/*.ts", "src/**/*.tsx"]
}
```

- **必须覆盖 `lib`**：base 只有 `["ES2023"]`，不含 DOM，渲染层会全面报 `document`/`window` 未定义。
- **必须覆盖 `types`**：渲染层跑在 Chromium，不应看到 Node 全局（`process`、`Buffer`）；这也是一道防止渲染层偷偷依赖 Node API 的编译期护栏，与 §3.2「renderer 不得依赖 kernel」的意图一致。
- 不设 `composite`，因为 Vite 负责产物，`tsc` 只做类型检查，故可用 `--noEmit`。
- renderer 若需引用 `@shanhai/contracts` 的类型，通过 `references` 指向 `packages/contracts` 获得 `.d.ts`，运行时不产生任何 bundle 依赖。

## 证据（`M0-02` 实测，§0.1 硬规则 10）

在 `tmp/tscheck/`（已 gitignore，验证后删除）搭建靶场，用仓库内 `node_modules/typescript/bin/tsc`（v7.0.2）直接执行，绕开 pnpm 的 lockfile 检查：

**① base 配置被 TS 7 完整接受** —— `tsc --showConfig` 退出码 0，无未知选项报错，并自动补出 `composite` 隐含的 `incremental: true` 与 `isolatedModules` 隐含的 `moduleDetection: "force"`。

**② 九个严格开关逐一反向验证，全部命中**（每个开关一个独立探针文件）：

| 探针 | 触发选项 | 实际错误码 |
|---|---|---|
| `const v: string = null` | `strict` / strictNullChecks | **TS2322** |
| `const n: number = arr[0]` | `noUncheckedIndexedAccess` | **TS2322**（`number \| undefined`） |
| `const o: Opt = { a: undefined }` | `exactOptionalPropertyTypes` | **TS2375** |
| 子类覆写缺 `override` | `noImplicitOverride` | **TS4114** |
| switch 贯穿 | `noFallthroughCasesInSwitch` | **TS7029** |
| `rec.a`（索引签名） | `noPropertyAccessFromIndexSignature` | **TS4111** |
| 值导入语法导入类型 | `verbatimModuleSyntax` | **TS1484** |
| `export { T } from` 再导出类型 | `verbatimModuleSyntax` / `isolatedModules` | **TS1205** |
| 参数隐式 any | `strict` / noImplicitAny | **TS7006** |

9/9 命中，证明 §3.3 base 配置不是纸面严格，而是真实生效。

**③ composite + project references 构建正常** —— `tsc -b` 按依赖序构建 `lib → app → solution`，退出码 0；产出 `dist/index.js` + `.d.ts` + `.d.ts.map` + `.js.map` + `tsconfig.tsbuildinfo`；二次构建为 no-op（增量生效）。

**④ `paths` 在无 `baseUrl` 时正常工作** —— 移除 `baseUrl` 后同一别名解析成功，确认决策 3 的规避手段有效。

**⑤ `verbatimModuleSyntax` 的产物正确性** —— 编译后 JS 中 `import type { Probe }` 被完全擦除，仅保留值导入 `import { greet, sum } from '@probe/lib'`；别名**不被重写**（TS 的 `paths` 仅编译期生效），与真实 monorepo 中由 pnpm 链接负责运行时解析的模型一致。

## 后果

### 对 `SPEC.md` 的修改

- §3.3：新增「每包 tsconfig 模板（规范性）」两个代码块与 `baseUrl` 禁令、`@types/node` 与 `engines.node` 对齐规则。
- §3.5：登记 `typescript@^7`、`@types/node@^22`。
- §19 `M0-02` 勾选完成并补全实证验收项；`M0-05` 明确「按 §3.3 模板实例化每包 tsconfig，且 `references` 必须与 §3.2 依赖图一致」；`M0-06` 增加对 `references` 的校验。

### 需要留意的后续风险

| 风险 | 缓解 |
|---|---|
| TS 7 是新主版本，`vitest` / `electron-vite` / `@vitejs/plugin-react` 等工具链的类型兼容尚未在本项目验证 | `M0-04`（vitest）与 `M1-18`（renderer）落地时各做一次实证；若某工具不兼容 TS 7，新增 ADR 决定是否降回 TS 5 |
| TS 7 可能还移除了其他本规格未用到的选项 | 已用 `--showConfig` 验证 §3.3 全部选项；新增编译选项前必须先跑一次 `--showConfig` |
| Biome 不使用 tsc，其 TS 语法支持可能滞后于 TS 7 | `M0-03` 落地时验证；Biome 只做 lint/format，不做类型检查，风险可控 |
| `@types/node@22` 与 Electron 42 内置 Node 版本可能不完全一致 | `M1-19` 落地时确认 Electron 42 的 Node 版本；若其内置 Node 主版本 < 22 则需下调 `engines.node` 与 `@types/node` |
