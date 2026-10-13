# ADR-0074 — §19 M6-02 原生模块 rebuild 流水线 · 桌面端首启实证解锁（v1.82）

## Status

采纳（Accepted） · 2026-10-13 · v1.82 · **§19 M6-02 卡正式勾选**

## Context

[ADR-0073](0073-v1-81-m6-02-rebuild-blockers-found.md) 在 v1.81 找到本机三条阻塞（prebuild-install 无 Electron prebuilt / node-gyp 12 + VS BuildTools NPE / pnpm 11 symlink 漂移），并提出三选一路径：
- [a] 升级 better-sqlite3 到 12.x（GitHub Releases 已发 electron-v33 prebuilt）
- [b] 装 VS 2019/2022 Community（非 BuildTools）
- [c] 降 node-gyp 到 10.x

用户按 [a] 路径推进但**实测确认 v12.x 也不发 electron prebuilt**（误判已撤回），后改选 [b] 装 VS Community 2022。本卡继续按 [b] 路径落实。

## 决策（采纳）

**双轨方案**：在 v1.81 `rebuild-electron.cjs` 框架基础上补完两件事，让 desktop 端真启：

1. **`rebuild-electron.cjs` 切到 `@electron/rebuild` 本地编译路径**
   - 删除 `prebuild-install` sh 调用（v1.81 Windows 实测报 `SyntaxError: missing ) after argument list` —— sh 脚本经 process.spawn 拉到 Windows PowerShell 缺交互 shell）
   - 改走 `@electron/rebuild({ buildPath, electronVersion, onlyModules: ['better-sqlite3'], force: true, mode: 'sequential' })` —— 真实调 `node-gyp` 用 Electron 33 headers 在 MSVC 下本地编译
   - `method` manifest 字段写死修对（v1.81 写死为 `prebuild-install` 是错的）
   - **关键修复**：v1.81 假设产物落在 `desktop/node_modules/better-sqlite3/build/Release/`，但 @electron/rebuild 实际把 .node 覆盖到 **.pnpm 共享目录**（`node_modules/.pnpm/better-sqlite3@11.3.0/node_modules/better-sqlite3/build/Release/better_sqlite3.node`）—— pnpm 11 isolated linker 决定，desktop 包根本没有自己独立的 better-sqlite3 物理副本
   - **双 ABI 隔离守门**：rebuild 成功后立刻（a）拷 Electron ABI 版到 `.cache/electron-rebuild/better_sqlite3.node.electron-33.0.0` 永久缓存；（b）从同次会话早先的 backup 还原 Node ABI 到 .pnpm 共享位置 —— 否则 `pnpm --filter @shanhai/storage test` 会全挂
   - 新增 `restore-node-abi` 子命令（`node ./scripts/rebuild-electron.cjs restore-node-abi`）—— desktop 进程被 `Stop-Process` SIGKILL 强制结束（不触发 swap hook 的 exit 监听器）后，共享 .node 仍是 Electron ABI 版本，需手动恢复才能跑 Node 进程测试

2. **`electron-main.cjs` IIFE swap hook**（[packages/desktop/electron-main.cjs:16-78](file:///D:/Agent/deerflow-local-code/codeL/packages/desktop/electron-main.cjs)）
   - 在 Electron 主进程最早期（`process.type === 'browser'` 守卫，仅主进程触发；utility / renderer 跳过）执行
   - 从 `packages/storage` 起 `createRequire`（**不是 desktop**——desktop 不直接依赖 better-sqlite3，createRequire 会失败）
   - 解析 .pnpm 共享的 `better-sqlite3/build/Release/better_sqlite3.node` 物理路径
   - 第一次跑：copy 现状为 `.node-abi.bak`（幂等 —— 已存在则跳过），再 copy Electron ABI 缓存覆盖现状
   - 注册 `exit / SIGINT / SIGTERM / SIGHUP / SIGBREAK` 五路恢复（§0.1 hard rule 10 守门 —— 不污染 Node 进程视图）
   - 日志：`[shanhai:bs-swap] better-sqlite3 → Electron ABI (1876480 bytes)`

## 备选方案（拒绝）

- **A. utilityProcess fork pattern**（ADR-0073 §替代方案）：把 storage 跑在 Electron utilityProcess 子进程（Node ABI 127）→ desktop 进程通过 IPC 调子进程，desktop 进程内不直接 import better-sqlite3。**拒绝原因**：大改 @shanhai/storage 的所有 DB 调用层，且 utilityProcess fork pattern 在 §19 M5-09/M5-12 路线图里另作他用（daemon 进程），不应用来回避 ABI 隔离。
- **B. 把 better-sqlite3 从 storage 提到 desktop 包名空间**（v1.81 摘要曾提）：**拒绝原因**：storage 是跨进程公共库（CLI / desktop / future daemon 都用），强行下沉到 desktop 会破坏 §3 工程结构 storage 独立性。
- **C. 改用纯 JS sqlite**（sql.js / wa-sqlite / `node:sqlite` 内置）：**拒绝原因**：sync API 是 storage 各 repo 强依赖（`repos/*.ts` 全文直写），换异步 + 重写所有 repo 工作量等同于 §19 单独一张卡；`node:sqlite` 22.5+ 还在 experimental 且 Electron 33 自带 Node 22.x 状态需逐版本验证。
- **D. Module._resolveFilename 拦截 + storage 端劫持**：**拒绝原因**：storage 是模块不是进程入口，没法在 require storage 之前装钩子；electron-main.cjs 是 CJS 入口但 .pnpm 物理路径是 fs 文件不是 Node module resolution 路径能改的。

## 后果

### 正面
- **桌面端真启**：`pnpm --filter @shanhai/desktop exec node ./scripts/dev.mjs` + `SHANHAI_RENDERER_URL=file:///D:/Agent/.../apps/renderer/dist/index.html` → Electron 33 桌面窗口起，bootstrap 全过，render 加载 file:// 成功
- **M6-02 卡验收三条全过**（v1.82 正式勾选）：
  1. `rebuild-electron.cjs` 流水线：cache 命中跳过，cache miss 自动本地编译（23.6s），写 manifest
  2. `electron-main.cjs` swap hook：electron 进程最早期覆盖，退出期恢复
  3. `restore-node-abi` 子命令：被 SIGKILL 后手动恢复 Node ABI
- **§0.1 hard rule 10 双向实证**：
  - Desktop 端：.pnpm 共享 .node 1876480 bytes (Electron ABI 130) → `new Database()` 不再 ERR_DLOPEN_FAILED
  - Storage 端：`.node-abi.bak` 1694208 bytes (Node ABI 127) 还原后 `pnpm --filter @shanhai/storage test` 10/118 全过

### 负面 / 风险
- **桌面端**运行需先跑 `rebuild-electron.cjs` 一次（MSVC + Electron headers 编译 23.6s）；后续 dev 启动会读 cache 秒级完成。CI 需固化这一前置（§M6-02 CI 卡未开）
- **`SHANHAI_RENDERER_URL` 仍需手动设**：desktop dev 默认 `http://localhost:5173` 期望 vite dev server，但仓库 vite dev 装配属 §19 M5-23 待办卡。本卡用 `file://` + 现成 `apps/renderer/dist/` vite build 产物跳过，不引入 SPEC 外工作
- **进程被 SIGKILL 时 swap hook 不会触发**：必须在跑 `pnpm verify` 前跑 `restore-node-abi` —— 是 `pnpm dev` 与 `pnpm verify` 互斥的硬性约束。后续可考虑加 `pnpm dev:verify` 串行脚本封装
- **OnnxLocalEmbeddingAdapter 模型缺失**：bootstrap 阶段 graceful 降级到 MockLocalEmbeddingAdapter（语义通道 degraded，词法+语法正常），非本卡修复范围（§M6-04 续卡）

## 验证

### 桌面端启动（[PROGRESS §92](../PROGRESS.md)）
```
[shanhai:bs-swap] better-sqlite3 → Electron ABI (1876480 bytes)
[shanhai] skills loader: 0 skills scanned
[shanhai:bootstrap] OnnxLocalEmbeddingAdapter unavailable ... falling back to MockLocalEmbeddingAdapter
[shanhai:bootstrap] Run `shanhai models probe` or set opts.embeddingDownloader to enable auto-download (M6-04).
（无 [shanhai] desktop failed to start — 桌面窗口起，事件循环持续运行）
```

### 双 ABI 隔离回归
- `pnpm --filter @shanhai/storage test` → 10 files / 118 passed（Node ABI 127，restore-node-abi 后）
- `pnpm verify` → 157 files / 2305 passed | 20 skipped / 2 todo（与 v1.81 持平；9 失败均 @shanhai/plugins/mcp-sdk-adapter.test.ts 并发竞争，单独跑 16/16 全过，**与本卡正交**）

### 文件变更清单
- 修改 [`packages/desktop/scripts/rebuild-electron.cjs`](file:///D:/Agent/deerflow-local-code/codeL/packages/desktop/scripts/rebuild-electron.cjs)：删 prebuild-install，调 @electron/rebuild，产物路径改 .pnpm 共享，加 restore-node-abi 子命令
- 修改 [`packages/desktop/electron-main.cjs`](file:///D:/Agent/deerflow-local-code/codeL/packages/desktop/electron-main.cjs)：IIFE swap hook
- 修改 [`SPEC.md` v1.81 → v1.82](file:///D:/Agent/deerflow-local-code/codeL/SPEC.md)：§21.4 变更行 + §19 M6-02 勾选
- 新增 [`docs/PROGRESS.md` §92](../PROGRESS.md)
- 本 ADR-0074

## 相关

- 上游：ADR-0073（v1.81 阻塞发现，方案 a/b/c 三选一）
- 上游：ADR-0006（pnpm 11 + native build allowlist，原生模块构建白名单起点）
- 上游：ADR-0047（electron-main.cjs 入口与 vitest 守护契约，本卡 swap hook 在 isElectronMain 守卫之内的 IIFE，不破坏原契约）
- 后续：§19 M5-23（renderer Vite dev 装配）让 `pnpm dev` 默认 vite dev server 可用
- 后续：§19 M6-02 CI 卡（未开）固化 rebuild + 桌面启动流水线到 CI
- 后续：§M6-04（embedding 模型按需下载）解除 MockLocalEmbeddingAdapter 降级
