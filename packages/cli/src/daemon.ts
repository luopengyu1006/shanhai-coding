// SPEC §10.6 / §17.1 / §19 M5-12 — `shanhai daemon` 常驻模式
//   设计要点：
//     1) daemon 进程内调 `bootstrapRuntime()` → 拿到 RuntimeHandle（含 taskScheduler）；
//        调 `taskScheduler.start()` 启动 cron 调度循环（§10.6「Runtime 进程存活」）
//     2) daemon 进程监听 SIGTERM / SIGINT → 调 `rt.shutdown()` 优雅收口 → 删 state file
//     3) `shanhai daemon start` 后台 spawn 一条 `shanhai daemon run` 子进程（detached
//        父子脱钩，父进程退出不影响子进程）；子进程写 state file 含 pid / startTime
//     4) `shanhai daemon stop` 读 state file → 跨平台发 SIGTERM (Linux/macOS)
//        或 taskkill /F (Windows) → 等子进程退出 → 清理 state file
//     5) `shanhai daemon status` 读 state file + 探活 pid → 报 running / stopped
//     6) 不引入 systemd / pm2 等第三方依赖（§3.5 白名单）；不引额外子进程管理库
//     7) state file 仅在 `~/.shanhai/daemon.state.json`（不入版本控制，§11.6 同型）
//     8) §0.1 hard rule 10：state file 读 / 写 / spawn / kill 失败不抛，统一走 Result 形态

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// ─── State file 持久化 ────────────────────────────────────────────────

export interface DaemonState {
  pid: number;
  startTime: string; // ISO timestamp
  workspace: string;
  dataDir: string;
  profileName: string;
  /** 进程内监听端口（目前未启用，留位给 M5-12 后续 IPC 接入） */
  port: number | null;
}

/** state file 路径（`~/.shanhai/daemon.state.json`） */
export function daemonStatePath(dataDir: string): string {
  return join(dataDir, 'daemon.state.json');
}

/**
 * 读 state file；缺文件 / 解析错 → null（§0.10 守门，调用方按 ok 决策）
 *   不删 file —— caller 决定是否 stale。
 */
export function readDaemonState(dataDir: string): DaemonState | null {
  const path = daemonStatePath(dataDir);
  if (!existsSync(path)) return null;
  try {
    const raw = readFileSync(path, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<DaemonState>;
    if (
      typeof parsed.pid === 'number' &&
      typeof parsed.startTime === 'string' &&
      typeof parsed.workspace === 'string' &&
      typeof parsed.dataDir === 'string' &&
      typeof parsed.profileName === 'string'
    ) {
      return {
        pid: parsed.pid,
        startTime: parsed.startTime,
        workspace: parsed.workspace,
        dataDir: parsed.dataDir,
        profileName: parsed.profileName,
        port: typeof parsed.port === 'number' ? parsed.port : null,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/** 写 state file；失败抛 Error（daemon 进程入口调用，throw 才暴露） */
export function writeDaemonState(dataDir: string, state: DaemonState): void {
  const path = daemonStatePath(dataDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(state, null, 2), 'utf-8');
}

/** 删 state file；缺文件 / 失败都吞（§0.10 守门） */
export function clearDaemonState(dataDir: string): void {
  const path = daemonStatePath(dataDir);
  if (!existsSync(path)) return;
  try {
    unlinkSync(path);
  } catch {
    // ignore — file 可能已被并发清理
  }
}

/**
 * 探活 pid 是否仍存在。
 *   process.kill(pid, 0) 跨平台：Windows 上 ESRCH = 3 / Linux 上 ESRCH = 3；
 *   不发信号只检测。
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = (e as { code?: string }).code;
    // ESRCH = no such process（最常见）；EPERM = process exists but no permission（也存活）
    return code === 'EPERM';
  }
}

// ─── `shanhai daemon start` — 后台 spawn detached child ────────────────

export interface StartDaemonOptions {
  /** daemon 工作区根（决定 taskScheduler 默认 workspace） */
  workspace: string;
  /** runtime dataDir（含 ~/.shanhai）；影响 config / DB 路径 */
  dataDir: string;
  /** profile 名（决定 provider / model） */
  profileName: string;
  /** §remote-v1：同时启动飞书远程桥（需要 <dataDir>/remote.json） */
  remote?: boolean;
  /** spawn 的 node 可执行路径；缺省 = process.execPath */
  nodePath?: string;
  /** spawn 的 entry path；缺省 = `process.argv[1]`（当前 CLI 入口） */
  entryPath?: string;
  /** spawn 时附带的额外 env；缺省 = process.env */
  env?: NodeJS.ProcessEnv;
}

export interface StartDaemonResult {
  ok: boolean;
  pid?: number;
  statePath?: string;
  reason?: string;
}

/**
 * 后台 spawn 一条 `shanhai daemon run` 子进程。
 *   - detached: true → 子进程不随父进程 exit 被 kill（POSIX） / Windows 下需 spawn 后续 unref
 *   - stdio: 'ignore' → 父进程不持有子进程 stdio（避免阻塞 / 死锁）
 *   - 子进程首件事写 state file（含自身 pid）→ 父进程轮询确认存活
 */
export function startDaemon(opts: StartDaemonOptions): StartDaemonResult {
  const nodePath = opts.nodePath ?? process.execPath;
  const entryPath = opts.entryPath ?? process.argv[1];
  if (!entryPath) {
    return { ok: false, reason: 'cannot determine CLI entry path' };
  }

  // 子进程入口：`<node> <cli> daemon run --data-dir <d> --workspace <w> --profile <p>`
  const args = [
    entryPath,
    'daemon',
    'run',
    '--data-dir',
    opts.dataDir,
    '--workspace',
    opts.workspace,
    '--profile',
    opts.profileName,
    ...(opts.remote === true ? ['--remote'] : []),
  ];

  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(nodePath, args, {
      detached: true,
      stdio: 'ignore',
      env: opts.env ?? process.env,
    });
  } catch (e) {
    return {
      ok: false,
      reason: `spawn failed: ${(e as Error).message}`,
    };
  }

  // 必须 unref — 否则父进程保持引用直到子进程退出（与 detached 语义冲突）
  if (typeof child.unref === 'function') child.unref();

  const pid = child.pid;
  if (pid === undefined) {
    return { ok: false, reason: 'spawn returned no pid' };
  }

  return {
    ok: true,
    pid,
    statePath: daemonStatePath(opts.dataDir),
  };
}

// ─── `shanhai daemon stop` — 发信号 / 杀进程 ──────────────────────────────

export interface StopDaemonResult {
  ok: boolean;
  reason?: string;
  /**
   * "not_running" — state file 缺 / pid 已死
   * "signaled"  — 信号已发；等待优雅退出（不等，由 daemon 进程负责删 state file）
   * "killed"    — 进程拒收信号，强制 kill 兜底
   * "error"     — 其他错误
   */
  outcome: 'not_running' | 'signaled' | 'killed' | 'error';
}

/**
 * 优雅停 daemon：
 *   1) 读 state file 拿 pid；
 *   2) pid 不存在 → 删 stale state file + outcome='not_running'
 *   3) SIGTERM（Linux/macOS）/ taskkill /F（Windows） → outcome='signaled'
 *      注：Windows 下 Node 的 process.kill(pid, 'SIGTERM') 不可靠（依赖 cygwin），
 *          因此 Windows 一律用 taskkill /F /T 强制收尾。
 *   4) 等待 1 秒再探活 → 仍存活 → taskkill /F /PID <pid> /T → outcome='killed'
 *
 * 不主动删 state file —— 让 daemon 进程自己删（更可靠：进程退出后 fs 操作也安全）
 */
export function stopDaemon(dataDir: string): StopDaemonResult {
  const state = readDaemonState(dataDir);
  if (!state) {
    return { ok: true, outcome: 'not_running' };
  }
  if (!isPidAlive(state.pid)) {
    clearDaemonState(dataDir);
    return { ok: true, outcome: 'not_running' };
  }

  if (process.platform === 'win32') {
    // Windows：直接 taskkill /F /T（graceful 不可靠，统一强制）
    const r = spawn('taskkill', ['/F', '/T', '/PID', String(state.pid)], {
      stdio: 'ignore',
    });
    if (r.exitCode === 0 || r.exitCode === 1) {
      // exit 0 = killed；exit 1 = already exited（OK）
      return { ok: true, outcome: 'killed' };
    }
    return { ok: false, outcome: 'error', reason: `taskkill exit=${r.exitCode}` };
  }

  // Linux / macOS：SIGTERM 优雅；1 秒后仍未退出则 SIGKILL
  try {
    process.kill(state.pid, 'SIGTERM');
  } catch (e) {
    return {
      ok: false,
      outcome: 'error',
      reason: `kill SIGTERM failed: ${(e as Error).message}`,
    };
  }
  // 同步轮询 1 秒（100ms × 10）
  for (let i = 0; i < 10; i += 1) {
    if (!isPidAlive(state.pid)) {
      // daemon 进程自身会清理 state file；这里仅 fallback 兜底
      clearDaemonState(dataDir);
      return { ok: true, outcome: 'signaled' };
    }
    // busy wait 100ms
    const waitUntil = Date.now() + 100;
    while (Date.now() < waitUntil) {
      /* no-op spin */
    }
  }
  // 兜底：SIGKILL
  try {
    process.kill(state.pid, 'SIGKILL');
  } catch {
    // ignore — 可能进程已死
  }
  clearDaemonState(dataDir);
  return { ok: true, outcome: 'killed' };
}

// ─── `shanhai daemon status` — 探活 + 报 state ──────────────────────────────

export interface DaemonStatusResult {
  /** 是否在运行（pid 存在） */
  running: boolean;
  /** pid（running=true 时） */
  pid?: number;
  /** startTime ISO timestamp（running=true 时） */
  startTime?: string;
  /** workspace（running=true 时） */
  workspace?: string;
  /** profileName（running=true 时） */
  profileName?: string;
  /** 上次读到 state（即便 stale，spec 也返回） */
  staleState?: DaemonState;
}

/**
 * 探活 daemon：
 *   - state file 缺 → running=false
 *   - state file 存在但 pid 已死 → stale state（仍返回让 caller 提示 stale）
 *   - state file 存在且 pid 存活 → running=true
 */
export function daemonStatus(dataDir: string): DaemonStatusResult {
  const state = readDaemonState(dataDir);
  if (!state) {
    return { running: false };
  }
  if (!isPidAlive(state.pid)) {
    return { running: false, staleState: state };
  }
  return {
    running: true,
    pid: state.pid,
    startTime: state.startTime,
    workspace: state.workspace,
    profileName: state.profileName,
  };
}

// ─── `shanhai daemon run` — 内部子命令：真正跑 daemon ─────────────────────────

/**
 * daemon 进程入口（`shanhai daemon run` 调到这里）。
 *   - bootstrapRuntime 启动 → taskScheduler.start()
 *   - 监听 SIGTERM / SIGINT → 优雅关闭（shutdown runtime + 删 state file + exit(0)）
 *   - 异常未捕获 → 删 state file + exit(1)（让 startDaemon 的探活能看到已死）
 *
 * 返回 exit code（main.ts 直接 process.exit）：
 *   0 = 优雅退出
 *   1 = 启动失败 / 异常崩溃
 *   5 = SIGINT 第二次（force-exit，参考 main.ts 同型策略）
 *
 * 不抛：抛了会被 main.ts 的 SIGINT handler 误判成 INTERRUPTED。
 */
export async function runDaemon(opts: {
  dataDir: string;
  workspace: string;
  profileName: string;
  /** §remote-v1：同时启动飞书远程桥（runtime / 权限 broker 由 remote.ts 装配） */
  remote?: boolean;
}): Promise<number> {
  const { bootstrapRuntime } = await import('@shanhai/kernel');

  // 写 state file（先于任何可能失败的 bootstrap：startDaemon 的探活能看到 pid）
  const pid = process.pid;
  const state: DaemonState = {
    pid,
    startTime: new Date().toISOString(),
    workspace: opts.workspace,
    dataDir: opts.dataDir,
    profileName: opts.profileName,
    port: null,
  };
  try {
    writeDaemonState(opts.dataDir, state);
  } catch (e) {
    process.stderr.write(`[shanhai daemon] failed to write state file: ${(e as Error).message}\n`);
    return 1;
  }

  process.stderr.write(
    `[shanhai daemon] started pid=${pid} workspace=${opts.workspace} dataDir=${opts.dataDir} profile=${opts.profileName}\n`,
  );

  // 装配 runtime（bootstrapRuntime 已集成 TaskQueue + TaskScheduler）
  let rt: Awaited<ReturnType<typeof bootstrapRuntime>>;
  try {
    rt = await bootstrapRuntime({
      dataDir: opts.dataDir,
      workspaceRoot: opts.workspace,
    });
  } catch (e) {
    process.stderr.write(`[shanhai daemon] bootstrapRuntime failed: ${(e as Error).message}\n`);
    clearDaemonState(opts.dataDir);
    return 1;
  }

  // 启动 cron 调度循环
  try {
    rt.taskScheduler.start();
  } catch (e) {
    process.stderr.write(`[shanhai daemon] taskScheduler.start failed: ${(e as Error).message}\n`);
    clearDaemonState(opts.dataDir);
    await rt.shutdown();
    return 1;
  }

  // §remote-v1：远程桥（飞书）。启用时由 remote.ts 自行 bootstrap 一份带 provider 的
  //   runtime；这里的 rt 只负责 cron。两者共享同一 SQLite（WAL + session_lock）。
  let remoteHandle: { stop: () => Promise<void> } | null = null;
  if (opts.remote === true) {
    try {
      const { startRemoteService } = await import('./remote.ts');
      remoteHandle = await startRemoteService({
        dataDir: opts.dataDir,
        workspace: opts.workspace,
        profileName: opts.profileName,
      });
    } catch (e) {
      process.stderr.write(`[shanhai daemon] remote start failed: ${(e as Error).message}\n`);
      clearDaemonState(opts.dataDir);
      await rt.shutdown();
      return 1;
    }
  }

  // 优雅关闭：监听 SIGTERM / SIGINT
  let shutdownPromise: Promise<void> | null = null;
  const requestShutdown = (signal: NodeJS.Signals): void => {
    if (shutdownPromise) {
      // 二次信号 → 强制退出（参考 main.ts 同型策略）
      process.stderr.write(`[shanhai daemon] ${signal} received twice, force exit\n`);
      clearDaemonState(opts.dataDir);
      process.exit(5);
    }
    process.stderr.write(`[shanhai daemon] ${signal} received, graceful shutdown\n`);
    shutdownPromise = (async () => {
      try {
        rt.taskScheduler.stop();
        if (remoteHandle !== null) {
          // remote.stop 内部会 shutdown 它自己的 runtime
          await remoteHandle.stop();
        } else {
          await rt.shutdown();
        }
      } finally {
        clearDaemonState(opts.dataDir);
      }
    })();
  };

  process.on('SIGTERM', requestShutdown);
  process.on('SIGINT', requestShutdown);

  // 异常兜底：任何未捕获异常 / unhandledRejection → 删 state file + exit(1)
  const onUncaught = (e: Error): void => {
    process.stderr.write(`[shanhai daemon] uncaughtException: ${e.message}\n`);
    clearDaemonState(opts.dataDir);
    process.exit(1);
  };
  const onUnhandled = (reason: unknown): void => {
    process.stderr.write(
      `[shanhai daemon] unhandledRejection: ${reason instanceof Error ? reason.message : String(reason)}\n`,
    );
    clearDaemonState(opts.dataDir);
    process.exit(1);
  };
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onUnhandled);

  // 阻塞主进程直到收到关闭信号
  if (shutdownPromise) {
    await shutdownPromise;
  }
  return 0;
}
