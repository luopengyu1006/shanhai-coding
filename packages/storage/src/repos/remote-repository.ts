// §remote-v1 — 远程控制层（飞书）持久化仓库。
//
//   四张表见 migration 018：
//     remote_session      每条 codeL session 的飞书来源（历史列表反向查询）
//     remote_thread       飞书会话/话题 → 当前 session 指针
//     remote_pending_map  requestId → 飞书卡片 message_id（改卡 / 幂等 / 对账）
//     remote_event_seen   飞书事件重推幂等
//
//   §0.1 hard rule 10：所有写操作由 caller 决定容错；本类不吞异常
//   （与 PendingInputRepository 同型），RemoteService 内部统一 try/catch。

import { Repository } from './repository.ts';

export type RemotePlatform = 'feishu';

export interface RemoteSessionBinding {
  sessionId: string;
  platform: string;
  chatId: string;
  threadKey: string;
  workspaceRoot: string;
  title: string;
  createdAt: string;
}

export interface RemoteThreadBinding {
  platform: string;
  chatId: string;
  threadKey: string;
  sessionId: string | null;
  workspaceRoot: string;
  updatedAt: string;
}

export type RemotePendingKind = 'ask_user' | 'permission' | 'mission';
export type RemotePendingState = 'open' | 'resolved' | 'expired' | 'cancelled';

export interface RemotePendingRecord {
  requestId: string;
  kind: RemotePendingKind;
  platform: string;
  chatId: string;
  threadKey: string;
  messageId: string;
  state: RemotePendingState;
  resolution: string | null;
  createdAt: string;
  updatedAt: string;
}

interface RemoteSessionRow {
  session_id: string;
  platform: string;
  chat_id: string;
  thread_key: string;
  workspace_root: string;
  title: string;
  created_at: string;
}

interface RemoteThreadRow {
  platform: string;
  chat_id: string;
  thread_key: string;
  session_id: string | null;
  workspace_root: string;
  updated_at: string;
}

interface RemotePendingRow {
  request_id: string;
  kind: string;
  platform: string;
  chat_id: string;
  thread_key: string;
  message_id: string;
  state: string;
  resolution: string | null;
  created_at: string;
  updated_at: string;
}

function toSessionBinding(row: RemoteSessionRow): RemoteSessionBinding {
  return {
    sessionId: row.session_id,
    platform: row.platform,
    chatId: row.chat_id,
    threadKey: row.thread_key,
    workspaceRoot: row.workspace_root,
    title: row.title,
    createdAt: row.created_at,
  };
}

function toThreadBinding(row: RemoteThreadRow): RemoteThreadBinding {
  return {
    platform: row.platform,
    chatId: row.chat_id,
    threadKey: row.thread_key,
    sessionId: row.session_id,
    workspaceRoot: row.workspace_root,
    updatedAt: row.updated_at,
  };
}

function toPendingRecord(row: RemotePendingRow): RemotePendingRecord {
  return {
    requestId: row.request_id,
    kind: row.kind as RemotePendingKind,
    platform: row.platform,
    chatId: row.chat_id,
    threadKey: row.thread_key,
    messageId: row.message_id,
    state: row.state as RemotePendingState,
    resolution: row.resolution,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface UpsertRemoteSessionInput {
  sessionId: string;
  platform: string;
  chatId: string;
  threadKey: string;
  workspaceRoot: string;
  title: string;
  createdAt: string;
}

export class RemoteRepository extends Repository {
  // ── remote_session ────────────────────────────────────────────────
  upsertSession(input: UpsertRemoteSessionInput): void {
    this.run(
      `INSERT INTO remote_session
         (session_id, platform, chat_id, thread_key, workspace_root, title, created_at)
       VALUES ($sessionId, $platform, $chatId, $threadKey, $workspaceRoot, $title, $createdAt)
       ON CONFLICT(session_id) DO UPDATE SET
         title = excluded.title,
         workspace_root = excluded.workspace_root`,
      {
        $sessionId: input.sessionId,
        $platform: input.platform,
        $chatId: input.chatId,
        $threadKey: input.threadKey,
        $workspaceRoot: input.workspaceRoot,
        $title: input.title,
        $createdAt: input.createdAt,
      },
    );
  }

  getSession(sessionId: string): RemoteSessionBinding | null {
    const row = this.get<RemoteSessionRow>(
      'SELECT * FROM remote_session WHERE session_id = $sessionId',
      { $sessionId: sessionId },
    );
    return row ? toSessionBinding(row) : null;
  }

  listSessions(platform: string, chatId: string, limit = 20): RemoteSessionBinding[] {
    return this.all<RemoteSessionRow>(
      `SELECT * FROM remote_session
       WHERE platform = $platform AND chat_id = $chatId
       ORDER BY created_at DESC
       LIMIT $limit`,
      { $platform: platform, $chatId: chatId, $limit: limit },
    ).map(toSessionBinding);
  }

  /** 启动恢复：所有远程会话（用于重新订阅事件流）。 */
  listAllSessions(platform: string, limit = 200): RemoteSessionBinding[] {
    return this.all<RemoteSessionRow>(
      `SELECT * FROM remote_session
       WHERE platform = $platform
       ORDER BY created_at DESC
       LIMIT $limit`,
      { $platform: platform, $limit: limit },
    ).map(toSessionBinding);
  }

  // ── remote_thread ─────────────────────────────────────────────────
  setThread(input: {
    platform: string;
    chatId: string;
    threadKey: string;
    sessionId: string | null;
    workspaceRoot: string;
    updatedAt: string;
  }): void {
    this.run(
      `INSERT INTO remote_thread
         (platform, chat_id, thread_key, session_id, workspace_root, updated_at)
       VALUES ($platform, $chatId, $threadKey, $sessionId, $workspaceRoot, $updatedAt)
       ON CONFLICT(platform, chat_id, thread_key) DO UPDATE SET
         session_id = excluded.session_id,
         workspace_root = excluded.workspace_root,
         updated_at = excluded.updated_at`,
      {
        $platform: input.platform,
        $chatId: input.chatId,
        $threadKey: input.threadKey,
        $sessionId: input.sessionId,
        $workspaceRoot: input.workspaceRoot,
        $updatedAt: input.updatedAt,
      },
    );
  }

  getThread(platform: string, chatId: string, threadKey: string): RemoteThreadBinding | null {
    const row = this.get<RemoteThreadRow>(
      `SELECT * FROM remote_thread
       WHERE platform = $platform AND chat_id = $chatId AND thread_key = $threadKey`,
      { $platform: platform, $chatId: chatId, $threadKey: threadKey },
    );
    return row ? toThreadBinding(row) : null;
  }

  /** 启动恢复 / mission 广播：列出所有话题绑定。 */
  listThreads(platform: string, limit = 200): RemoteThreadBinding[] {
    return this.all<RemoteThreadRow>(
      `SELECT * FROM remote_thread
       WHERE platform = $platform
       ORDER BY updated_at DESC
       LIMIT $limit`,
      { $platform: platform, $limit: limit },
    ).map(toThreadBinding);
  }

  // ── remote_pending_map ────────────────────────────────────────────
  upsertPending(input: {
    requestId: string;
    kind: RemotePendingKind;
    platform: string;
    chatId: string;
    threadKey: string;
    messageId: string;
    state: RemotePendingState;
    createdAt: string;
  }): void {
    this.run(
      `INSERT INTO remote_pending_map
         (request_id, kind, platform, chat_id, thread_key, message_id, state, resolution,
          created_at, updated_at)
       VALUES ($requestId, $kind, $platform, $chatId, $threadKey, $messageId, $state, NULL,
               $createdAt, $createdAt)
       ON CONFLICT(request_id) DO UPDATE SET
         message_id = excluded.message_id,
         state = excluded.state,
         updated_at = excluded.updated_at`,
      {
        $requestId: input.requestId,
        $kind: input.kind,
        $platform: input.platform,
        $chatId: input.chatId,
        $threadKey: input.threadKey,
        $messageId: input.messageId,
        $state: input.state,
        $createdAt: input.createdAt,
      },
    );
  }

  getPending(requestId: string): RemotePendingRecord | null {
    const row = this.get<RemotePendingRow>(
      'SELECT * FROM remote_pending_map WHERE request_id = $requestId',
      { $requestId: requestId },
    );
    return row ? toPendingRecord(row) : null;
  }

  listPending(input: {
    platform: string;
    chatId?: string;
    threadKey?: string;
    state?: RemotePendingState;
    limit?: number;
  }): RemotePendingRecord[] {
    const params: Record<string, unknown> = {
      $platform: input.platform,
      $limit: input.limit ?? 100,
    };
    const where = ['platform = $platform'];
    if (input.chatId !== undefined) {
      where.push('chat_id = $chatId');
      params['$chatId'] = input.chatId;
    }
    if (input.threadKey !== undefined) {
      where.push('thread_key = $threadKey');
      params['$threadKey'] = input.threadKey;
    }
    if (input.state !== undefined) {
      where.push('state = $state');
      params['$state'] = input.state;
    }
    return this.all<RemotePendingRow>(
      `SELECT * FROM remote_pending_map
       WHERE ${where.join(' AND ')}
       ORDER BY created_at DESC
       LIMIT $limit`,
      params,
    ).map(toPendingRecord);
  }

  markPending(input: {
    requestId: string;
    state: RemotePendingState;
    resolution: string | null;
    updatedAt: string;
  }): boolean {
    return (
      this.run(
        `UPDATE remote_pending_map
            SET state = $state, resolution = $resolution, updated_at = $updatedAt
          WHERE request_id = $requestId`,
        {
          $requestId: input.requestId,
          $state: input.state,
          $resolution: input.resolution,
          $updatedAt: input.updatedAt,
        },
      ).changes > 0
    );
  }

  // ── remote_event_seen ─────────────────────────────────────────────
  /** 首次见到该事件返回 true；重复投递返回 false。 */
  markSeen(eventId: string, platform: string, receivedAt: string): boolean {
    return (
      this.run(
        `INSERT INTO remote_event_seen (event_id, platform, received_at)
         VALUES ($eventId, $platform, $receivedAt)
         ON CONFLICT(event_id) DO NOTHING`,
        { $eventId: eventId, $platform: platform, $receivedAt: receivedAt },
      ).changes > 0
    );
  }

  pruneSeen(beforeIso: string): number {
    return this.run('DELETE FROM remote_event_seen WHERE received_at < $before', {
      $before: beforeIso,
    }).changes;
  }
}
