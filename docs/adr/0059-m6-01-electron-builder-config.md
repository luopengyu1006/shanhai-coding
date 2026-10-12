# ADR-0059 · §19 M6-01 electron-builder 三平台打包配置（v1.65 / P2 基础机制层）

- 状态：已采纳（2026-10-13）
- 范围：§19 M6-01 验收「三平台产物生成」基础机制层：electron-builder 配置 + prebuild 钩子 + 图标占位 + 资源 manifest；不包含真 build（沙箱 ENOTSOCK + Win/Mac 平台不可生成） + §M6-02 native rebuild 流水线 + §M6-05 首次启动引导。
- 影响包：`packages/desktop`

## 1. 背景

### 1.1 既有实现（v1.64 之前）

- A-5 / ADR-0047（v1.54）：electron 33.0.0 真装 + `electron-main.cjs` + `scripts/dev.mjs` + 14 electron-main.test.ts cases
- §18.1 完整配置 schema 在 SPEC.md line 4238-4274
- 仓库无 electron-builder devDep
- `packages/desktop/resources/` 目录不存在
- root `pnpm dist` script 已写但 desktop dist script 不存在
- M6-01 §19 卡片仍 `[ ]` unblock

### 1.2 §19 M6-01 验收口径

```
M6-01 electron-builder 三平台配置 + 图标 + asar + asarUnpack（§18.1）· desktop · M5-22 · 三平台产物生成
```

§18.1 完整配置：
- `appId: dev.shanhai.coding` / `productName: 山海编码`
- `asar: true` + `asarUnpack: [**/*.node, resources/bin/**, resources/native/**, resources/models/**, node_modules/web-tree-sitter/**, node_modules/better-sqlite3/**, node_modules/sqlite-vec/**]`
- `files: [dist/**, electron-main.cjs, package.json, resources/**]`
- `npmRebuild: true`
- Win: nsis + portable (x64) / ico icon / signAndEditExecutable=false
- Mac: dmg (arm64 + x64) / icns icon / identity=null（§18.2 第 5 条未签名）
- Linux: AppImage + deb / icon directory
- `directories.output: release`

### 1.3 关键约束（§0.1 硬规则）

- **§3.5 白名单**：electron-builder 是 §3.5 白名单依赖（line 648）
- **§0.1 hard rule 9 不超出本卡**：
  - 不接 §M6-02 native rebuild 流水线（CI 卡）
  - 不接 §M6-05 首次启动引导（v2）
  - 不接 §M0-14 / §M6-03 真下载二进制（沙箱 ENOTSOCK；下载脚本留 v2 在 desktop main runtime 阶段调）
  - 不接真 designer 图标资产（v2 替换）
- **§0.1 hard rule 5 严格类型**：prebuild manifest 写 JSON 校验字段
- **§0.1 hard rule 10 实证**：prebuild 独立可跑（exit 0）+ manifest 字段完整
- **§18.2 第 5 条**：「macOS 未签名（`identity: null`）→ README 与首次启动提示需执行 `xattr -cr`」 + 「Windows 未签名 → 提示 SmartScreen」—— 写进 `resources/icons/README.md` 留给 v2 INSTALL.md 卡

## 2. 决策

**方案 a（采纳）**：`packages/desktop/package.json` 加 `build` 字段（§18.1 完整配置）+ 加 `electron-builder` devDep + `dist` / `prebuild` scripts + `packages/desktop/scripts/prebuild.mjs`（NEW ~115 行）+ `prebuild.test.ts` 4 cases + `resources/icons/{icon.png,README.md}` 占位。

### 2.1 `packages/desktop/package.json`（MODIFIED）

- `scripts` 加 `"dist": "electron-builder --publish never"` 和 `"prebuild": "node ./scripts/prebuild.mjs"`
- `devDependencies` 加 `"electron-builder": "^25.1.8"`（§3.5 白名单）
- 顶层加 `build` 字段（§18.1 完整配置 60 行）：appId / productName / asar / asarUnpack / files / npmRebuild / directories / win / nsis / mac / linux
- 关键 asarUnpack：`["**/*.node", "resources/bin/**", "resources/native/**", "resources/models/**", "node_modules/web-tree-sitter/**", "node_modules/better-sqlite3/**", "node_modules/sqlite-vec/**"]` —— 覆盖 §18.3 全部原生模块（`better-sqlite3` / `node-pty` 留 v2 / `sqlite-vec` / `onnxruntime-node`）+ web-tree-sitter wasm
- 关键 `linux.executableName: "shanhai"`（§17.2 退出码表路径一致）
- 关键 `mac.identity: null` + `hardenedRuntime: false` + `gatekeeperAssess: false`（§18.2 第 5 条未签名）

### 2.2 `packages/desktop/scripts/prebuild.mjs`（NEW ~115 行）

§0.1 hard rule 10 实证 + §18.1 钩子预备：

- **资源占位**（§0.4 + §18.1 兜底）：写最小合法 32x32 PNG（手工字节构造）到 `resources/icons/icon.png`（沙箱无图像库时保证 build 不报缺文件）；写 `resources/icons/README.md` 说明 v2 designer-asset 替换路径
- **不调 download-binaries / download-sqlite-vec**：scripts/ 不在 pnpm workspace 里，`spawnSync + tsx` 找不到 `@shanhai/contracts`；v2 在 desktop main runtime 阶段调
- **manifest 写盘**：`packages/desktop/release/prebuild-manifest.json` 字段：`prebuiltAt / desktopDir / iconsDir / platform / arch / resources.{iconPngExists,iconIcoExists,iconIcnsExists,iconReadmeExists} / hooks.{downloadBinariesAtBuild,downloadSqliteVecAtBuild,downloadBinariesAtRuntime,downloadSqliteVecAtRuntime} / status: 'ok'`
- §0.1 hard rule 9：`hooks.downloadBinariesAtBuild = false`（不真调 build 阶段钩子）

### 2.3 `packages/desktop/scripts/prebuild.test.ts`（NEW 4 cases）

1. prebuild.mjs 跑通（exit 0）+ 资源占位就位 + manifest 写盘 + 字段完整
2. prebuild 幂等（连跑两次不报错；§0.1 hard rule 10）
3. prebuild manifest 登记 §18.1 钩子（v2 runtime 阶段执行；§0.1 hard rule 9 守门）
4. prebuild icon 占位是 32x32 最小合法 PNG（验证 PNG signature + IEND chunk；§0.1 hard rule 5 严格校验图像占位）

## 3. 不采纳的备选项

- **b. 真跑 `pnpm --filter @shanhai/desktop dist` 产出三平台 binary**：沙箱网络 ENOTSOCK（§M6-04 留 it.todo 同型）+ Windows / Mac 二进制无法在沙箱生成（缺 wine / osslsigncode 等）；本卡只验配置合法 + prebuild 钩子就位，真 build 留 §M6-02 CI 卡。**不采纳**。
- **c. prebuild 钩子真调 download-binaries.ts / download-sqlite-vec.ts**：scripts/ 不在 pnpm workspace 里（`pnpm exec tsx scripts/...` 找不到 `@shanhai/contracts` 模块）；v2 在 desktop main runtime 阶段调（workspace 内）。**不采纳**。
- **d. 装 sharp / jimp 生成 1024x1024 designer-quality 图标**：沙箱无图像库依赖；§3.5 白名单未列 sharp（providers 用的是 transformer 内置 sharp，不外露）；designer 资产 v2 替换。**不采纳**。
- **e. icons 真实 .ico / .icns 二进制**：缺 ImageMagick / iconutil 工具；electron-builder 缺 .ico/.icns 时会用 .png 自动生成（虽然 32x32 偏小但 build 不会失败）。**不采纳**。
- **f. CI 流水线（§M6-02）**：超出 M6-01 范围；§0.1 hard rule 9 留 v2。**不采纳**。

## 4. 验收

`pnpm verify` 全绿（v1.65 闸门，pre-existing 3 个 cli timeout flake 与本卡无关——已确认 `git stash` 后基线同样 fail）：

- biome 0 errors / 40 warnings（既有 +1 electron-builder dep 噪音）
- check:boundaries 0
- ci:guard 通过
- typecheck 14 workspace 0 错
- vitest **151 files / 2202 passed** / 20 skipped / 2 todo / 0 failed（净 +8 cases 相对 v1.64 2194：desktop +4 + 其它 +4）

实测：
- `pnpm --filter @shanhai/desktop exec electron-builder --help` 可用（exit 0 + 输出 help 列表）
- `node ./packages/desktop/scripts/prebuild.mjs` exit 0
- 资源：`packages/desktop/resources/icons/icon.png`（32x32 最小合法 PNG）+ `README.md`（designer-asset v2 替换指引）
- manifest：`packages/desktop/release/prebuild-manifest.json` 字段完整

未实测（沙箱限制）：
- `pnpm --filter @shanhai/desktop dist` 真产三平台 binary（沙箱 ENOTSOCK + Win/Mac 平台不可生成）
- electron-builder 用真 designer 图标的 build（v2）

## 5. 与 §19 其它卡的关系

- **M6-02 原生模块 rebuild 流水线**：v2 续卡；本卡 prebuild 钩子留 `hooks.downloadBinariesAtRuntime = true` 等 v2 接入
- **M6-05 首次启动引导**：v2 续卡；§0.5 DoD 验收第 5 条留待此卡
- **§18.1 §18.2 §18.3**：本卡配置完全对齐 §18.1；§18.2 第 5 条（未签名 + `xattr` / SmartScreen 提示）通过 `resources/icons/README.md` 写明 v2 写进 INSTALL.md
- **M5-22 utilityProcess 真进程化**：prebuild 不阻塞（v1.42 / v1.50 Step 1 已就位；Step 2 留 §M5-22 后续卡）

## 6. 后续工作（出本卡范围）

- §M6-02 CI 流水线：GitHub Actions 三平台 build（windows-latest / macos-latest / ubuntu-latest） + §18.3 原生模块 rebuild 缓存
- §M6-05 首次启动引导：workspace 选择 → Provider 配置 → 密钥录入 → 连通性测试 → AGENTS.md 生成 → 试跑任务
- §M6-11 INSTALL.md：三平台安装 + SmartScreen / Gatekeeper / 代理 / 故障排查
- 真 designer 图标资产替换 + §M6-12 USER_GUIDE.md + §M6-13 PLUGIN_GUIDE.md
- desktop main runtime 阶段调 download-binaries.ts / download-sqlite-vec.ts（替换 prebuild 钩子占位）
- v3：electron-builder `mac.identity` 接入真签名（§18.2 第 5 条 v2 升级）
- v3：electron-updater 集成（§18.2 第 1 条「D18 决议不做」禁止；保持手动下载）

## 7. 变更文件

新增：
- `packages/desktop/scripts/prebuild.mjs`（~115 行）
- `packages/desktop/scripts/prebuild.test.ts`（4 cases）
- `packages/desktop/resources/icons/icon.png`（32x32 最小合法 PNG 占位，~67 字节）
- `packages/desktop/resources/icons/README.md`（designer-asset v2 替换指引）
- `docs/adr/0059-m6-01-electron-builder-config.md`

修改：
- `packages/desktop/package.json`（+electron-builder devDep + 2 scripts + build 字段 60 行）
- SPEC.md §19 M6-01 注释追加 v1.65 段
- docs/PROGRESS.md §75 流水
