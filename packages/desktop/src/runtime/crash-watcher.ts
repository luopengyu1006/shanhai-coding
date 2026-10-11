// SPEC §2.4 规则 2 / §19 M5-06 — Runtime 崩溃自动重启（3 次上限）
//   行为契约：
//     1) start(runtime) 注册 process.on('uncaughtException' / 'unhandledRejection') 监听
//     2) 触发时调 captureRuntimeCrash 落盘 crash-<ts>.json
//     3) 连续崩溃计数：同会话内 count++；新会话 start() 重置 count=0
//        (count 持久化在 <dataDir>/runtime.crash-count 文件，避免重启丢失)
//     4) count >= MAX_CRASH_STRIKES (3) → emit 'stop' + 拒重启；上层（desktop main）展示给用户
//     5) 每次崩溃后：shutdown runtime → 调 opts.onBeforeRestart(count) 决定策略
//        返回 'restart' → 重启；返回 'stop' → 同 4)
//     6) §0.1 硬规则 10：捕获失败不阻塞 stop；onBeforeRestart 抛错视为 stop
//
//   emit('recovered', payload)：
//     - payload = { crashCount, lastCrashFile, restarted, at }
//     - 上层（IpcRouter）订阅 → 推 shanhai.runtime.recovered 给 renderer
//
//   本文件是 desktop 端公共 runtime 生命周期层；不依赖 Electron。
//   utilityProcess 拉起由 M5-06 desktop main.ts 接入（M1-19 / M1-21 已落 utilityProcess 骨架）。

import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IsoTimestamp } from '@shanhai/contracts';
import { captureRuntimeCrash } from './crash-capture.ts';
import type { RuntimeHandle } from './runtime-bootstrap.ts';

// §19 M5-06：「连续崩溃 3 次」上限（SPEC §2.4 规则 2 第 1 条）
export const MAX_CRASH_STRIKES = 3;

export type CrashWatcherEvent = 'recovered' | 'stop';

export interface CrashWatcherPayload {
  crashCount: number;
  lastCrashFile: string | null;
  restarted: boolean;
  at: IsoTimestamp;
  cause?: string;
}

export interface CrashWatcherOptions {
  dataDir: string;
  /** 每次崩溃后的策略钩子（caller 注入：可能加 backoff / 限流） */
  onBeforeRestart?: (count: number) => Promise<'restart' | 'stop'> | 'restart' | 'stop';
  /** watcher 触发的回调（caller 注入：推到 renderer 或打日志） */
  onEvent?: (event: CrashWatcherEvent, payload: CrashWatcherPayload) => void;
  /** electron process.versions.electron（可选） */
  electronVersion?: string;
}

const COUNT_FILENAME = 'runtime.crash-count';

function readCount(dataDir: string): number {
  const path = join(dataDir, COUNT_FILENAME);
  if (!existsSync(path)) return 0;
  try {
    const raw = readFileSync(path, 'utf-8');
    const n = Number.parseInt(raw.trim(), 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

function writeCount(dataDir: string, n: number): void {
  const path = join(dataDir, COUNT_FILENAME);
  try {
    writeFileSync(path, String(n), 'utf-8');
  } catch {
    // §0.1 硬规则 10：写失败不抛（下次重启 count 仍从 0 起算）
  }
}

function clearCount(dataDir: string): void {
  const path = join(dataDir, COUNT_FILENAME);
  if (!existsSync(path)) return;
  try {
    unlinkSync(path);
  } catch {
    // ignore
  }
}

export class CrashWatcher {
  private readonly opts: CrashWatcherOptions;
  private readonly handlers: Map<
    NodeJS.Signals | 'uncaughtException' | 'unhandledRejection',
    () => void
  > = new Map();
  private currentRuntime: RuntimeHandle | null = null;
  /** 标记「本次重启已成功」——避免 cold-boot 也算作崩溃恢复 */
  private restartCompleted = false;
  private stopped = false;

  constructor(opts: CrashWatcherOptions) {
    this.opts = opts;
  }

  /**
   * 接入一个 runtime；调用时机 = bootstrapRuntime() 之后、runtime 开始工作之前。
   * 注册 process 级 uncaughtException / unhandledRejection 监听。
   */
  attach(runtime: RuntimeHandle): void {
    this.currentRuntime = runtime;
    this.restartCompleted = false;

    const handle = (signal: 'uncaughtException' | 'unhandledRejection', error: unknown): void => {
      void this.handleCrash(signal, error);
    };

    const onUncaught = (err: Error): void => handle('uncaughtException', err);
    const onUnhandled = (reason: unknown): void => handle('unhandledRejection', reason);

    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUnhandled);
    this.handlers.set('uncaughtException', () => process.off('uncaughtException', onUncaught));
    this.handlers.set('unhandledRejection', () => process.off('unhandledRejection', onUnhandled));
  }

  /** 标记本次 runtime 冷启动成功（无崩溃）；用于重置计数。 */
  markColdStartSucceeded(): void {
    this.restartCompleted = true;
    // §19 M5-06：成功冷启动 → 清零计数
    clearCount(this.opts.dataDir);
  }

  /** 解除所有监听 + 释放 runtime 引用 */
  detach(): void {
    for (const off of this.handlers.values()) {
      try {
        off();
      } catch {
        // ignore
      }
    }
    this.handlers.clear();
    this.currentRuntime = null;
  }

  /**
   * 测试 / 上层钩子用的同步触发入口。
   *   - 实际 process 信号走 attach() 注册的 listener
   *   - 测试可绕过 process.emit 直接调 trigger（避免 vitest runner 自身的 uncaughtException 拦截）
   * @internal
   */
  async trigger(
    signal: 'uncaughtException' | 'unhandledRejection' | 'SIGTERM' | 'SIGKILL' | 'manual',
    error?: unknown,
  ): Promise<void> {
    await this.handleCrash(signal, error);
  }

  private async handleCrash(
    signal: 'uncaughtException' | 'unhandledRejection' | 'SIGTERM' | 'SIGKILL' | 'manual',
    error: unknown,
  ): Promise<void> {
    if (this.stopped) return;
    const runtime = this.currentRuntime;
    if (!runtime) return;

    // §19 M5-06：连续崩溃计数（持久化在 <dataDir>/runtime.crash-count）
    const prev = readCount(this.opts.dataDir);
    const next = prev + 1;
    writeCount(this.opts.dataDir, next);

    // §10.4 / §19 M5-05：落盘崩溃现场
    const cap = captureRuntimeCrash({
      dataDir: this.opts.dataDir,
      runtime,
      signal,
      error,
      ...(this.opts.electronVersion ? { electronVersion: this.opts.electronVersion } : {}),
    });
    const lastCrashFile = cap.ok ? cap.filePath : null;
    const cause = cap.report?.cause;
    const basePayload = {
      crashCount: next,
      lastCrashFile,
      ...(cause ? { cause } : {}),
    };

    // §19 M5-06 规则：3 次上限
    if (next >= MAX_CRASH_STRIKES) {
      this.stopped = true;
      this.opts.onEvent?.('stop', {
        ...basePayload,
        restarted: false,
        at: new Date().toISOString() as IsoTimestamp,
      });
      return;
    }

    // 询问 caller 策略
    let decision: 'restart' | 'stop' = 'restart';
    if (this.opts.onBeforeRestart) {
      try {
        const r = await this.opts.onBeforeRestart(next);
        if (r === 'stop') decision = 'stop';
      } catch {
        decision = 'stop';
      }
    }
    if (decision === 'stop') {
      this.stopped = true;
      this.opts.onEvent?.('stop', {
        ...basePayload,
        restarted: false,
        at: new Date().toISOString() as IsoTimestamp,
      });
      return;
    }

    // §0.1 硬规则 10：shutdown 抛错不阻塞事件触发
    try {
      await runtime.shutdown();
    } catch {
      // ignore
    }
    this.opts.onEvent?.('recovered', {
      ...basePayload,
      restarted: true,
      at: new Date().toISOString() as IsoTimestamp,
    });
  }

  // ── 静态工具（供测试用） ──
  static readCount(dataDir: string): number {
    return readCount(dataDir);
  }
  static clearCount(dataDir: string): void {
    clearCount(dataDir);
  }
}
