// §human-input-resume-store：内存版实现。
//   按 (sessionId, runId) 持久化挂起 run 的 messageLog + pendingToolCallId；
//   resumeHuman() 取出拼进新一轮 run。
//
//   设计要点：
//   1. 进程重启后数据丢失 —— 适合 desktop 单进程长连接场景；CLI daemon 同源。
//      跨进程 / 跨重启由 SQLite-backed 实现替换（本期不实现，避免引 better-sqlite3 依赖）。
//   2. 同一 session 只保留最新一条 payload（按 sessionId 维度覆盖）。
//      实际场景同一 session 不会同时挂两次 ask_user（UI 单卡片；RuntimePool 隔离
//      sessionId 让多 session 各自的挂起互不干扰）。
//   3. save() 与 load() 异步签名（与 SQLite-backed 一致）—— runtime bootstrap 真接
//      SQLite 时 Orchestrator 无需改一行代码。

import type {
  HumanInputResumePayload,
  HumanInputResumeStore,
  RunId,
  SessionId,
} from '@shanhai/contracts';

export class InMemoryHumanInputResumeStore implements HumanInputResumeStore {
  // sessionId → payload（按 sessionId 维度只保留最新一条）
  private readonly store = new Map<SessionId, HumanInputResumePayload>();

  async save(payload: HumanInputResumePayload): Promise<void> {
    this.store.set(payload.sessionId, payload);
  }

  async load(sessionId: SessionId, _runId: RunId): Promise<HumanInputResumePayload | null> {
    // 忽略 runId（v1 简化）：同一 sessionId 只保留最新 payload
    void _runId;
    return this.store.get(sessionId) ?? null;
  }

  async delete(sessionId: SessionId, _runId: RunId): Promise<void> {
    void _runId;
    this.store.delete(sessionId);
  }

  /** 测试 / 进程退出时清理用。 */
  clear(): void {
    this.store.clear();
  }
}