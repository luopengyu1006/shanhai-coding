# ADR-0006 · 包管理器锁定 pnpm 11 并显式声明原生构建白名单

- 状态：被 [ADR-0011](0011-pnpm-allow-builds-mapping.md) 取代
- 日期：2026-09-23
- 触发：执行 `M0-01` 时发现 `SPEC.md` §3.3 的 `packageManager: pnpm@9.15.0` 与实际环境及原生依赖策略冲突
- 关联：`SPEC.md` §3.3、§3.5、§18.3、§19 `M0-01`/`M0-10`/`M2-14`/`M6-02`；前序 ADR-0001
- 取代：本 ADR 中「`pnpm-workspace.yaml` 显式声明 `onlyBuiltDependencies`」这条具体载体（白名单精神与内容被 ADR-0011 继承，仅字段名迁移到 pnpm 11 合并后的 `allowBuilds`）

## 背景

`SPEC.md` §3.3 把 root `package.json` 的 `packageManager` 规范性地写为 `pnpm@9.15.0`。执行 `M0-01` 时探测到实际环境为：

```
node     v22.22.3      （满足 §2.4 的 ≥22 LTS）
pnpm     11.17.0
corepack 0.34.6
git      2.42.0.windows.2
```

两个事实使 `pnpm@9.15.0` 不可取：

1. **pnpm 10 起默认阻断依赖的 postinstall / install 脚本**，必须通过 `onlyBuiltDependencies`（`pnpm-workspace.yaml`）或 `pnpm approve-builds` 显式批准，否则脚本被静默跳过。而本项目按 §3.5 白名单依赖多个**必须执行构建脚本**的原生模块：

   | 模块 | 里程碑 | 构建脚本作用 | 被静默跳过的后果 |
   |---|---|---|---|
   | `better-sqlite3` | **M0-10** | 编译/下载对应 Node ABI 的 `.node` | 打开 DB 即抛 `Could not locate the bindings file` |
   | `node-pty` | M2-14 | 编译 pty 原生绑定 | 终端与 `run_command` 全部不可用 |
   | `electron` | M1-19 | postinstall 下载 Electron 二进制 | 应用根本无法启动 |
   | `onnxruntime-node` | M3-02 | 下载/链接 ORT 原生库 | 本地 embedding 通道失效（§5.6.5 降级） |
   | `sqlite-vec` | M3-01 | 构建 loadable extension | 向量检索退化为纯 JS 余弦 |
   | `esbuild` | M0-04 | 平台二进制安装 | vitest 无法运行 |

   **关键风险**：这类失败是「安装看起来成功、运行时才炸」，且报错信息与真实原因（构建脚本被跳过）相距甚远，排查成本极高。M0-10 是 M0 的第 10 张卡，会在项目第一周就撞上。

2. **pnpm 9 缺乏 `onlyBuiltDependencies` 的 workspace 级声明机制**（该能力在 pnpm 10 引入并置于 `pnpm-workspace.yaml`）。若锁 pnpm 9，原生构建靠「默认放行」而非「显式声明」，等于把安全策略建立在旧版本的宽松默认上——一旦未来升级 pnpm，全部原生模块静默失效。

此外，锁 `pnpm@9.15.0` 会迫使每个开发环境与 CI 通过 corepack / pnpm 自版本管理**联网下载一个约两年前的旧版本**，与 §2.4 的冷启动目标和离线可用性诉求相悖，也让 `pnpm audit` 的结果基于过期的漏洞库。

## 备选项

| 方案 | 评估 |
|---|---|
| A. 锁 `pnpm@9.15.0`（原规格） | 与实机不符；需联网拉旧版；无 `onlyBuiltDependencies` 机制；未来升级即集体静默失效。**排除** |
| **B. 锁 `pnpm@11.17.0` + 在 `pnpm-workspace.yaml` 显式声明 `onlyBuiltDependencies`**（选定） | 与实机一致、零额外下载；构建白名单**显式可审计**，符合 §1.4 原则 4「一切可插拔/可声明」与 §15.5 的供应链可控诉求 |
| C. 不写 `packageManager` 字段 | 放弃版本一致性，CI 与本地可能用不同 pnpm 大版本，lockfile 反复抖动。**排除** |
| D. 锁 pnpm 11 但不声明构建白名单 | 首次 `pnpm i` 时原生模块构建被跳过，M0-10 立即失败。**排除** |
| E. 改用 npm / yarn / bun | 违背 D02 与 §3.3 已确立的 pnpm workspace + isolated linker 架构（`node-linker=isolated` 对 monorepo 边界校验有实质帮助）。**排除** |

## 决策

采用 **方案 B**：

1. root `package.json` 的 `packageManager` 锁定为 **`pnpm@11.17.0`**（与实机一致，且满足 corepack 要求的精确版本号）。
2. `pnpm-workspace.yaml` 中**显式声明** `onlyBuiltDependencies` 白名单，初始集合为上表六个模块。
3. **白名单变更即安全审计事件**：新增任何需要构建脚本的依赖，必须在同一 PR 中同时修改 §3.5 依赖白名单与本文件，并说明该脚本做了什么。禁止用 `pnpm approve-builds` 的交互式结果代替显式声明（不可复现、不进版本控制）。
4. 禁止使用 `--ignore-scripts=false` 之类的全局放开；必须逐项声明。
5. `M0-01` 验收新增：`pnpm i` 后执行 `pnpm why better-sqlite3` 与构建产物存在性检查（M0-10 落地时验证 `.node` 文件确实生成）。

## 后果

### 对 `SPEC.md` 的修改

- §3.3 root `package.json` 的 `packageManager` 改为 `pnpm@11.17.0`，并补 `version` / `type: module` 两个必需字段。
- §3.3 新增 `pnpm-workspace.yaml` 的规范性内容（`packages` + `onlyBuiltDependencies`）。
- §3.5 白名单表补一列语义说明：标注哪些模块需要构建脚本批准。
- §18.3 原生依赖处理表补充「pnpm 构建白名单」这一前置条件。
- §19 `M0-01` 验收项细化。

### `pnpm-workspace.yaml` 规范内容

```yaml
packages:
  - 'packages/*'
  - 'apps/*'

onlyBuiltDependencies:
  - better-sqlite3
  - electron
  - esbuild
  - node-pty
  - onnxruntime-node
  - sqlite-vec
```

### 风险与缓解

| 风险 | 缓解 |
|---|---|
| 白名单遗漏导致某原生模块静默未构建 | `M0-16` CI 中加入「关键原生模块构建产物存在性」断言；`shanhai doctor`（M5-14）逐项探测并给出修复建议 |
| pnpm 11 与 electron-builder / electron-rebuild 的兼容性 | `M6-02` 专项验证三平台 rebuild 流水线；若冲突则新增 ADR 处理 |
| 未来 pnpm 12 再次变更默认行为 | `packageManager` 精确锁定 + 升级必须走 ADR，不做隐式升级 |

### 衍生的未决事项

- `Q11`（新增）：是否需要 `.gitattributes` 强制 `* text=auto eol=lf` 并为 V4A 的 CRLF 测试夹具开例外（`*.crlf-fixture text eol=crlf`）。**必须在 M2-19 前裁决**，否则 §9.3.7.7 要求的 CRLF 用例可能被 git 归一化掉，测试失去意义。建议默认：需要，且按上述例外规则配置。
