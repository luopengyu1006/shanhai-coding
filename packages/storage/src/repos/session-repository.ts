import type {
  Budget,
  IsoTimestamp,
  ProjectKeyId,
  Session,
  SessionId,
  SessionStatus,
} from '@shanhai/contracts';
import { asProjectKeyId, EMPTY_RUN_USAGE } from '@shanhai/contracts';
import { Repository } from './repository.ts';

export interface SessionRow {
  id: string;
  parent_session_id: string | null;
  title: string;
  workspace_root: string;
  project_key: string;
  profile_id: string;
  status: SessionStatus;
  created_at: string;
  updated_at: string;
  last_event_seq: number;
  budget_json: string;
  totals_json: string;
  tags_json: string;
  // §34.4.1 Phase 3 余项 / L1.6 / ADR-0068（v1.76）：session.activeSkill 列
  //   v1.74 之前无 SQLite 列；v1.76 migration 005 新增；rowToSession 真读
  active_skill: string | null;
  // §19 M5+ / v1.92+ Models-rescue：per-session 模型绑定（migration 006 新增）
  active_model_id: string | null;
}

/** §19 M5-09 / ADR-0046：轻量列表视图（history list 返回） */
export interface SessionSummary {
  id: SessionId;
  title: string;
  /**
   * 会话绑定的项目目录（v1.101 起随列表返回）。
   *   多项目并行时侧栏需要直接展示「这条会话在哪个项目里」，避免切错上下文。
   */
  workspaceRoot: string;
  projectKey: ProjectKeyId;
  status: SessionStatus;
  tags: string[];
  parentSessionId: SessionId | null;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
  lastEventSeq: number;
}

function rowToSession(row: SessionRow): Session {
  return {
    id: row.id as SessionId,
    title: row.title,
    workspaceRoot: row.workspace_root,
    profileId: row.profile_id,
    // [PROGRESS §84] / ADR-0066 / §34.4.2 L5.2 — projectKeyId brand 提升
    projectKey: asProjectKeyId(row.project_key),
    // [PROGRESS §86] / ADR-0068 / §34.4.1 L1.6（v1.76）：activeSkill 真读 SQLite 列
    //   v1.74 L5.3 占位 null；v1.76 写入路径（Orchestrator.runLoop 收尾前
    //   setActiveSkill）真接 SQLite；rowToSession 真读
    activeSkill: row.active_skill,
    // §19 M5+ / v1.92+ Models-rescue：activeModelId 真读 SQLite 列。
    //   v1.92 之前占位 null；migration 006 新增列；rowToSession 真读。
    //   UI 切模型：SessionRepository.setActiveModel → 此字段 → llm-bridge 按
    //   sessionId 选对应 provider。
    activeModelId: row.active_model_id,
    status: row.status,
    parentSessionId: row.parent_session_id ? (row.parent_session_id as SessionId) : null,
    createdAt: row.created_at as IsoTimestamp,
    updatedAt: row.updated_at as IsoTimestamp,
    lastEventSeq: row.last_event_seq,
    budget: JSON.parse(row.budget_json) as Budget,
    totals: JSON.parse(row.totals_json) as Session['totals'],
    tags: JSON.parse(row.tags_json) as string[],
  };
}

export interface CreateSessionInput {
  id: SessionId;
  workspaceRoot: string;
  // [PROGRESS §84] / ADR-0066 / §34.4.2 L5.2 — ProjectKeyId brand
  //   §3.2 §19 contract: 跨平台 / 跨进程稳定 hash
  projectKey: ProjectKeyId;
  profileId: string;
  budget: Budget;
  parentSessionId?: SessionId | null;
  title?: string;
  // [PROGRESS §84] / ADR-0066 / §34.4.2 L5.3 — activeSkill 占位
  //   v1 始终 null；L1.6 续卡补全 session-level activeSkill 持久化
  activeSkill?: string | null;
  // §19 M5+ / v1.92+ Models-rescue：创建时直接绑模型（不传 → 走 models.json.activeModelId）
  activeModelId?: string | null;
}

export class SessionRepository extends Repository {
  create(input: CreateSessionInput): Session {
    const now = new Date().toISOString();
    this.run(
      `INSERT INTO session (
        id, parent_session_id, title, workspace_root, project_key, profile_id, status,
        created_at, updated_at, last_event_seq, budget_json, totals_json, tags_json,
        active_model_id
      ) VALUES ($id, $parent_session_id, $title, $workspace_root, $project_key, $profile_id,
        'idle', $created_at, $updated_at, 0, $budget_json, $totals_json, '[]',
        $active_model_id)`,
      {
        $id: input.id,
        $parent_session_id: input.parentSessionId ?? null,
        $title: input.title ?? '',
        $workspace_root: input.workspaceRoot,
        $project_key: input.projectKey,
        $profile_id: input.profileId,
        $created_at: now,
        $updated_at: now,
        $budget_json: JSON.stringify(input.budget),
        $totals_json: JSON.stringify(EMPTY_RUN_USAGE),
        $active_model_id: input.activeModelId ?? null,
      },
    );
    const created = this.getById(input.id);
    if (!created) throw new Error('session not found after insert');
    return created;
  }

  getById(id: SessionId): Session | null {
    const row = this.get<SessionRow>('SELECT * FROM session WHERE id = $id', { $id: id });
    return row ? rowToSession(row) : null;
  }

  /**
   * §branch — 复制「与 session 绑定的非事件状态」到另一个 session。
   *
   *   复制内容：
   *     - working_memory（todo / scratchpad / open_question）—— 会话的任务条与草稿；
   *     - session_file_touch（文件账本）—— 本会话读过 / 写过哪些文件。
   *
   *   为什么必须复制：分支的语义是「把上下文完整复刻到新会话」。只复制事件流
   *   会让新会话的任务条凭空消失、模型也以为没碰过那些文件 —— 复刻就不完整了。
   *
   *   注意：session_event 不在这里复制（由 EventStore 逐条 append，seq 需重排）。
   */
  copySessionScopedData(sourceSessionId: SessionId, targetSessionId: SessionId): void {
    const tx = this.db.transaction(() => {
      this.run(
        `INSERT INTO working_memory (session_id, component, item_key, payload, updated_at)
         SELECT $target, component, item_key, payload, updated_at
         FROM working_memory WHERE session_id = $source
         ON CONFLICT(session_id, component, item_key) DO UPDATE SET
           payload = excluded.payload,
           updated_at = excluded.updated_at`,
        { $target: targetSessionId, $source: sourceSessionId },
      );
      this.run(
        `INSERT INTO session_file_touch (session_id, path, op, count, last_at, summary)
         SELECT $target, path, op, count, last_at, summary
         FROM session_file_touch WHERE session_id = $source
         ON CONFLICT(session_id, path, op) DO UPDATE SET
           count = excluded.count,
           last_at = excluded.last_at,
           summary = excluded.summary`,
        { $target: targetSessionId, $source: sourceSessionId },
      );
    });
    tx();
  }

  /**
   * §P2-D — 删除单条 session 主表行。
   *   注意：仅删 sessions 行；session_event 等关联表行由 caller 单独删（事务控制）。
   *   返回被删的行数（0 = 不存在；1 = 已删）。
   */
  deleteOne(id: SessionId): number {
    const r = this.run('DELETE FROM session WHERE id = $id', { $id: id });
    return r.changes;
  }

  /**
   * §P2-D — 批量删除 sessions。
   *   包含 archived 与否由 includeArchived 决定；事务内执行。
   *   返回被删的行数。
   */
  deleteMany(opts: { ids?: readonly SessionId[]; includeArchived?: boolean } = {}): number {
    if (opts.ids !== undefined) {
      // ids 字段被显式传入：按 ids 删（即使 ids=[] 也按"不删任何"处理，避免误删全表）。
      // 注意：必须走 this.run，让 Repository.normalizeParams 去掉 $ 前缀；
      // 直接 stmt.run({ $id }) 会绕过该层，better-sqlite3 找不到裸名 key 而抛错。
      if (opts.ids.length === 0) return 0;
      let n = 0;
      const ids = opts.ids;
      const tx = this.db.transaction(() => {
        for (const id of ids) {
          n += this.run('DELETE FROM session WHERE id = $id', { $id: id }).changes;
        }
      });
      tx();
      return n;
    }
    // 全删
    if (opts.includeArchived === true) {
      return this.run('DELETE FROM session').changes;
    }
    return this.run("DELETE FROM session WHERE status != 'archived'").changes;
  }

  list(limit = 100, status?: SessionStatus): Session[] {
    const rows = status
      ? this.all<SessionRow>(
          'SELECT * FROM session WHERE status = $status ORDER BY updated_at DESC LIMIT $limit',
          { $status: status, $limit: limit },
        )
      : this.all<SessionRow>('SELECT * FROM session ORDER BY updated_at DESC LIMIT $limit', {
          $limit: limit,
        });
    return rows.map(rowToSession);
  }

  /**
   * §19 M5-09 / ADR-0046：history 列表查询（轻量）
   *   * 默认排除 archived
   *   * 可选 titleContains（LIKE '%?%'，SQLite 大小写不敏感依赖 ASCII；中文走 contains）
   *   * 可选 projectKey
   *   * 按 updated_at DESC
   */
  listSummaries(
    opts: {
      projectKey?: string;
      includeArchived?: boolean;
      limit?: number;
      titleContains?: string;
    } = {},
  ): SessionSummary[] {
    const includeArchived = opts.includeArchived === true;
    const limit = opts.limit ?? 100;
    const where: string[] = [];
    const params: Record<string, unknown> = { $limit: limit };
    if (!includeArchived) where.push("status != 'archived'");
    if (opts.projectKey) {
      where.push('project_key = $projectKey');
      params['$projectKey'] = opts.projectKey;
    }
    if (opts.titleContains && opts.titleContains.length > 0) {
      where.push('title LIKE $title');
      params['$title'] = `%${opts.titleContains}%`;
    }
    const whereSql = where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`;
    const rows = this.all<SessionRow>(
      `SELECT * FROM session ${whereSql} ORDER BY updated_at DESC LIMIT $limit`,
      params,
    );
    return rows.map((row) => ({
      id: row.id as SessionId,
      title: row.title,
      workspaceRoot: row.workspace_root,
      projectKey: asProjectKeyId(row.project_key),
      status: row.status,
      tags: JSON.parse(row.tags_json) as string[],
      parentSessionId: row.parent_session_id ? (row.parent_session_id as SessionId) : null,
      createdAt: row.created_at as IsoTimestamp,
      updatedAt: row.updated_at as IsoTimestamp,
      lastEventSeq: row.last_event_seq,
    }));
  }

  /**
   * 为已存在的会话改绑项目目录（多项目并行：每条会话独立绑定）。
   *   * 同时更新 project_key（projectKey 由 workspaceRoot 稳定派生，必须一起换）
   *   * 不存在 → 抛错（与 setTitle 一致）
   */
  setWorkspaceRoot(id: SessionId, workspaceRoot: string, projectKey: ProjectKeyId): Session {
    const result = this.run(
      `UPDATE session SET workspace_root = $workspace_root, project_key = $project_key,
        updated_at = $now WHERE id = $id`,
      {
        $workspace_root: workspaceRoot,
        $project_key: projectKey,
        $now: new Date().toISOString(),
        $id: id,
      },
    );
    if (result.changes === 0) throw new Error(`session not found: ${id}`);
    const updated = this.getById(id);
    if (!updated) throw new Error(`session not found after update: ${id}`);
    return updated;
  }

  setStatus(id: SessionId, status: SessionStatus): void {
    this.run('UPDATE session SET status = $status, updated_at = $now WHERE id = $id', {
      $status: status,
      $now: new Date().toISOString(),
      $id: id,
    });
  }

  updateLastEventSeq(id: SessionId, seq: number): void {
    this.run('UPDATE session SET last_event_seq = $seq, updated_at = $now WHERE id = $id', {
      $seq: seq,
      $now: new Date().toISOString(),
      $id: id,
    });
  }

  updateTotals(id: SessionId, totals: Session['totals']): void {
    this.run('UPDATE session SET totals_json = $totals, updated_at = $now WHERE id = $id', {
      $totals: JSON.stringify(totals),
      $now: new Date().toISOString(),
      $id: id,
    });
  }

  /**
   * §19 M5-09 / ADR-0046：覆盖式写 tags_json
   *   * 去空 + 去重 + 按字典序排序（确定性，方便 UI diff）
   *   * 不存在 → 抛错
   */
  setTags(id: SessionId, tags: readonly string[]): string[] {
    const cleaned = [...new Set(tags.map((t) => t.trim()).filter((t) => t.length > 0))].sort();
    const result = this.run(
      'UPDATE session SET tags_json = $tags, updated_at = $now WHERE id = $id',
      {
        $tags: JSON.stringify(cleaned),
        $now: new Date().toISOString(),
        $id: id,
      },
    );
    if (result.changes === 0) {
      throw new Error(`session not found: ${id}`);
    }
    return cleaned;
  }

  /**
   * §19 M5-09 / ADR-0046：归档 / 取消归档
   *   * 归档 → status='archived'（保留 data；不可再 attach）
   *   * 取消 → 回到 'idle'（其余 status 保留 —— 即 running → archived，archived → 旧 status 不可知，回到 idle）
   *   * 不存在 → 抛错
   */
  setArchived(id: SessionId, archived: boolean): void {
    const nextStatus = archived ? 'archived' : 'idle';
    const result = this.run(
      'UPDATE session SET status = $status, updated_at = $now WHERE id = $id',
      {
        $status: nextStatus,
        $now: new Date().toISOString(),
        $id: id,
      },
    );
    if (result.changes === 0) {
      throw new Error(`session not found: ${id}`);
    }
  }

  /**
   * 设置 session 标题。
   *   * 不存在 → 抛错（与 setArchived/setActiveSkill 一致）
   */
  setTitle(id: SessionId, title: string): void {
    const result = this.run('UPDATE session SET title = $title, updated_at = $now WHERE id = $id', {
      $title: title,
      $now: new Date().toISOString(),
      $id: id,
    });
    if (result.changes === 0) {
      throw new Error(`session not found: ${id}`);
    }
  }

  /**
   * §34.4.1 Phase 3 余项 / L1.6 / ADR-0068（v1.76）：写入 session.activeSkill。
   *   name === null → 清空（解激活）；非 null → 持久化 skill name（kebab-case）。
   *   §0.4 显式失败：session 不存在 → 抛错（与 setArchived/setStatus 一致）。
   *   §0.1 hard rule 10 实证：单测覆盖 null / 非 null / 不存在 三路径。
   */
  setActiveSkill(id: SessionId, name: string | null): void {
    const result = this.run(
      'UPDATE session SET active_skill = $name, updated_at = $now WHERE id = $id',
      {
        $name: name,
        $now: new Date().toISOString(),
        $id: id,
      },
    );
    if (result.changes === 0) {
      throw new Error(`session not found: ${id}`);
    }
  }

  /**
   * §19 M5+ / v1.92+ Models-rescue：写入 session.activeModelId（per-session 模型绑定）。
   *   - modelId === null → 清空（回退到 models.json.activeModelId 兜底）
   *   - modelId 非 null → 持久化到 SQLite
   *   - 不存在 → 抛错（与 setActiveSkill / setArchived / setStatus 一致）
   *   - mid-run 切换流程：UI → shanhai.session.setActiveModel → 此方法 → 写盘
   *     → 下一次 session.send 由 llm-bridge.getProviderForSession 拉到新值
   *   - 当前正在跑的 run 沿用旧值（§0.1 hard rule 10：避免半路切上下文让 LLM 困惑）
   */
  setActiveModel(id: SessionId, modelId: string | null): void {
    const result = this.run(
      'UPDATE session SET active_model_id = $modelId, updated_at = $now WHERE id = $id',
      {
        $modelId: modelId,
        $now: new Date().toISOString(),
        $id: id,
      },
    );
    if (result.changes === 0) {
      throw new Error(`session not found: ${id}`);
    }
  }

  /**
   * §19 M5-09 / ADR-0046：导出该 session 全量 events（JSON 字符串）
   *   * 同时返回 meta 部分（Session 行 + tags + parentSessionId）
   *   * 不写盘；调用方负责落盘
   *   * 用于 §13.1 IPC envelope shanhai.session.export
   */
  exportEventsJson(id: SessionId): {
    json: string;
    eventCount: number;
    byteSize: number;
  } {
    const row = this.get<SessionRow>('SELECT * FROM session WHERE id = $id', { $id: id });
    if (!row) throw new Error(`session not found: ${id}`);
    const eventRows = this.all<{
      session_id: string;
      seq: number;
      event_id: string;
      type: string;
      run_id: string | null;
      at: string;
      payload: string;
    }>(
      'SELECT session_id, seq, event_id, type, run_id, at, payload FROM session_event WHERE session_id = $sid ORDER BY seq ASC',
      { $sid: id },
    );
    const events = eventRows.map((r) => ({
      sessionId: r.session_id,
      seq: r.seq,
      eventId: r.event_id,
      type: r.type,
      runId: r.run_id,
      at: r.at,
      payload: JSON.parse(r.payload) as unknown,
    }));
    const meta = {
      id: row.id,
      parentSessionId: row.parent_session_id,
      title: row.title,
      workspaceRoot: row.workspace_root,
      projectKey: row.project_key,
      profileId: row.profile_id,
      tags: JSON.parse(row.tags_json) as string[],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastEventSeq: row.last_event_seq,
    };
    const json = JSON.stringify(
      {
        version: 1,
        exportedAt: new Date().toISOString(),
        meta,
        events,
      },
      null,
      2,
    );
    return { json, eventCount: events.length, byteSize: Buffer.byteLength(json, 'utf-8') };
  }

  /**
   * §19 M5-09 Phase 2 (ADR-0053)：导出为人类可读 Markdown 转写。
   *   输出：会话元数据头部 + 按时间排序的对话流（user / assistant / tool）
   *   + 工具调用 inline（参数与结果）。tool_call/tool_result 配对合并展示。
   *   不写盘；调用方负责落盘。用于 IPC `shanhai.session.export` + CLI `shanhai session export --format md`。
   */
  exportMarkdown(id: SessionId): {
    markdown: string;
    eventCount: number;
    byteSize: number;
  } {
    const row = this.get<SessionRow>('SELECT * FROM session WHERE id = $id', { $id: id });
    if (!row) throw new Error(`session not found: ${id}`);
    const eventRows = this.all<{
      seq: number;
      type: string;
      run_id: string | null;
      at: string;
      payload: string;
    }>(
      'SELECT seq, type, run_id, at, payload FROM session_event WHERE session_id = $sid ORDER BY seq ASC',
      { $sid: id },
    );
    const tags = JSON.parse(row.tags_json) as string[];
    const meta = {
      id: row.id,
      title: row.title,
      parentSessionId: row.parent_session_id,
      workspaceRoot: row.workspace_root,
      projectKey: row.project_key,
      profileId: row.profile_id,
      status: row.status,
      tags,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastEventSeq: row.last_event_seq,
    };
    const lines: string[] = [];
    lines.push(`# ${meta.title || meta.id}`);
    lines.push('');
    lines.push(`- **session_id**: \`${meta.id}\``);
    if (meta.parentSessionId) lines.push(`- **parent**: \`${meta.parentSessionId}\``);
    lines.push(`- **status**: \`${meta.status}\``);
    lines.push(`- **workspace**: \`${meta.workspaceRoot}\``);
    lines.push(`- **profile**: \`${meta.profileId}\``);
    lines.push(`- **project**: \`${meta.projectKey}\``);
    lines.push(`- **created**: ${meta.createdAt}`);
    lines.push(`- **updated**: ${meta.updatedAt}`);
    lines.push(`- **last_event_seq**: ${meta.lastEventSeq}`);
    if (meta.tags.length > 0) {
      lines.push(`- **tags**: ${meta.tags.map((t) => `\`${t}\``).join(', ')}`);
    }
    lines.push('');
    lines.push('---');
    lines.push('');
    lines.push(`*Exported at ${new Date().toISOString()} · ${eventRows.length} events*`);
    lines.push('');

    // 配对 tool_call.started 与 tool_call.completed 渲染（避免重复）
    const pendingToolCalls = new Map<string, { name: string; args: unknown }>();
    let userTurnIndex = 0;
    let inFootnote = false;
    const openFootnote = () => {
      if (!inFootnote) {
        lines.push('<!--');
        inFootnote = true;
      }
    };
    const closeFootnote = () => {
      if (inFootnote) {
        lines.push('-->');
        lines.push('');
        inFootnote = false;
      }
    };
    for (const r of eventRows) {
      // §19 M5-09 / §9.8：r.payload 是 SessionEvent 整体（type + payload）；
      //   inner payload 字段（message.text / tool_call.args）位于 nested payload 对象
      const ev = JSON.parse(r.payload) as Record<string, unknown>;
      const p = (ev['payload'] as Record<string, unknown> | undefined) ?? ev;
      const ts = new Date(r.at).toISOString();
      switch (r.type) {
        case 'message.user': {
          closeFootnote();
          const text = (p['text'] as string) ?? '';
          if (text.length === 0) continue;
          userTurnIndex += 1;
          lines.push(`## User · turn ${userTurnIndex}`);
          lines.push(`*${ts}*`);
          lines.push('');
          lines.push('```');
          lines.push(text);
          lines.push('```');
          lines.push('');
          break;
        }
        case 'message.assistant': {
          closeFootnote();
          const text = (p['text'] as string) ?? '';
          if (text.length === 0) continue;
          lines.push(`### Assistant`);
          lines.push(`*${ts}*`);
          lines.push('');
          lines.push(text);
          lines.push('');
          break;
        }
        case 'tool.call.started': {
          closeFootnote();
          const callId = (p['toolCallId'] as string) ?? '';
          const name = (p['name'] as string) ?? '';
          const args = p['args'] ?? {};
          pendingToolCalls.set(callId, { name, args });
          break;
        }
        case 'tool.call.completed': {
          closeFootnote();
          const callId = (p['toolCallId'] as string) ?? '';
          const tc = pendingToolCalls.get(callId);
          pendingToolCalls.delete(callId);
          const toolName = tc?.name ?? (p['name'] as string) ?? 'unknown';
          lines.push(`#### Tool · ${toolName}`);
          lines.push(`*${ts}*`);
          if (tc !== undefined) {
            lines.push('');
            lines.push('**args**:');
            lines.push('```json');
            lines.push(JSON.stringify(tc.args, null, 2));
            lines.push('```');
          }
          const result = p['result'];
          if (result !== undefined) {
            lines.push('');
            lines.push('**result**:');
            const rstr = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
            lines.push(rstr.length > 2000 ? `${rstr.slice(0, 2000)}\n... (truncated)` : rstr);
          }
          if (p['isError'] === true) {
            lines.push('');
            lines.push('> ❌ tool error');
          }
          lines.push('');
          break;
        }
        default:
          // 其它事件（run.start / run.end / cost.cap.exceeded 等）折叠到脚注
          openFootnote();
          lines.push(`*${ts} · ${r.type} · ${JSON.stringify(ev).slice(0, 120)}*`);
          lines.push('');
          break;
      }
    }
    closeFootnote();
    lines.push('---');
    lines.push(`*End of session · ${eventRows.length} events*`);
    const md = lines.join('\n');
    return { markdown: md, eventCount: eventRows.length, byteSize: Buffer.byteLength(md, 'utf-8') };
  }
}
