// §human-input-resume-store：内存版实现。
//   按 (sessionId, runId) 二维持久化挂起 run 的 messageLog + pendingToolCallId；
//   resumeHuman() 取出拼进新一轮 run。
//
//   §Bug1 §multi-session 修复：原版 Map<SessionId, payload> 在 SingleInstancePool
//     下多 session 并发 ask_user 时后写覆盖前写。改为 Map<`${sid}::${runId}`, payload>
//     二维 key —— requestId 是进程内唯一，反查时 O(1)。
//
//   设计要点：
//     1) 进程重启后数据丢失 —— 适合 desktop 单进程长连接场景；CLI daemon 同源。
//        跨进程 / 跨重启由 SQLite-backed 实现替换（本期不实现）。
//     2) 不同 session 各自的挂起互不干扰；同 session 不同 run 也互不干扰。
//     3) save() / load() / delete() 同步签名（与 SQLite-backed 一致）—— runtime bootstrap
//        真接 SQLite 时 Orchestrator 无需改一行代码。

import type {
  HumanInputRequestId,
  HumanInputResumePayload,
  HumanInputResumeStore,
  RunId,
  SessionId,
} from '@shanhai/contracts';

function keyOf(sessionId: SessionId, runId: RunId): string {
  return `${String(sessionId)}::${String(runId)}`;
}

/**
 * §Bug1 §multi-session：保留 requestId → key 反查索引。
 *   不用 Map<HumanInputRequestId, payload> 单 index 是因为生产 SQLite 实现也要
 *   走 WHERE requestId=? 查 —— 让接口表达这一意图。
 */
export class InMemoryHumanInputResumeStore implements HumanInputResumeStore {
  // (sessionId, runId) → payload（按二维 key 存，互不覆盖）
  private readonly store = new Map<string, HumanInputResumePayload>();
  // requestId → (sessionId, runId) 反查索引
  private readonly byRequestId = new Map<
    HumanInputRequestId,
    { sessionId: SessionId; runId: RunId }
  >();

  async save(payload: HumanInputResumePayload): Promise<void> {
    const k = keyOf(payload.sessionId, payload.runId);
    // §Bug4 §multi-session 覆盖语义：同 (sid, runId) 二次 save 时，payload 会被覆盖，
    //   但反查索引里仍可能存在旧 requestId（suspended run 重新走 ask_user 时）——
    //   删除旧反查条目避免 zombie，让 findByRequestId 永远只命中当前 payload。
    const existing = this.store.get(k);
    if (existing && existing.requestId !== payload.requestId) {
      this.byRequestId.delete(existing.requestId);
    }
    this.store.set(k, payload);
    // §Bug1：索引同步 —— 反查时按 requestId 找到 (sid, runId) 再取 payload。
    this.byRequestId.set(payload.requestId, {
      sessionId: payload.sessionId,
      runId: payload.runId,
    });
  }

  async load(sessionId: SessionId, runId: RunId): Promise<HumanInputResumePayload | null> {
    return this.store.get(keyOf(sessionId, runId)) ?? null;
  }

  async delete(sessionId: SessionId, runId: RunId): Promise<void> {
    const k = keyOf(sessionId, runId);
    const payload = this.store.get(k);
    if (payload) {
      // §Bug1：清理反查索引。requestId 在 payload 里 —— 但 payload 接口当前不含
      //   requestId 字段（contracts 里 HumanInputResumePayload 只有 sid/runId/toolCallId）；
      //   这里用 pendingToolCallId + llmToolCallId 反推 requestId 不可靠，所以让
      //   resumeHuman / cancel 负责显式调 cleanupByRequestId。
      void payload;
    }
    this.store.delete(k);
  }

  async findByRequestId(requestId: HumanInputRequestId): Promise<HumanInputResumePayload | null> {
    const idx = this.byRequestId.get(requestId);
    if (!idx) return null;
    return this.store.get(keyOf(idx.sessionId, idx.runId)) ?? null;
  }

  /**
   * §Bug1 §multi-session：resume / cancel / abort 路径清理时不仅 delete payload
   *   还要清 requestId 反查索引（payload 接口不含 requestId，所以单独暴露这个方法）。
   */
  async cleanupByRequestId(requestId: HumanInputRequestId): Promise<void> {
    const idx = this.byRequestId.get(requestId);
    if (!idx) return;
    this.byRequestId.delete(requestId);
    this.store.delete(keyOf(idx.sessionId, idx.runId));
  }

  /** 测试 / 进程退出时清理用。 */
  clear(): void {
    this.store.clear();
    this.byRequestId.clear();
  }

  /** 测试用：所有 (sessionId, runId) key —— 不导给 contracts，仅作单测断言。 */
  keysForTest(): ReadonlyArray<{ sessionId: SessionId; runId: RunId }> {
    return [...this.store.values()].map((p) => ({ sessionId: p.sessionId, runId: p.runId }));
  }

  /** 暴露 raw store for testing only. */
  _unsafe_sizeForTest(): number {
    return this.store.size;
  }
}
