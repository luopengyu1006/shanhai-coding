// 方案 A：跨轮 prompt transcript 仓储（session_prompt_transcript 表 CRUD）。
//
//   * load() 失败 / JSON 损坏 → 返回 null，调用方退回 text-only history；
//   * save() 失败 → 返回 ok=false，不阻塞 run 收尾（§0.1 hard rule 10）；
//   * clear() 用于 checkpoint 回退：事件流被截断后，旧 transcript 不能再重放。
import {
  estimateMessagesTokens,
  type LlmMessage,
  type SessionId,
  type TokenCount,
} from '@shanhai/contracts';
import { Repository } from './repository.ts';

interface PromptTranscriptRow {
  session_id: string;
  message_log_json: string;
  message_count: number;
  token_estimate: number;
  updated_at: string;
}

const VALID_ROLES: ReadonlySet<LlmMessage['role']> = new Set([
  'system',
  'user',
  'assistant',
  'tool',
]);

function isLlmMessage(value: unknown): value is LlmMessage {
  if (!value || typeof value !== 'object') return false;
  const role = (value as { role?: unknown }).role;
  return typeof role === 'string' && VALID_ROLES.has(role as LlmMessage['role']);
}

export class PromptTranscriptRepository extends Repository {
  /** 读取最近一次 run 的完整 prompt transcript；不存在 / 损坏 → null。 */
  load(sessionId: SessionId): LlmMessage[] | null {
    try {
      const row = this.get<PromptTranscriptRow>(
        'SELECT * FROM session_prompt_transcript WHERE session_id = $sid',
        { $sid: sessionId },
      );
      if (!row) return null;
      const parsed = JSON.parse(row.message_log_json) as unknown;
      if (!Array.isArray(parsed)) return null;
      return parsed.filter(isLlmMessage);
    } catch {
      return null;
    }
  }

  /** 覆盖写当前 session 的 transcript；空数组等价于清空。 */
  save(sessionId: SessionId, messages: readonly LlmMessage[]): { ok: boolean } {
    try {
      if (messages.length === 0) return this.clear(sessionId);
      this.run(
        `INSERT INTO session_prompt_transcript
           (session_id, message_log_json, message_count, token_estimate, updated_at)
         VALUES ($sid, $json, $count, $tokens, $at)
         ON CONFLICT(session_id) DO UPDATE SET
           message_log_json = excluded.message_log_json,
           message_count    = excluded.message_count,
           token_estimate   = excluded.token_estimate,
           updated_at       = excluded.updated_at`,
        {
          $sid: sessionId,
          $json: JSON.stringify(messages),
          $count: messages.length,
          $tokens: estimateMessagesTokens(messages) as TokenCount,
          $at: new Date().toISOString(),
        },
      );
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  /** 删除 transcript；checkpoint 回退 / 显式重置时调用。 */
  clear(sessionId: SessionId): { ok: boolean } {
    try {
      this.run('DELETE FROM session_prompt_transcript WHERE session_id = $sid', {
        $sid: sessionId,
      });
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }
}
