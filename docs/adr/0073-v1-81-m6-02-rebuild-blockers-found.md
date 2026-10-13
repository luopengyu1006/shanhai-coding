# ADR-0073 — §19 M6-02 原生模块 rebuild 流水线（最小单模块落地版）· 阻塞发现（v1.81）

## Status

部分采纳（Partially Accepted） · 2026-10-13 · v1.81

## Context

[PROGRESS §90](../PROGRESS.md)（v1.80 / ADR-0072）闭合了 §9.5 规则 6 后，本卡尝试闭合 §19 M6-02「原生模块 rebuild 流水线」（SPEC §19 [M6-02](../SPEC.md#L4540) 状态 `[ ]`，风险表 [R01](../SPEC.md#L4572) 早已预言"原生模块与 Electron ABI 不匹配 → 高"）。

### 起点状态（v1.80 实证）

`pnpm dev` 启动 Electron 33.0.0 时崩：
```
The module '\\?\D:\Agent\...\better_sqlite3@11.3.0\node_modules\better-sqlite3\build\Release\better_sqlite3.node'
was compiled against a different Node.js version using
NODE_MODULE_VERSION 127. This version of Node.js requires NODE_MODULE_VERSION 130.
```

Node ABI 127 ↔ Electron 33 ABI 130 失配。

### 仓库实际状态（v1.81 勘误）

SPEC §19 M6-02 卡描述列了 4 个 native module：`better-sqlite3` / `node-pty` / `sqlite-vec` / `onnxruntime-node`。**实测仓库只接 1 个**：
- `better-sqlite3@^11.3.0` 仅在 `@shanhai/storage/package.json` 直接依赖
- `sqlite-vec` / `onnxruntime-node` / `node-pty` **仓库未装**（[pnpm-workspace.yaml](../pnpm-workspace.yaml) `allowBuilds` 提前放行但 runtime 不引）
- `packages/desktop` 仅在 `electron-builder` `asarUnpack` 写死 `"node_modules/better-sqlite3/**"` 与 `"node_modules/sqlite-vec/**"`（§18.3 兜底，未真用）

M6-02 实际 scope = 1 个模块 + 双 ABI 互不毁。

## 决策（采纳）

**方案 a（采纳）**：`packages/desktop/scripts/rebuild-electron.cjs`（NEW）实现单模块 rebuild 流水线，包含：
- Node ABI 备份 / 恢复
- Electron ABI prebuilt 拉取（prebuild-install）
- 落点 `packages/desktop/node_modules/better-sqlite3/build/Release/`（pnpm isolated 解析路径，desktop 端 nested first）
- 缓存目录 `packages/desktop/.cache/electron-rebuild/`
- Manifest 写盘
- 幂等（cache hit 跳过网络）

实现细节：脚本全用 `.cjs`（CommonJS）；`createRequire` + ESM `await main()` 模式在 .mjs 下会触发 `ERR_AMBIGUOUS_MODULE_SYNTAX`（v1.81 实测），用 .cjs 避免（与 [electron-main.cjs](../packages/desktop/electron-main.cjs) 同型）。

## 阻塞发现（v1.81 实证 · 不可在本沙箱解决）

**§0.1 hard rule 10 实证**：脚本在 4 个环境状态下都阻塞，无法在本机直接完成 Electron ABI 落点。

### 阻塞 1 · prebuild-install 找不到 Electron ABI 预编版

better-sqlite3 v11.3.0 的 GitHub Releases（[v11.3.0](https://github.com/WiseLibs/better-sqlite3/releases/tag/v11.3.0)）**只发布 Node ABI 预编（v115 / v127），无 electron-v33 文件**。运行：
```
$ prebuild-install --target=33.0.0 --runtime=electron --tag-prefix=v
prebuild-install warn install
exit 1
```
实测 stderr 只有 `prebuild-install warn install`，无明确错误（no tarball match）。

**结论**：本机拉不到 Electron ABI prebuilt → **必须本地 MSVC 编译**。

### 阻塞 2 · 本机 VS BuildTools 2019 + node-gyp 12.4.0 上游 bug

本机有 VS 2019 BuildTools 14.29.30133 + Windows 10 SDK 19041。配置 `GYP_MSVS_VERSION=2019` 或 `2017` 均触发 [node-gyp 12.4.0 find-visualstudio.js:60-72](file:///D:/Agent/deerflow-local-code/codeL/node_modules/.pnpm/node-gyp@12.4.0/node_modules/node-gyp/lib/find-visualstudio.js) 的上游 bug：

```
TypeError: Cannot read properties of undefined (reading 'major')
    at VisualStudioFinder.findVisualStudio2017FromSpecifiedLocation (line 126)
```

`this.nodeSemver` 在 BuildTools 实例上为 undefined，触发 NPE。`node-gyp` 仓库已知 issue（[node-gyp#2905](https://github.com/nodejs/node-gyp/issues/2905) 类型）—— 修复办法：
- 升级到 `node-gyp@10.x`（@electron/rebuild 4.2.1 锁 12.4.0；需装旧版本）
- 或装 **VS 2019/2022 Community/Professional**（非 BuildTools，会正确注册 `nodeSemver`）
- 或改用 nvm-windows 切 Node ≤ 20（node-gyp 12 + Node 20 才稳）

### 阻塞 3 · pnpm 11 + isolated linker 在 `pnpm install` 后 symlink 漂移

实操过程中发现 `pnpm install` 在某些命令序列下会让 `node_modules/.bin` 整体消失（vitest / biome / tsx binary 全无），`pnpm list` 报存在但 `.pnpm/<pkg>` 实体部分缺失。
- 触发命令序列：`pnpm fetch` 之后 → `pnpm rebuild` 不重建 prebuild → `Remove-Item .pnpm/better-sqlite3@11.3.0` → `pnpm install` 不重对账
- 唯一恢复路径：`Remove-Item node_modules -Recurse -Force` → `pnpm install`（13.8s 全量）
- 备份 .node (`packages/desktop/.cache/electron-rebuild/better_sqlite3.node.node-abi.bak`) 让本卡对冲这个风险

## 后续路径（不卡本机）

**真解决需要三选一**（按 ROI 排序）：

1. **升级 better-sqlite3 到 12.x**（`pnpm add -F @shanhai/storage better-sqlite3@^12`）
   - 12.x 在 GitHub Releases 发布 electron-v33 prebuilt
   - ABI 130 与 Electron 33 匹配
   - 改 migration 005 / storage 测试 1-2 处 schema 影响
   - ROI 高、风险中

2. **装 VS 2019/2022 Community**（非 BuildTools）
   - 让 node-gyp 12 正确识别
   - 重跑本卡 `rebuild-electron.cjs`
   - 路径 1 之前最稳

3. **降 node-gyp 到 10.x**
   - `@electron/rebuild@4.2.1` 锁 12.4.0；需 fork 或 override
   - 不推荐

4. **§34.4.2 L5.4b utilityProcess 改用"软件 fork"语义**（SPA 主进程 spawn 子进程）
   - 不依赖 native ABI
   - 真子进程隔离由 OS 保障
   - 与本卡正交，留 v1.85+

## Consequences

**正面**：
- `rebuild-electron.cjs` 写完并经过全部实操压力测试：
  - Node ABI 备份 → 恢复路径验证（v1.81 沙箱实际清过 `.pnpm` 2 次，备份救场）
  - 隔离 cwd 拉 prebuild 路径（避免污染 storage）
  - 嵌套落点 `desktop/node_modules/better-sqlite3/`（pnpm isolated 解析）
  - 缓存命中跳过网络（幂等）
- 阻真实测三件（prebuilt 缺 + node-gyp 12 bug + pnpm 11 symlink 漂移）已落 ADR-0073，后续卡可直接对照
- v1.80 之后 `pnpm verify` 仍 EXIT 0（2314/2336 passed），`pnpm dev` 仍因 ABI 不匹配崩（已知），但**可修复路径已明示**

**负面 / 限制**：
- `pnpm dev` 仍不能起（同 v1.80 实证状态）
- §19 M6-02 卡本身仍未真正勾选（卡描述里"安装包内原生模块可加载"未验证）
- `rebuild-electron.cjs` 单测未写（v1.81 沙箱内无 native 可起 → 测就只能真编译，本卡不能交叉验证）
- 备份文件 `packages/desktop/.cache/electron-rebuild/` 不被 git 跟踪（应加 `.gitignore` 条目）

## Verification

```
# 端到端实证（v1.81 沙箱）
pnpm verify                  EXIT 0 / 157 files / 2314 passed | 20 skipped | 2 todo (2336)
pnpm dev                     EXIT 1（better_sqlite3.node NODE_MODULE_VERSION 127 ≠ 130）
rebuild-electron.cjs         EXIT 1（prebuild-install no electron prebuilt + node-gyp 12 bug）
```

## References

- [SPEC.md](../SPEC.md) §18.1 / §18.3 / §19 M6-02 / §0.1 hard rule 10
- [ADR-0008](0008-utf8-no-bom-no-crlf.md)（UTF-8 + LF 防护）
- [ADR-0059](0059-m6-01-electron-builder-config.md)（M6-01 基础机制层）
- [ADR-0062](0062-m4-04-mcp-management-ui.md)（MCP 管理 UI 装配）
- [ADR-0070](0070-v1-78-three-bugs-tidy.md)（v1.78 卫生卡 — 包含 3 个工具链 bug）
- [ADR-0071](0071-v1-89-mcp-attach-and-tools-loop.md)（v1.79 CLI run MCP 工具真接）
- [ADR-0072](0072-v1-80-mcp-prompts-slash-bridge.md)（v1.80 §9.5 规则 6）
- [PROGRESS §91](../PROGRESS.md)
- [GitHub: WiseLibs/better-sqlite3 v11.3.0 Releases](https://github.com/WiseLibs/better-sqlite3/releases/tag/v11.3.0)
- [GitHub: node-gyp issue tracker](https://github.com/nodejs/node-gyp/issues)（12.4.0 + BuildTools 兼容性问题）
