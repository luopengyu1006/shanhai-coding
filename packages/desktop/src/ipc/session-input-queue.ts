import type { IsoTimestamp, PendingInput, SessionId } from '@shanhai/contracts';

/**
 * 队列落盘适配器（P2）。
 *   由 storage 包的 PendingInputRepository 实现；测试可注入内存假实现。
 *   §0.1 hard rule 10：所有写操作在队列内部 best-effort 包裹 —— 落盘失败不能
 *   阻断发送主链路（内存队列仍然是真相源，重启恢复只是增强）。
 */
export interface PendingInputStore {
  listAll(): Array<{ sessionId: SessionId; items: PendingInput[] }>;
  insert(item: PendingInput): void;
  remove(id: string): void;
  removeBySession(sessionId: SessionId): void;
  removeAll(): void;
}

export interface SessionInputQueueDeps {
  now?: () => IsoTimestamp;
  newId?: () => string;
  store?: PendingInputStore;
}

/**
 * 会话级「运行中待发送」队列。
 *
 * 设计约束：
 *   - 按 sessionId 隔离；内存为运行时真相源，可选落盘（store）用于重启恢复。
 *   - 不写 EventStore —— 排队中的消息不是历史的一部分，只有真正派发时才由
 *     IpcRouter 落库，避免 prompt / 回退点被「未发送」的消息污染。
 *   - FIFO；同一会话串行消费（由 IpcRouter 在当前 run 结束后 drain 下一条）。
 */
export class SessionInputQueue {
  private readonly bySession = new Map<SessionId, PendingInput[]>();
  private readonly now: () => IsoTimestamp;
  private readonly newId: () => string;
  private readonly store: PendingInputStore | undefined;

  constructor(deps: SessionInputQueueDeps = {}) {
    this.now = deps.now ?? (() => new Date().toISOString() as IsoTimestamp);
    this.newId = deps.newId ?? defaultId;
    this.store = deps.store;
    this.hydrate();
  }

  /** 从 store 读回上次未发送的消息（best-effort；失败不影响启动）。 */
  private hydrate(): void {
    if (!this.store) return;
    try {
      for (const { sessionId, items } of this.store.listAll()) {
        if (items.length === 0) continue;
        this.bySession.set(
          sessionId,
          items.map((x) => ({ ...x, restored: true })),
        );
      }
    } catch {
      // §0.1 hard rule 10：读盘失败按空队列启动
    }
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
    this.persistInsert(item);
    return item;
  }

  list(sessionId: SessionId): PendingInput[] {
    return [...(this.bySession.get(sessionId) ?? [])];
  }

  /** 出队一条（派发前调用）；空队列返回 undefined。 */
  shift(sessionId: SessionId): PendingInput | undefined {
    const list = this.bySession.get(sessionId);
    if (!list || list.length === 0) return undefined;
    const head = list[0];
    if (!head) return undefined;
    const rest = list.slice(1);
    if (rest.length === 0) this.bySession.delete(sessionId);
    else this.bySession.set(sessionId, rest);
    this.persistRemove(head.id);
    return head;
  }

  /** 派发失败时把条目放回队首（保留用户输入）。 */
  unshift(sessionId: SessionId, item: PendingInput): void {
    const list = this.bySession.get(sessionId) ?? [];
    this.bySession.set(sessionId, [item, ...list]);
    this.persistInsert(item);
  }

  /** 取消指定条目；返回是否命中。 */
  cancel(sessionId: SessionId, pendingId: string): boolean {
    const list = this.bySession.get(sessionId);
    if (!list) return false;
    const target = list.find((x) => x.id === pendingId);
    if (!target) return false;
    const next = list.filter((x) => x.id !== pendingId);
    if (next.length === 0) this.bySession.delete(sessionId);
    else this.bySession.set(sessionId, next);
    this.persistRemove(pendingId);
    return true;
  }

  /** 清空某会话的队列；返回被清掉的条目数。 */
  clear(sessionId: SessionId): number {
    const n = this.bySession.get(sessionId)?.length ?? 0;
    this.bySession.delete(sessionId);
    if (n > 0) this.persistRemoveBySession(sessionId);
    return n;
  }

  has(sessionId: SessionId): boolean {
    return (this.bySession.get(sessionId)?.length ?? 0) > 0;
  }

  /** 清空全部会话队列；返回被清空的 sessionId 列表（供上层推送 UI）。 */
  clearAll(): SessionId[] {
    const ids = [...this.bySession.keys()];
    this.bySession.clear();
    if (ids.length > 0) this.persistRemoveAll();
    return ids;
  }

  /** 该会话是否还有「上次启动恢复」的未发送消息（UI 提示用）。 */
  isRestored(sessionId: SessionId): boolean {
    return (this.bySession.get(sessionId) ?? []).some((x) => x.restored === true);
  }

  /** 启动时从磁盘恢复过消息的 sessionId（供 IPC 在订阅时提示 / 推送）。 */
  restoredSessionIds(): SessionId[] {
    const out: SessionId[] = [];
    for (const [sessionId, items] of this.bySession) {
      if (items.some((x) => x.restored === true)) out.push(sessionId);
    }
    return out;
  }

  private persistInsert(item: PendingInput): void {
    if (!this.store) return;
    try {
      this.store.insert(item);
    } catch {
      // §0.1 hard rule 10：落盘失败不阻断发送
    }
  }

  private persistRemove(id: string): void {
    if (!this.store) return;
    try {
      this.store.remove(id);
    } catch {
      /* swallow */
    }
  }

  private persistRemoveBySession(sessionId: SessionId): void {
    if (!this.store) return;
    try {
      this.store.removeBySession(sessionId);
    } catch {
      /* swallow */
    }
  }

  private persistRemoveAll(): void {
    if (!this.store) return;
    try {
      this.store.removeAll();
    } catch {
      /* swallow */
    }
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
