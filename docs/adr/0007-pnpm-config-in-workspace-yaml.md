# ADR-0007 · pnpm 配置统一置于 pnpm-workspace.yaml，移除项目级 .npmrc

- 状态：已采纳
- 日期：2026-09-23
- 触发：执行 `M0-01` 验收时对 ADR-0006 的产物做实证验证，发现 `SPEC.md` §3.3 规范性指定的项目级 `.npmrc` 被 pnpm 11 完全忽略
- 关联：`SPEC.md` §3.2、§3.3、§3.5、§19 `M0-01`；前序 ADR-0001、ADR-0006

## 背景

ADR-0006 决定锁定 `pnpm@11.17.0`。`SPEC.md` §3.3 同时规范性地要求两份配置文件：

- `.npmrc`：`node-linker=isolated` + `engine-strict=true`，并在说明中声称前者是「§3.2 包边界规则的运行时保障」
- `pnpm-workspace.yaml`：`packages` + `onlyBuiltDependencies`

`M0-01` 按此创建两份文件后，`pnpm i` 退出码 0，但验收时执行 `pnpm config list` 得到：

```
{
  "@jsr:registry": "https://npm.jsr.io/",
  "onlyBuiltDependencies": [ ...六项... ],
  "packages": [ "packages/*", "apps/*" ],
  "registry": "https://registry.npmmirror.com",
  "userAgent": "pnpm/11.17.0 npm/? node/v22.22.3 win32 x64"
}
```

`node-linker` 与 `engine-strict` **均不在其中**；`pnpm config get node-linker` / `engine-strict` 分别返回 `undefined`。而来自 `pnpm-workspace.yaml` 的 `onlyBuiltDependencies` 与 `packages` 正常出现。

结论：**pnpm 10 起，pnpm 专属配置项从 `.npmrc` 迁移到 `pnpm-workspace.yaml`（键名为 camelCase）；项目级 `.npmrc` 中的这两项是死配置。**

### 实证验证

把配置改写到 `pnpm-workspace.yaml`（`nodeLinker: isolated` + `engineStrict: true`）后：

1. `pnpm config list` 正确输出 `"engineStrict": true` 与 `"nodeLinker": "isolated"`。
2. **决定性验证**：临时把 root `package.json` 的 `engines.node` 改为 `">=99.0.0"` 后执行 `pnpm i`，得到

   ```
   [ERR_PNPM_UNSUPPORTED_ENGINE] Unsupported environment (bad pnpm and/or Node.js version)
   Your Node version is incompatible with "D:\Agent\deerflow-local-code\codeL".
   Expected version: >=99.0.0
   Got: v22.22.3
   ```

   退出码 **1**。随后还原 `engines.node` 为 `">=22.0.0"`，`pnpm i` 恢复退出码 0。

   这证明 `engineStrict` 现在**真正被强制执行**，而此前放在 `.npmrc` 时并不生效。

## 备选项

| 方案 | 评估 |
|---|---|
| A. 保留 `.npmrc` 不动 | 死配置。§3.3 声称它是「包边界的运行时保障」，实际不起作用，会误导后续实现方以为已有护栏。且未来若有人把关键设置写进 `.npmrc`，会静默失效。**排除** |
| **B. 移除项目级 `.npmrc`，全部配置进 `pnpm-workspace.yaml`**（选定） | 单一配置源，与 pnpm 10+ 的官方模型一致；实证已验证生效 |
| C. 两份都写（`.npmrc` + `pnpm-workspace.yaml` 重复声明） | 「双保险」实为双重真相源，两者不一致时行为取决于 pnpm 版本的读取顺序，比单源更难排查。**排除** |
| D. 降级到 pnpm 9 以让 `.npmrc` 生效 | 与 ADR-0006 冲突，且失去 `onlyBuiltDependencies` 机制。**排除** |

## 决策

采用 **方案 B**：

1. **删除项目级 `.npmrc`**。
2. 全部 pnpm 配置集中于 `pnpm-workspace.yaml`，规范内容如下：

```yaml
packages:
  - 'packages/*'
  - 'apps/*'

nodeLinker: isolated
engineStrict: true

onlyBuiltDependencies:
  - better-sqlite3
  - electron
  - esbuild
  - node-pty
  - onnxruntime-node
  - sqlite-vec
```

3. **键名必须用 camelCase**（`nodeLinker` / `engineStrict` / `onlyBuiltDependencies`）。kebab-case 在 `pnpm-workspace.yaml` 中不被识别。
4. registry 与鉴权**不进项目配置**：本项目不固定 registry，由开发者全局配置或 CI 环境变量（`NPM_CONFIG_REGISTRY`）提供。理由——把某个镜像硬编码进仓库会强加给所有贡献者，且泄露内网源地址。
5. 任何新增 pnpm 配置项，一律写入 `pnpm-workspace.yaml`，并在提交前用 `pnpm config list` 确认已生效。**不得**凭「文件写了就生效」假设。

## 后果

### 对 `SPEC.md` 的修改

- §3.3：删除 `.npmrc` 规范性代码块，改为 `pnpm-workspace.yaml` 单一规范块（含 `nodeLinker` / `engineStrict`），并保留「isolated linker 是 §3.2 包边界运行时保障」的说明——该说明现在**才真正成立**。
- §3.5 的构建白名单告警改为指向 `pnpm-workspace.yaml`（原本已如此）。
- §19 `M0-01`：交付物去掉 `.npmrc`，新增验收项「`pnpm config list` 输出含 `engineStrict: true` 与 `nodeLinker: 'isolated'`」。

### 需要留意的事实

- `node-linker=isolated` **本就是 pnpm 的默认值**，显式声明的意义在于防止未来 pnpm 变更默认值或开发者本地覆盖。因此 ADR-0006 之前该保障并非完全缺失，只是「靠默认值而非靠声明」。
- `engineStrict` 此前确实完全未生效——这是本次修正的**实质收益**：`engines.node >= 22`（§2.4 约束）现在是硬约束，Node 版本不符会直接安装失败而非静默警告。
- 本次问题由「验收时主动实证而非假定成功」发现。据此为 §0.2 的单任务执行流程补充一条经验：**涉及构建工具链/配置的任务，验收必须包含一次「配置是否真的生效」的实证检查**，不能只看命令退出码。

### 风险

| 风险 | 缓解 |
|---|---|
| 未来 pnpm 再次迁移配置位置 | `packageManager` 精确锁定 11.17.0；升级 pnpm 必须走 ADR 并重新执行 `pnpm config list` 实证 |
| 贡献者习惯性新建 `.npmrc` 写 pnpm 配置 | §3.3 明文禁止并说明原因；`M0-16` CI 可加一条断言：仓库中不得存在项目级 `.npmrc` |
| 不同开发者 registry 不一致导致 lockfile 抖动 | lockfile 记录的是解析结果而非 registry 地址；CI 用固定 registry 环境变量 |
