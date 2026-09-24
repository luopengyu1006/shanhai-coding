#!/usr/bin/env node
/**
 * shanhai CLI 入口
 *
 * 解析 argv → 路由到子命令 → 输出指定格式 → 退出码。
 *
 * 退出码约定（SPEC §17.1）：
 *   0  成功
 *   1  通用错误
 *   2  参数错误
 *   3  环境错误（如 doctor 检测失败）
 *   64 配置错误
 *   65 用户取消
 *   70 网络错误（保留）
 *   130 Ctrl+C（SIGINT）
 */
import { run } from './index.ts';

const code = await run(process.argv.slice(2));
process.exit(code);
