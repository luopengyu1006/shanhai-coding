# ADR-0047 · A-5 — electron 依赖接真 + Electron 主进程入口 + dev 脚本

- **状态**：accepted
- **日期**：2026-10-12
- **关联**：[SPEC §2.2 / §2.4 / §11.7 / §18.1 / §19 M1-19 / M1-21 / M6-01](../SPEC.md) · [PROGRESS §4 stub #3 / § 当前状态快照 §4](../PROGRESS.md) · ADR-0014（勾选口径）· ADR-0024（ToolServices 类型守门）· ADR-0026（F-line：bootstrapRuntime 提级）

## 上下文

PROGRESS §4 长期登记三类「已勾选但不可用」stub，最末一项写得很直白：

> `desktop` 全包 — **`electron` 不在任何 `package.json` 依赖里**，靠手写 `main/electron-ambient.d.ts` 顶替；
> `main.ts:18-29` 把 `CONTENT_SECURITY_POLICY` / `DEFAULT_ALLOWED_EXTERNAL_DOMAINS` /
> `isAllowedExternalUrl` / `SECURITY_PRESET_WEB_PREFERENCES` 四个 `window-security.ts` 的符号
> 误从 `'electron'` 导入 → 该文件 9 个错误 ｜ M1-19（§19 已勾选）

`M1-19` 与 `M1-21` 这两张卡已被 `[x]` 标记（v1.14 起的 stub annotation）。PROGRESS §4 注释
又给了一个长期推不动的根因：**"utilityProcess 进程隔离"**这条 M1-21 真正的目标也是 stub，
三件事混在一起让谁也推进不动。

§2.4（"运行环境基线"）明确钉 `"Electron | ≥ 33（utilityProcess 稳定、Chromium 支持所需 CSS）"`；
§3.5 依赖白名单里 `electron` / `electron-builder | 桌面壳与打包 | 是 | M0/M4` ——换句话说
「electron 应当被允许」是规范的字面意图，只是当时 `desktop` 包没真正落实到 `package.json`。

`pnpm-workspace.yaml` 的 `allowBuilds` 早已含 `electron: true`（v1.41 起），所以装机
审批这一关是畅通的。

按 §0.2「单任务执行流」+ §0.1 hard rule 9「不实现未在本文档出现的功能」，本卡严格限定为：

1. `packages/desktop` 真装 `electron@33.0.0`（满足 §2.4 ≥ 33 底线）
2. `packages/desktop/electron-main.cjs`（CJS）作为 Electron 真入口，调 `bootstrapElectronEntry`
3. `packages/desktop/scripts/dev.mjs`（ESM）作为 `pnpm dev` 实现，spawn 本机 electron bin
4. `electron-main.cjs` 在 vitest / Node 单测环境下**不**自动拉起（防止 vitest 跑到一半真去开 GUI）
5. 全部有 14 个 vitest 用例做红→绿验收 + 「实测 electron bin 路径」反向实证

明**显不做**：utilityProcess 真进程化、HMR、vite-dev-server 装配、electron-builder 配置、
preload 打包。这些属于下一卡（M5-22 / M6-01）或 §19 M6-* 范围，按 SPEC §0.1 hard rule 9
「不在本卡新增 SPEC 外工作」原则拒绝诱惑。

## 决策

### 1. dep 与版本

`pnpm --filter @shanhai/desktop add -D 'electron@^33.0.0'` —— 实测装到 `electron@33.0.0`
（pnpm 11 默认 ranges 解析为精确版本反而更可复现）。devDep 而非 dep，原因：electron 是
**运行时**而非**库**——库消费者（`@shanhai/cli` / `@shanhai/eval` / 上层 app）不需要它。
distribute 时按 §18.1 electron-builder 把 `electron` 包外置，不会真正 ship 进应用 bundle。

### 2. `packages/desktop/electron-main.cjs` —— CommonJS 入口

Workspace `type: module` 但 Electron 主进程支持 CJS（Electron 28+ 也支持 ESM，本卡选
CJS 因为更简单的 require 语义）。`.cjs` 显式后缀避免 TypeScript verbatimModuleSyntax
擦除顶层 import 时与 ESM 模式混淆。

```js
'use strict';
let launched = false;
async function main() {
  launched = true;
  let dist;
  try { dist = await import('./dist/index.js'); }
  catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND' || err?.code === 'MODULE_NOT_FOUND') {
      console.error('[shanhai] electron-main: ./dist/index.js 未找到 ... 请先 pnpm --filter @shanhai/desktop build');
      process.exit(1); return;
    }
    throw err;
  }
  if (typeof dist.bootstrapElectronEntry !== 'function') { process.exit(1); return; }
  await dist.bootstrapElectronEntry();
}
function isElectronMain() {
  return require.main === module && typeof process.versions.electron !== 'undefined';
}
if (isElectronMain()) main();           // 真被 Electron 加载才自动拉起
module.exports = { isElectronMain, main, __launched: () => launched };
```

**关键护栏（被 vitest 14 用例守护）**：
- `isElectronMain()` 双 flag —— `require.main === module`（被 Electron 加载）AND
  `process.versions.electron !== undefined`（真是 Electron 进程）。vitest/Node 单测环境
  下两个条件都 false → `main()` 不自动拉起 → 测试不会因为副作用毁进程。
- `__launched()` 让测试断言"没被自动拉起"——保护 SPEC §0.1 硬规则 6「严格 TypeScript」 +
  测试离进程外行为。
- 缺 dist 给**明确指引**（`pnpm --filter @shanhai/desktop build`）而非 ENOENT 让 Electron
  闪烁关掉 —— 这是 SPEC §0.1 硬规则 10「配置类任务必须实证生效」的口径。

### 3. `packages/desktop/scripts/dev.mjs` —— ESM dev 入口

```js
#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const electronBin = require('electron');   // pnpm isolated linker 下解析到本机 electron.exe 字符串

if (typeof electronBin !== 'string' || electronBin.length === 0) { process.exit(1); }

const child = spawn(electronBin, ['.'], { cwd: desktopDir, stdio: 'inherit', env: process.env });
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => child.kill(sig));
child.on('exit', (code, signal) => {
  if (signal) { console.error(`[shanhai] dev: electron terminated by signal ${signal}`); process.exit(1); }
  process.exit(code ?? 0);
});
```

**为什么不写 `electron .` 直跑**：用户跑 `pnpm dev` 时 cwd 是仓库根而非 packages/desktop，
裸 `electron .` 会去找仓库根 package.json，main 指向 shanhai-coding 本体的 meta 包
而非 desktop → 错位。让 dev.mjs 自己 `import.meta.dirname` 跳到 desktop 再 spawn.

**为什么不内置 vite-dev-server / HMR / preload-bundle 装配**：这些是 §19 M5-23 / M1-27 /
M6-01 后续卡的预定内容。按 SPEC §0.1 hard rule 9 不在本卡掺入。

### 4. `packages/desktop/package.json` 改动

- `"main": "./dist/index.js"` → `"main": "./electron-main.cjs"` —— 库消费者走 `exports.default`
  仍指向 `dist/index.js`，库 import 不受影响；只有 Electron 的 `package.json main 解析` 走
  electron-main.cjs
- 新增 `"scripts.dev": "node ./scripts/dev.mjs"` —— `pnpm --filter desktop dev` 走这条
- `devDependencies.electron: "33.0.0"`（pnpm add 自动写入）

### 5. `packages/desktop/src/electron-main.test.ts` —— 14 用例全绿（红→绿）

```
describe('C · electron-main.cjs (M1-19 stub unstubbed)')         // 4
describe('C · scripts/dev.mjs (M1-19 stub unstubbed)')            // 2
describe('C · desktop/package.json (M1-19 stub unstubbed)')       // 4
describe('C · pnpm-lock.yaml (M1-19 stub unstubbed)')             // 2
describe('C · pnpm-workspace.yaml allowBuilds.electron ...')      // 1
describe('C · electron binary resolves at runtime ...')           // 1  (反向实证)
                                                            ── 14 total
```

最关键的一条**反向实证** (§0.1 硬规则 10)：

```ts
it("'electron' resolves to a string path from packages/desktop context", () => {
  let resolved: unknown;
  expect(() => {
    const desktopRequire = createRequire(resolve(desktopDir, 'noop.cjs'));
    resolved = desktopRequire('electron');
  }).not.toThrow();
  expect(typeof resolved).toBe('string');
  expect(/\.exe$|electron$/.test(resolved as string)).toBe(true);
});
```

CI 离线 / `pnpm i` 未真跑 / `allowBuilds` 漏配 三种典型「假绿」场景，只要触发任一
就抛错或拿模块对象，断言失败 → 红。pnpm-lock.yaml 写入后，此断言就只能绿。

### 6. 顺手修了一个 hidden bug

`packages/desktop/src/main/main.ts:108,117` 原代码用的 inline parameter type：

```ts
webRequest.onBeforeRequest((details: { url: string }, cb: (resp: unknown) => void) => { ... });
webRequest.onHeadersReceived((details: { responseHeaders: Record<string, string[]> }, cb) => { ... });
```

ambient `electron-ambient.d.ts` 写过自签名覆盖，electron 真正装了之后**真类型**取代之
→ 两个 callback signature 与 `Session.webRequest.onBeforeRequest / onHeadersReceived` 的
`OnBeforeRequestListenerDetails / CallbackResponse` / `OnHeadersReceivedListenerDetails /
HeadersReceivedResponse` 不兼容（TS2345）。

修复：移除 inline 参数标注，让 tsc 从 `session.webRequest.onBeforeRequest` 的签名推断
`details` / `cb` 的真类型。该 bug 被 ambient 掩盖了 N 个月（PROGRESS §4 也提过
"render 部分受 ambient 影响"），今天 A-5 装机一次性暴露，按 SPEC §0.1 硬规则 5「严格
TypeScript」修正。

`electron-ambient.d.ts` 不删（仍提供 `process.versions`、`__dirname`、`node:url` 等可
vitest 用的 ambient），但所有 `electron` 主体类型已被真 npm 包接管。

### 7. `UTILITY_PROCESS_DEFAULT_OPTIONS` —— 不消费、保留定义

SPEC §2.2 / §11.7 字面要求 `utilityProcess` 拉起与心跳，本卡**仅把「electron 依赖」
这条装上，utilityProcess 拉起的代码层保持「spec 之外的 future work」**。窗口安全侧
`window-security.ts` 的 `UTILITY_PROCESS_DEFAULT_OPTIONS` 仍在定义暴露；后续一卡在
`bootstrapRuntime` 之后写一个 utilityProcess sub-bridge 时消费之。

## 拒绝的备选

- **(a) 在 main.ts 内部起 utilityProcess.fork()**：技术上可以一行实现，但起 utilityProcess
  的时机是 IPC router 注册前 → 需重写 `§13` 全部 IPC 拓扑，且与 `IS_ELECTRON_ENTRY` 守门
  协同难度高；不在本卡范围
- **(b) 同时把 bootstrapRuntime 切到独立 utilityProcess**：是 M1-21 Step 2 / M5-22 的真正
  目标；本卡按 SPEC §0.2「做窄」原则**拒绝摊开**——否则一卡做不到 verify 守门
- **(c) 用 tsx 跑 .ts 而非 tsc build 出 .js 后跑**：tsx 不支持 verbatimModuleSyntax 的
  擦除、且与 Electron 的 CJS 主进程启动方式不兼容；保持 tsc -b 产物加载
- **(d) electron-builder / vite-dev-server / preload-bundle**：都是 SPEC 后续卡（M6-01 /
  M5-23 / M1-27），按 §0.1 hard rule 9 拒绝诱惑

## 影响

- §19 M1-19 / M1-21 脚注精化（`v1.54`）："electron 依赖已 A-5/ADR-0047 接真；utilityProcess
  进程隔离切真进程仍待 M5-22"。M6-01 electron-builder 卡仍是「未勾选」——§19 M1-19/
  M1-21 残余只剩 utilityProcess 跨进程
- `UTILITY_PROCESS_DEFAULT_OPTIONS` 在 window-security.ts 的定义保留（语义合法、类型
  已通过 9 个安全单测），下一卡消费
- `packages/desktop` 实际可执行 `pnpm --filter desktop dev`（在有显示器的环境下能拉起 GUI；
  sandbox headless 环境只见主进程跑通即退出，符合预期）
- 12 个新增测试用例（NET 全量：2018 passing）

## 验证

| 步骤 | 命令 / 操作 | 预期 |
|---|---|---|
| 1 | `pnpm config list \| grep allowBuilds` | `electron: true`（§3.3 + ADR-0011 已就绪） |
| 2 | `pnpm --filter @shanhai/desktop add -D 'electron@^33.0.0'` | 装到 `electron@33.0.0` + `@electron/get@2.0.0` |
| 3 | `cat pnpm-lock.yaml \| grep electron@` | 至少 2 处 `electron@33.0.0`（desktop 节 + root 节传递依赖） |
| 4 | `node -e "console.log(require('electron'))"` from packages/desktop | 路径字符串 → `.pnpm/electron@33.0.0/node_modules/electron/dist/electron.exe` |
| 5 | `<electron.exe> --version` | `v33.0.0` |
| 6 | `pnpm vitest run src/electron-main.test.ts` | 14 / 14 passing |
| 7 | `pnpm verify` | 全绿（biome 0 / boundaries 0 / ci:guard ✓ / typecheck 14 workspace 0 / vitest **141 files / 2018 passed / 5 skipped / 2 todo / 0 failed**） |
| 8 | `pnpm --filter @shanhai/desktop build` | tsc -b 产出 dist（含 `dist/main/main.js`），dist/index.js 暴露 `bootstrapElectronEntry` |
| 9 | `pnpm --filter desktop dev` | spawn electron . → 主进程启动；缺 `index.html` 时 vite dev server 未起 → 渲染首屏空白（预期；M6-01 electron-builder / M1-27 后续） |

---

**下一步候选（按 SPEC §19 自然顺序，建议下一张）**：

1. **utilityProcess 真进程化（M1-21 Step 2 / M5-22）** —— 把 `bootstrapRuntime`
   从主进程移到 `utilityProcess.fork(...)` 内；主进程仅保留 BrowserWindow + IPC bridge。
   涉及真跨进程 IPC 测试（沙箱内难端到端，故需 `MultiInstancePool` 替身）
2. **M5-18 仪表盘 v2** —— renderer 跨 6 个 IPC channel（按 role / model / 日 / 月 / 预算条
   / 裁剪明细）；SQL 加 GROUP BY；PRELOAD 扩 channel
3. **M5-17 Trace UI** —— 8 个合同（TraceSpan 类型 + TraceRepository + 5 个 span 埋点 +
   3 个 IPC channel + renderer 火焰图组件）
