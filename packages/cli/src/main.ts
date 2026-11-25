#!/usr/bin/env node
import { shouldKeepProcessAlive, shutdownDaemon } from './daemon-lifecycle.ts';
/**
 * shanhai CLI 入口
 *
 * 解析 argv → 路由到子命令 → 输出指定格式 → 退出码。
 *
 * 退出码约定（SPEC §17.2 / I-1 / ADR-0031）：
 *   0   成功
 *   1   任务失败（模型/工具错误）
 *   2   参数错误
 *   3   权限被拒
 *   4   预算耗尽
 *   5   被中断（SIGINT）
 *   10  配置错误
 *   11  环境自检失败
 *
 * I-1 SIGINT 优雅中断（2026-10-11 §44）：
 *   - 首次 SIGINT：调 getCurrentInFlightAbort() 触发 orchestrator handle.abort()，
 *     run loop 走完清理路径，executeRun 返 EXIT.INTERRUPTED (5) → process.exit(5)
 *   - 二次 SIGINT（用户明确放弃）：直接 force exit 5（避免无限等待清理）
 *   - 没有 in-flight run 时：首次就 force exit 5（与原语义一致）
 */
import {
  clearInterruptRequested,
  EXIT,
  getCurrentInFlightAbort,
  run,
  setInterruptRequested,
} from './index.ts';
import { ensureBundledToolEnv } from './bundled-tools.ts';

// 随包二进制 → env（SHANHAI_RG_PATH / SHANHAI_GIT_PATH）。
//   桌面端由 Electron main 进程在启动期做（main.ts ensureBundledRipgrepEnv），
//   但随包 CLI 走 ELECTRON_RUN_AS_NODE=1，不经过 Electron main → 必须自己找。
//   幂等；找不到只提示一次，不阻塞启动。
ensureBundledToolEnv(import.meta.url);

let sigintCount = 0;
process.on('SIGINT', () => {
  // daemon 命令：首次 Ctrl+C 优雅关闭服务器（Unix socket / 命名管道）
  if (shouldKeepProcessAlive()) {
    process.stderr.write('\nshanhai: shutting down memory daemon...\n');
    void shutdownDaemon().finally(() => process.exit(0));
    return;
  }
  sigintCount += 1;
  const inFlight = getCurrentInFlightAbort();
  if (sigintCount === 1 && inFlight !== null) {
    // 首次 SIGINT + 有 in-flight run → 优雅 abort
    process.stderr.write('\nshanhai: SIGINT received, aborting in-flight run...\n');
    setInterruptRequested();
    inFlight();
    return;
  }
  // 第二次 SIGINT 或无 in-flight → force exit（§17.2 EXIT.INTERRUPTED）
  process.stderr.write('\nshanhai: SIGINT received (force exit)\n');
  process.exit(EXIT.INTERRUPTED);
});

let code: number;
try {
  code = await run(process.argv.slice(2));
} catch (e) {
  // §0.1 硬规则 10：不阻塞主流程；顶层异常一律走 TASK_FAILED
  process.stderr.write(`shanhai: internal error: ${e instanceof Error ? e.message : String(e)}\n`);
  code = EXIT.TASK_FAILED;
}

// 清零标记（防止多次 run() 调用之间 SIGINT 状态泄漏）
clearInterruptRequested();
// daemon 常驻：server 自己保持事件循环；退出由 SIGINT / SIGTERM 触发优雅关闭。
if (shouldKeepProcessAlive()) {
  process.on('SIGTERM', () => {
    void shutdownDaemon().finally(() => process.exit(0));
  });
} else {
  process.exit(code);
}
