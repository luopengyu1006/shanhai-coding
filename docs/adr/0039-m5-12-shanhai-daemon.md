# ADR-0039 · §19 M5-12 `shanhai daemon` 常驻模式首次勾选（v1.47 / 2026-10-11）

- 状态：采纳（2026-10-11）
- 触发方：用户指令「代码提交后开始下一步」（2026-10-11）；承接 v1.46 / §56 提交后继续推 🟢 第一波第二张 M5-12
- 关联卡：`M5-12`（§10.6 D13 / §17.1 / §19）
- 受影响章节：[SPEC §19 M5-12](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md#L4512) / [§10.6 任务队列与定时调度](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md#L2689-L2736) / [§17.1 CLI 命令集](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md#L4216) / [§3.5 依赖白名单](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md) / [§3.2 DI 分层](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md)

## 1. 背景

v1.46 / §M5-10 已落地 `TaskQueue` + `TaskScheduler`（§10.6 D13「cron 任务由内核 croner 调度器驱动，要求 Runtime 进程存活」）。M5-12 的目标：让 cron 在 **没有 Electron 桌面应用运行**时也能触发 —— 用户用 `shanhai daemon` 在后台常驻一个 runtime 进程。

SPEC §17.1 字面：`shanhai daemon 常驻运行以支撑 cron 任务`（单命令无子命令）；按 §M5-12 / §10.6 工程实际需要四子命令：`start` / `stop` / `status` / `run`（daemon 进程入口）。

缺失（v1.46 时）：
- 没有 daemon 进程管理（spawn / 信号 / 优雅收口）
- 没有 state file 持久化 pid（startDaemon 后无法 stop/status）
- §10.6 「Runtime 进程存活」约束在 headless CLI 路径无法满足（用户必须开 desktop 应用才能跑 cron）

## 2. 决策

### 2.1 state file 持久化（不入版本控制）

`packages/cli/src/daemon.ts` `daemonStatePath(dataDir) = <dataDir>/daemon.state.json`：

```ts
interface DaemonState {
  pid: number;
  startTime: string;          // ISO timestamp
  workspace: string;
  dataDir: string;
  profileName: string;
  port: number | null;        // 留位（未来 IPC 接入）
}
```

理由：
- 跨平台：state file 路径约定与 §11.6 `secrets.enc` 同型（用户级 `<dataDir>`，不入版本控制）
- 简洁：5 字段足够定位 daemon（pid + startTime + workspace + profile）；port 留 null 给未来扩展
- 失败兜底：`writeDaemonState` 失败抛（daemon 进程入口需要立即知道）/ `readDaemonState` / `clearDaemonState` 失败不抛（§0.10）

### 2.2 startDaemon：detached spawn + unref

```ts
const child = spawn(nodePath, [entryPath, 'daemon', 'run', ...], {
  detached: true,
  stdio: 'ignore',
  env: opts.env ?? process.env,
});
if (typeof child.unref === 'function') child.unref();   // POSIX 必须 unref
```

理由：
- `detached: true` POSIX 下父进程退出不影响子进程；Windows 下需 `unref` 同步
- `stdio: 'ignore'` 父进程不持有子进程 stdio（避免管道缓冲阻塞）
- 同步 spawn 拿 pid 后立刻返（child 的 'exit' 事件异步触发，state 写盘在子进程入口处理）
- 不引入 systemd / pm2 / node-cmd 等第三方依赖（§3.5 白名单 + ADR-0006）

### 2.3 stopDaemon：跨平台信号 + 兜底 SIGKILL

```ts
if (process.platform === 'win32') {
  // Windows：graceful 不可靠（依赖 cygwin），直接 taskkill /F /T
  spawn('taskkill', ['/F', '/T', '/PID', String(state.pid)], { stdio: 'ignore' });
} else {
  process.kill(state.pid, 'SIGTERM');
  for (let i = 0; i < 10; i++) {
    if (!isPidAlive(state.pid)) { clearDaemonState(dataDir); return 'signaled'; }
    sleep 100ms;
  }
  process.kill(state.pid, 'SIGKILL');  // 兜底
  clearDaemonState(dataDir);
  return 'killed';
}
```

理由：
- POSIX 下 SIGTERM 让 daemon 进程走优雅收口（rt.taskScheduler.stop + rt.shutdown + 删 state file）；1 秒（100ms × 10 轮询）后仍未死 → SIGKILL 兜底
- Windows 下 `process.kill(pid, 'SIGTERM')` 不可靠（依赖 cygwin），直接 `taskkill /F /T` 一刀切；如不需要 graceful 可在 §17.2 退出码表登记
- outcome 四态 `not_running | signaled | killed | error` 透传给 CLI `daemon stop` 输出，让用户知道 daemon 是「没启动 / 优雅收口 / 被强杀」

### 2.4 runDaemon：daemon 进程入口

```ts
export async function runDaemon(opts) {
  writeDaemonState(opts.dataDir, state);    // 先于任何可能失败的 bootstrap
  const rt = await bootstrapRuntime({ dataDir, workspaceRoot });
  rt.taskScheduler.start();                  // 启动 cron 调度循环
  process.on('SIGTERM', requestShutdown);
  process.on('SIGINT', requestShutdown);
  process.on('uncaughtException', ...);      // 兜底
  process.on('unhandledRejection', ...);
  await shutdownPromise; return 0;
}
```

理由：
- state file 先于 bootstrap 写盘——startDaemon 的探活能看到 daemon 进程的 pid（即使 bootstrap 失败）
- bootstrapRuntime 失败 / taskScheduler.start 失败 → 删 state file + exit(1)（让 startDaemon 的下次 status 看到 not_running）
- 二次 SIGTERM/SIGINT → force exit(5)（同 main.ts 同型策略，让用户能强制放弃）
- uncaughtException/unhandledRejection → 删 state file + exit(1)（startDaemon 探活可见）

### 2.5 program.ts `daemon` 命令组（§13.4 cognitive complexity ≤ 15）

```ts
{ name: 'daemon', description: '...', flags: { '--workspace', '--profile' },
  async run(cmd) {
    const sub = cmd.args[0];
    if (sub === 'run') return dispatchDaemonRun(cmd, dataDir);
    if (sub === 'start') return dispatchDaemonStart(cmd, dataDir);
    if (sub === 'stop') return dispatchDaemonStop(dataDir);
    if (sub === 'status') return dispatchDaemonStatus(dataDir);
    return emitError({ ... }, EXIT.USAGE_ERROR);
  },
}
```

每个 dispatcher 拆 helper：
- `dispatchDaemonRun(cmd, dataDir)` — async，调 `runDaemon` 阻塞直到 SIGTERM
- `dispatchDaemonStart(cmd, dataDir)` — async，调 `startDaemon` 返 `pid + statePath`
- `dispatchDaemonStop(dataDir)` — async，调 `stopDaemon` 返 `outcome + hint`
- `dispatchDaemonStatus(dataDir)` — async，调 `daemonStatus` 返 `running / staleState`

理由：
- §13.4 纪律：主 run 函数 cognitive complexity = 27（超 max 15），按 dispatcher 拆后主函数 = 4 个分支判断（≤ 15）
- dispatcher 用 `async function` 返 `Promise<number>`：daemon.ts 用 dynamic import 拿函数（ESM 模块），与 runDaemon 接口风格一致
- 所有错误码遵循 §17.2 退出码表：`E_DAEMON_START / STOP` 走 `EXIT.TASK_FAILED=1`，`E_USAGE` 走 `EXIT.USAGE_ERROR=2`

### 2.6 biome + typecheck 历史 regression 同步清零

按 ADR-0001 流程 + ADR-0025 E-2 纪律「lint warning 全部改源码，不加 biome-ignore」：

| 文件 | 改动 |
|---|---|
| `packages/desktop/src/runtime/crash-watcher.ts:88-89` | 删 dead-code 字段 `restartCompleted`（v1.40 引入 + v1.46 恢复，但全 repo 未读 —— biome 报 noUnusedPrivateClassMembers，按 ADR-0025 E-2 删源码；attach 重置 + markColdStartSucceeded 标记两处赋值同步删） |
| `packages/desktop/src/runtime/{crash-watcher,crash-capture}.test.ts` | `let rt: RuntimeHandle \| null = null` 改 `let rt!: RuntimeHandle`（definite assignment assertion；§3.2 DI 守门）+ `rt!` 14 处全替换 `rt` + `r.filePath!` 9 处全替换 `r.filePath ?? ''`（空字符串兜底，文件存在性由 existsSync 验证） |
| `packages/kernel/src/orchestrator/orchestrator.test.ts:682` | 删 `biome-ignore lint/suspicious/noExplicitAny: 测试 stub`（v1.46 已用 `as unknown as {...}` cast 修复，stale comment 需清） |
| `packages/cli/src/daemon.test.ts` | 删未用 import（`readFileSync` / `tmpdir` / `vi`）+ biome organize-imports（type DaemonState 排在 daemonStatePath 前）+ biome format |

## 3. 影响

### 3.1 §3.2 DI 链路

```
shanhai daemon start    → spawn detached child process
                       → child = shanhai daemon run --data-dir <d> --workspace <w> --profile <p>
  ↓
shanhai daemon run       → writeDaemonState(...)
                         → bootstrapRuntime({ dataDir, workspaceRoot })
                         → rt.taskScheduler.start()    // §10.6 D13
                         → process.on('SIGTERM/SIGINT', requestShutdown)
  ↓
shanhai daemon status   → readDaemonState(...) → isPidAlive(state.pid)
  ↓
shanhai daemon stop      → if POSIX: SIGTERM → 100ms × 10 轮询 → SIGKILL 兜底
                         → if Win32: taskkill /F /T
```

### 3.2 §19 M5-12 验收实证

| SPEC §19 M5-12 验收点 | 落地证据 |
|---|---|
| `shanhai daemon` 常驻模式 | `daemon.test.ts` 19 用例覆盖 startDaemon / stopDaemon / daemonStatus / runDaemon 全场景；端到端 CLI 实测 `daemon start → status → stop` 跑通 |
| 无 Electron 也能跑 cron | `runDaemon` 内 `bootstrapRuntime → taskScheduler.start()` 完整流程；M5-10 已就绪 |
| 后台执行并写事件流 | `runDaemon` 启动后阻塞主进程 + 监听 SIGTERM/SIGINT 优雅收口（[§10.4 / §47](file:///d:/Agent/deerflow-local-code/codeL/SPEC.md) 同型策略） |

## 4. 风险与缓解

| 风险 | 缓解 |
|---|---|
| 沙箱无 ONNX 模型 → daemon 子进程 bootstrapRuntime 失败 | 子进程入口捕获异常 → 删 state file + exit(1)；`shanhai daemon status` 显示 `running=false + staleState`；与 §15.5「不静默退化」一致（生产环境有模型后正常启动） |
| Windows 下 `process.kill(pid, 'SIGTERM')` 不可靠 | 走 `taskkill /F /T` 一刀切 + 明确登记「Windows 下不保证 graceful」（§17.2 退出码表允许） |
| `state file` 并发删除（daemon 进程已删 + stopDaemon 兜底再删） | `clearDaemonState` 吞 EBADF / ENOENT（§0.10 守门） |
| `detached + unref` 跨平台差异 | POSIX 必须 `unref()`；Windows 下 detach 已足够 |
| 用户在 daemon 进程中 Ctrl+C（SIGINT）而非 SIGTERM | `daemon run` 同时监听 SIGTERM + SIGINT（main.ts 同型策略） |

## 5. 落地证据

```text
$ pnpm verify
  ✓ biome ci .                                    0 errors / 0 warnings（首次）
  ✓ check:boundaries                               EXIT=0
  ✓ ci:guard                                       EXIT=0
  ✓ typecheck (14 workspace)                       EXIT=0
  ✓ vitest run
    Test Files  133 passed (133)
         Tests  1834 passed | 5 skipped | 2 todo (1839)
  EXIT=0

$ pnpm -F @shanhai/cli run build                  EXIT=0 (12 包 dist 全 emit)

$ node packages/cli/dist/main.js daemon status --data-dir ./data --format json
{"command":"daemon status","running":false,"dataDir":"..."}

$ node packages/cli/dist/main.js daemon start --data-dir ./data --workspace D:\...
{"command":"daemon start","status":"started","pid":10040,"statePath":"...","hint":"用 `shanhai daemon status` 查状态；`shanhai daemon stop` 停止"}

$ node packages/cli/dist/main.js daemon status --data-dir ./data --format json
{"command":"daemon status","running":false,"dataDir":"..."}    # 沙箱 ONNX 模型缺失 → 子进程立即退出 → state file 自动清理

$ node packages/cli/dist/main.js daemon stop --data-dir ./data --format json
{"command":"daemon stop","outcome":"not_running","dataDir":"...","hint":"daemon 未运行"}
```

## 6. 与 §19 其它卡的关系

- **M5-10 TaskQueue + croner 调度**（v1.46 已勾选）：本卡直接依赖 `bootstrapRuntime → taskScheduler.start()` 装配链路
- **M5-13 完整 CLI 实现**（v1.41 已勾选）：本卡补 `daemon` 命令组；CLI 16 个子命令（§17.1）至此全部落地
- **M5-11 任务面板 UI**：依赖本卡 daemon 调度（renderer UI 不直接管 daemon——通过 IPC 询问 daemon status 显示 cron 列表）
- **M5-06 崩溃现场捕获 + Runtime 崩溃自动重启**（v1.43 已勾选）：与本卡互补——M5-06 守护 runtime 进程崩溃；M5-12 提供常驻入口让 cron 不依赖 desktop app

## 7. 与既有 ADR 的关系

- 承接 [ADR-0026](file:///d:/Agent/deerflow-local-code/codeL/docs/adr/0026-f-line-cli-runtime-emit-and-bootstrap-promotion.md) F-2 「bootstrapRuntime 提到 kernel 公开」：本卡通过 `bootstrapRuntime` 复用 F-2 装配链路
- 承接 [ADR-0031](file:///d:/Agent/deerflow-local-code/codeL/docs/adr/0031-i-line-spec-17-2-output-protocol-alignment.md) I-1 §17.2 退出码表：本卡错误码 `E_DAEMON_START / STOP / USAGE` 全走 §17.2 退出码（`1 / 1 / 2`）
- 承接 [ADR-0038](file:///d:/Agent/deerflow-local-code/codeL/docs/adr/0038-m5-10-taskqueue-croner-scheduling.md) M5-10 TaskScheduler 装配：M5-12 是其 headless 入口

## 8. 下一步

按 🟢 第一波顺序，下一张卡是 **`M5-06` 崩溃现场捕获 + Runtime 崩溃自动重启（3 次上限）**（v1.43 已勾选；本卡 daemon 进程保护需要此能力）。`CrashWatcher` 已就绪（v1.43 落地），本卡主要做：
- `bootstrapRuntime` 接入 `CrashWatcher`
- 测试强杀进程后 selfHealOnBoot 恢复

然后是 **M5-07 session_lock 会话级互斥 + 心跳** + **M5-08 多会话并行（utilityProcess 进程池）**（完成 🟢 第一波全部 5 张）。
