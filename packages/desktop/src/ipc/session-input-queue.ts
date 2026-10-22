import type { IsoTimestamp, PendingInput, SessionId } from '@shanhai/contracts';

export interface SessionInputQueueDeps {
  now?: () => IsoTimestamp;
  newId?: () => string;
}

/**
 * 会话级「运行中待发送」队列（P1）。
 *
 * 设计约束：
 *   - 纯内存、按 sessionId 隔离；不写 EventStore —— 排队中的消息不是历史的一部分，
 *     只有真正派发时才由 IpcRouter 落库，避免 prompt / 回退点被「未发送」的消息污染。
 *   - FIFO；同一会话串行消费（由 IpcRouter 在当前 run 结束后 drain 下一条）。
 *   - 不做持久化（P2 再做）。
 */
export class SessionInputQueue {
  private readonly bySession = new Map<SessionId, PendingInput[]>();
  private readonly now: () => IsoTimestamp;
  private readonly newId: () => string;

  constructor(deps: SessionInputQueueDeps = {}) {
    this.now = deps.now ?? (() => new Date().toISOString() as IsoTimestamp);
    this.newId = deps.newId ?? defaultId;
  }

  enqueue(sessionId: SessionId, text: string): PendingInput {
    const item: PendingInput = {
      id: this.newId(),
      sessionId,
      text,
      createdAt: this.now(),
    };
    const list = this.bySession.get(sessionId) ?? [];
    list.push(item);
    this.bySession.set(sessionId, list);
    return item;
  }

  list(sessionId: SessionId): PendingInput[] {
    return [...(this.bySession.get(sessionId) ?? [])];
  }

  /** 出队一条（派发前调用）；空队列返回 undefined。 */
  shift(sessionId: SessionId): PendingInput | undefined {
    const list = this.bySession.get(sessionId);
    if (!list || list.length === 0) return undefined;
    const [head, ...rest] = list;
    if (rest.length === 0) this.bySession.delete(sessionId);
    else this.bySession.set(sessionId, rest);
    return head;
  }

  /** 派发失败时把条目放回队首（保留用户输入）。 */
  unshift(sessionId: SessionId, item: PendingInput): void {
    const list = this.bySession.get(sessionId) ?? [];
    this.bySession.set(sessionId, [item, ...list]);
  }

  /** 取消指定条目；返回是否命中。 */
  cancel(sessionId: SessionId, pendingId: string): boolean {
    const list = this.bySession.get(sessionId);
    if (!list) return false;
    const next = list.filter((x) => x.id !== pendingId);
    if (next.length === list.length) return false;
    if (next.length === 0) this.bySession.delete(sessionId);
    else this.bySession.set(sessionId, next);
    return true;
  }

  /** 清空某会话的队列；返回被清掉的条目数。 */
  clear(sessionId: SessionId): number {
    const n = this.bySession.get(sessionId)?.length ?? 0;
    this.bySession.delete(sessionId);
    return n;
  }

  has(sessionId: SessionId): boolean {
    return (this.bySession.get(sessionId)?.length ?? 0) > 0;
  }

  /** 清空全部会话队列；返回被清空的 sessionId 列表（供上层推送 UI）。 */
  clearAll(): SessionId[] {
    const ids = [...this.bySession.keys()];
    this.bySession.clear();
    return ids;
  }
}

function defaultId(): string {
  const buf = new Uint8Array(8);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(buf);
  } else {
    for (let i = 0; i < buf.length; i += 1) buf[i] = Math.floor(Math.random() * 256);
  }
  return `pending-${Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}
