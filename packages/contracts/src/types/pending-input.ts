import type { IsoTimestamp, SessionId } from './ids.ts';

/**
 * 运行中输入的发送模式（`shanhai.session.send` 的 `mode` 参数）。
 *   - 'auto'：主进程自行判断 —— 会话空闲则立刻起 run，已有 run 则入队（默认）
 *   - 'queue'：强制入队，等当前 run 结束后再发送
 *   - 'steer'：插话 —— 不打断当前 run，在当前 run 的下一次 LLM 调用前注入上下文；
 *              会话空闲 / 无活跃 run 时退化为普通发送
 *
 * 「排队」只存在于主进程内存 + 本地 SQLite（重启恢复）；不写入 EventStore，
 * 直到真正派发时才落库，避免污染 prompt history。
 */
export type SendMode = 'auto' | 'queue' | 'steer';

/** 会话级待发送输入（排队中的一条 user 消息） */
export interface PendingInput {
  id: string;
  sessionId: SessionId;
  text: string;
  createdAt: IsoTimestamp;
  /**
   * 由主进程在启动恢复时标记：true = 这条是上次退出前没来得及发送的。
   *   仅运行时字段，不落库；UI 据此提示「上次未发送，已恢复」。
   */
  restored?: boolean;
}
