#!/usr/bin/env node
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
 */
import { EXIT, run } from './index.ts';

// SIGINT 中断（Ctrl+C）：返 5（INTERRUPTED）。
// 当前 headless run 通过 runLoop 主循环自然结束；如果是 in-flight Orchestrator.handle.abort()，
// 由后续卡（M5-13.3 resume）接 handle.abort() 后才能彻底中断 in-flight。
// 本卡先把信号收口：进程级 SIGINT 立即返 5，避免默认的 130。
let sigintReceived = false;
process.on('SIGINT', () => {
  if (sigintReceived) {
    process.stderr.write('\nshanhai: SIGINT received twice, force exit\n');
    process.exit(EXIT.INTERRUPTED);
  }
  sigintReceived = true;
  process.stderr.write('\nshanhai: SIGINT received, exiting with code 5 (interrupted)\n');
  process.exit(EXIT.INTERRUPTED);
});

const code = await run(process.argv.slice(2));
process.exit(code);
