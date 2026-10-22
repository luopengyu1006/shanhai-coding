// CLI 生命周期：区分「一次性命令」和「需要常驻的 daemon 命令」
//
//   main.ts 在 run() 返回后默认 process.exit(code)；
//   `shanhai memory daemon` 启动服务器后必须保持进程存活，否则打印完就退出。
//
//   这里用一个极小的模块保存状态，避免把 program / server 的依赖带进 main。

let keepAlive = false;
let closer: (() => Promise<void>) | null = null;

export function markDaemonRunning(close: () => Promise<void>): void {
  keepAlive = true;
  closer = close;
}

export function shouldKeepProcessAlive(): boolean {
  return keepAlive;
}

export async function shutdownDaemon(): Promise<void> {
  const fn = closer;
  closer = null;
  keepAlive = false;
  if (fn) await fn();
}

export function resetDaemonLifecycle(): void {
  keepAlive = false;
  closer = null;
}
