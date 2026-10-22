import type { IsoTimestamp, SessionId } from './ids.ts';

/**
 * 运行中输入的发送模式（`shanhai.session.send` 的 `mode` 参数）。
 *   - 'auto'：主进程自行判断 —— 会话空闲则立刻起 run，已有 run 则入队（默认）
 *   - 'queue'：强制入队，等当前 run 结束后再发送
 *
 * 「排队」只存在于主进程内存，按会话隔离；不写入 EventStore，
 * 直到真正派发时才落库，避免污染 prompt history。
 */
export type SendMode = 'auto' | 'queue';

/** 会话级待发送输入（排队中的一条 user 消息） */
export interface PendingInput {
  id: string;
  sessionId: SessionId;
  text: string;
  createdAt: IsoTimestamp;
}
