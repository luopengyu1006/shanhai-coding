# ADR-0011 · `pnpm-workspace.yaml` 构建白名单字段迁移：`onlyBuiltDependencies` → `allowBuilds`

- 状态：已采纳
- 日期：2026-09-23
- 触发：执行 `B5`（补充原生模块构建白名单）时按 §0.1 硬规则 10 反查 pnpm 官方文档，发现 `onlyBuiltDependencies` 数组在 pnpm 11 已被移除
- 取代：[ADR-0006](0006-pnpm-11-and-native-build-allowlist.md) 中「`pnpm-workspace.yaml` 显式声明 `onlyBuiltDependencies`」这条具体载体（白名单的精神与白名单内容保留）
- 关联：`SPEC.md` §3.3、§3.5、§18.3、§19 `M0-01`/`M0-10`/`M0-16`/`M2-14`/`M6-02`；前序 ADR-0001 / ADR-0006 / ADR-0007

## 背景

ADR-0006 决策在 `pnpm-workspace.yaml` 用 `onlyBuiltDependencies` 数组声明六个原生模块（`better-sqlite3` / `electron` / `esbuild` / `node-pty` / `onnxruntime-node` / `sqlite-vec`），`M0-01` 验收时通过 `pnpm i` 退出码 0 判定「白名单生效」。这一判定**符合 §0.1 硬规则 10 的字面要求（命令退出码检查），但未满足其精神（语义核验 + 反向验证）**——ADR-0006 自身文档里也只写了「白名单变更即安全审计事件」，没有约定如何确认白名单确实生效。

`B5`（补充 §18.3 表中 4 个尚未引入的原生模块到白名单）的实际操作触发了 §0.1 硬规则 10 的反向验证：

1. 我把 §18.3 后续引入的 `node-pty` / `sqlite-vec` / `onnxruntime-node` 加到 `onlyBuiltDependencies` 数组时，注意到这些模块当前**根本没有装**（M2/M3 才引入），意味着 pnpm 11 对「未声明的依赖」实际上不会报错。
2. 进一步核查发现，当前 `pnpm-workspace.yaml` 文件存在一行 `allowBuilds:\n  esbuild: set this to true or false`——这是 pnpm 在被某个命令触发后自动写入的「提示占位」，说明 **pnpm 实际认的是 `allowBuilds` 字段而非 `onlyBuiltDependencies`**。
3. 反向验证（WebSearch / WebFetch pnpm 11.x 官方文档）：
   - [pnpm 11 settings#allowBuilds](https://pnpm.io/11.x/settings#allowbuilds)：明确写「Added in: v10.26.0 …… `allowBuilds` 是 `{ name: true | false }` 映射」
   - [pnpm Migrating from v10](https://pnpm.io/11.x/migration)：「Consolidates build-dependency settings into `allowBuilds`. `onlyBuiltDependencies`, `neverBuiltDependencies`, `ignoredBuiltDependencies`, and `onlyBuiltDependenciesFile` are merged into a single `allowBuilds` map」
   - [pnpm 11 settings#allowbuilds](https://pnpm.io/11.x/settings#allowbuilds)：明确写「The following settings have been removed in v11 and replaced by `allowBuilds`: `onlyBuiltDependencies`, `onlyBuiltDependenciesFile`, `neverBuiltDependencies`, `ignoredBuiltDependencies`, and `ignoreDepBuilds`」

结论：**ADR-0006 在 pnpm 11 上的载体（`onlyBuiltDependencies` 数组）已被 pnpm 11 静默移除**，M0-01 验收时 `pnpm i` 退出码 0 是「构建脚本默认可执行 + 原生模块本身在 §3.5 硬依赖里」共同造成的**伪通过**。这一遗漏属于 §0.1 硬规则 10 的反面教材：**校验工具本身可信，但操作者只看了退出码而没做语义核验**。

## 备选项

| 方案 | 评估 |
|---|---|
| A. 撤销 ADR-0006，白名单改用 `dangerouslyAllowAllBuilds: true` 一刀切 | 违背 §15.5「无任何未显式声明的网络/构建活动」与 §1.4 原则 4「一切可插拔/可声明」。**排除** |
| **B. 保留 ADR-0006 的「白名单 + 显式声明」精神，把载体从 `onlyBuiltDependencies` 数组迁移到 `allowBuilds` 映射**（选定） | pnpm 11 的官方承接字段；`true` / `false` 二值比数组更精确（可显式拒绝）；6 个原生模块一次性填入，M3/M5 引入依赖时无须再改 yaml |
| C. 退回 pnpm 9，重新启用 `onlyBuiltDependencies` | 违背 ADR-0006 已采纳的「锁 pnpm 11」结论；且 pnpm 9 没有 workspace 级 `onlyBuiltDependencies` 声明能力。**排除** |
| D. 把 `onlyBuiltDependencies` 数组与 `allowBuilds` 映射并存，靠 pnpm 自身的合并策略 | 不符合 pnpm 文档「v11 已移除」的语义，且未来再升级 pnpm 时仍要处理；不如一次性切干净。**排除** |

## 决策

采用 **方案 B**：

1. `pnpm-workspace.yaml` 删除 `onlyBuiltDependencies` 数组，**新增** `allowBuilds` 映射，覆盖 ADR-0006 表里的 6 个模块，每个值均为 `true`：

   ```yaml
   strictDepBuilds: true

   allowBuilds:
     # §3.5 当前已用（runtime 必装）
     better-sqlite3: true
     electron: true
     esbuild: true

     # §18.3 后续里程碑引入：提前放行（false 会令后续 pnpm add 失败）
     node-pty: true
     sqlite-vec: true
     onnxruntime-node: true
   ```

2. `strictDepBuilds: true` 显式声明（pnpm 11 默认即 true，但显式列出便于 §0.1 硬规则 10 的语义核验）。未列入 `allowBuilds` 的依赖若含 `binding.gyp` / `postinstall`，触发 `ERR_PNPM_IGNORED_BUILDS` 并退出码 1。

3. ADR-0006 不删除正文，**状态字段改为「被 ADR-0011 取代」**（按 ADR-0001 第 5 条规则）。白名单「精神」（显式声明、变更即审计）与白名单「内容」（6 个模块）全部继承到 ADR-0011，仅载体字段名变更。

4. 同步回写三处规范文字：
   - `SPEC.md` §3.3 `pnpm-workspace.yaml` 规范块：从 `onlyBuiltDependencies` 数组改为 `allowBuilds` 映射 + `strictDepBuilds: true`
   - `SPEC.md` §3.5 白名单表的备注脚注：从「必须列入 `onlyBuiltDependencies`」改为「必须列入 `allowBuilds`」
   - `SPEC.md` §18.3 前置条件段：同步用词
   - `SPEC.md` §20.2「已裁决事项」表新增一行 ADR-0011 索引

5. 本次只动 `pnpm-workspace.yaml` 与 `SPEC.md`，**不修改任何 `package.json`**——M3/M5 引入原生模块时由各里程碑的 `M3-01` / `M3-02` / `M5-01` 任务卡按 §0.2 流程自己 `pnpm add`，并通过 §0.1 硬规则 10 校验「`allowBuilds` 中存在该模块名」。

6. §0.1 硬规则 10 修订：在「校验工具本身也必须可信」之后追加一条：**校验 pnpm 配置时必须读 pnpm 11.x 官方文档，不能只看退出码与本仓库 ADR-0006 旧字段名**。这一点本 ADR 自身即典型反例。

## 后果

### 对 SPEC.md 的修改

- §0.1 硬规则 10 补一条「校验 pnpm 配置必须读当前 pnpm 主版本的官方文档」
- §3.3 规范块从 `onlyBuiltDependencies` 数组改为 `allowBuilds` 映射 + `strictDepBuilds: true`（已在 `B5` 同步）
- §3.5 白名单表的备注脚注同步用词（已在 `B5` 同步）
- §18.3 前置条件段同步用词（已在 `B5` 同步）
- §20.2「已裁决事项」表新增 ADR-0011 行（已在 `B5` 同步）
- 文档版本号 v1.7 → v1.8

### 对 ADR-0006 的影响

- ADR-0006 状态字段改为 `被 ADR-0011 取代`（正文一字不改）
- ADR-0006 的备选项 B 中的「`onlyBuiltDependencies`」措辞成为历史记录，便于后人看到「字段曾经存在」的演化路径

### 对运行时的影响

- **白名单等价或更严**：6 个模块全部 `true` 等价于 ADR-0006 数组；显式 `strictDepBuilds: true` 比 pnpm 默认更可审计
- **M3/M5 引入原生模块时**：新依赖只要出现在 `allowBuilds` 即可 build 成功；本 ADR 已一次性把 6 个全部填入，M3-01/M3-02/M5-01 三张任务卡不需再改 yaml

### 风险与缓解

| 风险 | 缓解 |
|---|---|
| pnpm 12 再次变更 `allowBuilds` 字段名 | `packageManager` 精确锁定 + 升级走 ADR；CI 的 `pnpm config list` 门禁 |
| 「提前放行未引入依赖」造成供应链可视性噪声 | `M0-16` 的 CI 守卫扩展为「`allowBuilds` 中每个模块在 `pnpm-workspace.yaml` 的 `packages/*` 任意 `dependencies` / `optionalDependencies` 中必须存在」，否则告警（提示而非失败，让 M3/M5 引入前不阻塞） |
| 操作者再次只看退出码而忽视字段语义 | §0.1 硬规则 10 强化；`shanhai doctor`（M5-14）增加 `pnpm 字段版本与官方文档对齐`检查 |

### 衍生的未决事项

- `Q12`（新增）：M0-16 CI 是否需要在 v1.8 把 `allowBuilds` 与实际 `dependencies` 的一致性纳入断言。建议：是，但只告警不阻断（M3/M5 引入前不阻塞）。