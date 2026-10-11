// SPEC §2.4 规则 2 / §19 M5-06 — 崩溃现场捕获 + 自动重启
//   设计要点（§0.1 硬规则 9 + §0.4 显式失败 + §15.5 隐私红线）：
//     1) crash 文件路径：<dataDir>/crashes/crash-<iso-ts>.json（与 §5.2 草案 §3496 一致）
//     2) 写入字段：
//        - capturedAt          ISO 时间
//        - runtimeState        boot/ready/shutdown/exited
//        - lastConsistentState 由 RecoveryService.lastConsistentState(sid) 提供
//        - activeSessions      所有 running/awaiting_permission 的 session 列表
//        - eventSeqBySession   每个 session 的 last_event_seq
//        - nodeVersion / pid / platform（debug 上下文）
//        - errorMessage / errorStack（来自 process.on('uncaughtException')）
//     3) §15.5：crash 文件**绝不上报**（无遥测），仅本地落盘 + 通过 IPC `shanhai.runtime.recovered`
//        推给 renderer 显示
//     4) §0.1 硬规则 10：捕获失败不抛错（写盘失败时返回 null，让 watcher 决定 fallback）
//
// §3.2 DI：captureRuntimeCrash 接受 runtimeHandle + error + signal，由 caller 注入
//   （不依赖 process.on；watcher 统一挂）

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IsoTimestamp, SessionId } from '@shanhai/contracts';
import type { RuntimeHandle } from './runtime-bootstrap.ts';

// §19 M5-06：crash 文件 schema（无遥测，§15.5 守门）
export interface CrashReport {
  /** 写入时间（ISO） */
  capturedAt: IsoTimestamp;
  /** Runtime 状态：boot / ready / shutdown / exited */
  runtimeState: string;
  /** 崩溃原因（process.on 信号类型或抛错 message） */
  cause: string;
  /** 触发信号（SIGTERM / SIGKILL / uncaughtException / unhandledRejection / manual） */
  signal: string;
  /** 错误堆栈（若有） */
  errorStack?: string;
  /** 当前活跃会话快照（§10.4 规则 1 同源） */
  activeSessions: Array<{
    sessionId: SessionId;
    lastEventSeq: number;
    recovery: {
      suggestedAction: 'continue' | 'synthesize_tool_result' | 'ask_user';
      danglingToolCallCount: number;
      hasPendingPermission: boolean;
    } | null;
  }>;
  /** 调试上下文（不写入任何用户敏感字段） */
  debug: {
    pid: number;
    platform: NodeJS.Platform;
    nodeVersion: string;
    electronVersion?: string;
  };
}

export interface CaptureRuntimeCrashOptions {
  dataDir: string;
  runtime: RuntimeHandle;
  /** 触发信号（必填） */
  signal: 'uncaughtException' | 'unhandledRejection' | 'SIGTERM' | 'SIGKILL' | 'manual';
  /** 抛错对象（若有） */
  error?: unknown;
  /** electron process.versions.electron（可选，desktop 环境） */
  electronVersion?: string;
}

const CRASH_DIRNAME = 'crashes';

function safeIsoFilenameTimestamp(iso: string): string {
  // §0.4 显式失败 — 文件名不可包含 ":"（NTFS 不允许）
  return iso.replace(/[:.]/g, '-');
}

function getActiveSessionsSnapshot<_R>(runtime: RuntimeHandle): CrashReport['activeSessions'] {
  // §10.4 / M5-05：active = status='running'|'awaiting_permission'
  //   DB 可能已被 shutdown 关闭（runtime.state() ∈ {'shutdown','exited'}）→ try/catch 返回 []
  try {
    const running = runtime.sessionRepo.list(100, 'running');
    const awaiting = runtime.sessionRepo.list(100, 'awaiting_permission');
    const all = [...running, ...awaiting];
    return all.map((s) => ({
      sessionId: s.id,
      lastEventSeq: s.lastEventSeq,
      recovery: null,
    }));
  } catch {
    // §0.1 硬规则 10：DB 不可用 → 不抛，返空数组
    return [];
  }
}

export function captureRuntimeCrash(opts: CaptureRuntimeCrashOptions): {
  ok: boolean;
  filePath: string | null;
  report: CrashReport | null;
} {
  const now = new Date().toISOString() as IsoTimestamp;
  const ts = safeIsoFilenameTimestamp(now);
  const dir = join(opts.dataDir, CRASH_DIRNAME);
  const filePath = join(dir, `crash-${ts}.json`);

  const errorMessage =
    opts.error instanceof Error
      ? opts.error.message
      : typeof opts.error === 'string'
        ? opts.error
        : '(no error)';
  const errorStack = opts.error instanceof Error ? opts.error.stack : undefined;

  const report: CrashReport = {
    capturedAt: now,
    runtimeState: opts.runtime.state(),
    cause: errorMessage,
    signal: opts.signal,
    ...(errorStack ? { errorStack } : {}),
    activeSessions: getActiveSessionsSnapshot(opts.runtime),
    debug: {
      pid: process.pid,
      platform: process.platform,
      nodeVersion: process.version,
      ...(opts.electronVersion ? { electronVersion: opts.electronVersion } : {}),
    },
  };

  // §0.1 硬规则 10：写盘失败不抛
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(filePath, JSON.stringify(report, null, 2), 'utf-8');
    return { ok: true, filePath, report };
  } catch {
    return { ok: false, filePath: null, report: null };
  }
}
