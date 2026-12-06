import type { DbHandle } from './connection.ts';
import { MIGRATION_001_INIT_SQL } from './migrations/001_init.ts';
import { MIGRATION_002_INDEX_VECTORS_SQL } from './migrations/002_index_vectors.ts';
import { MIGRATION_003_SESSION_INTERRUPTED_STATUS_SQL } from './migrations/003_session_interrupted_status.ts';
import { MIGRATION_004_TRACE_COLUMNS_SQL } from './migrations/004_trace_columns.ts';
import { MIGRATION_005_SESSION_ACTIVE_SKILL_SQL } from './migrations/005_session_active_skill.ts';
import { MIGRATION_006_SESSION_ACTIVE_MODEL_ID_SQL } from './migrations/006_session_active_model_id.ts';
import { MIGRATION_007_HUMAN_INPUT_PENDING_SQL } from './migrations/007_human_input_pending.ts';
import { MIGRATION_008_TURN_CHECKPOINT_SQL } from './migrations/008_turn_checkpoint.ts';
import { MIGRATION_009_SESSION_PROMPT_TRANSCRIPT_SQL } from './migrations/009_session_prompt_transcript.ts';
import { MIGRATION_010_MEMORY_RETRIEVAL_SQL } from './migrations/010_memory_retrieval.ts';
import { MIGRATION_011_MEMORY_PACK_SQL } from './migrations/011_memory_pack.ts';
import { MIGRATION_012_MEMORY_ATTRIBUTION_SQL } from './migrations/012_memory_attribution.ts';
import { MIGRATION_013_MEMORY_GOVERNANCE_SQL } from './migrations/013_memory_governance.ts';
import { MIGRATION_014_MEMORY_ROLLBACK_LOCK_SQL } from './migrations/014_memory_rollback_lock.ts';
import { MIGRATION_015_PENDING_INPUT_SQL } from './migrations/015_pending_input.ts';
import { MIGRATION_016_USAGE_CACHEABLE_TOKENS_SQL } from './migrations/016_usage_cacheable_tokens.ts';
import { MIGRATION_017_TURN_CHECKPOINT_ASK_SQL } from './migrations/017_turn_checkpoint_ask.ts';
import { MIGRATION_018_REMOTE_SQL } from './migrations/018_remote.ts';
import { MIGRATION_019_SKIN_SQL } from './migrations/019_skin.ts';
import { MIGRATION_020_SCHEDULE_V2_SQL } from './migrations/020_schedule_v2.ts';
import { MIGRATION_021_DROP_TASK_QUEUE_V1_SQL } from './migrations/021_drop_task_queue_v1.ts';

export interface Migration {
  version: number;
  description: string;
  sql: string;
  /**
   * SQLite 的 foreign_keys 不能在事务内切换；需要重建被 CASCADE 引用的表时
   * 由 runner 在事务外关闭外键、跑完迁移并做 integrity check 后再打开。
   */
  foreignKeysOff?: boolean;
}

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, description: 'init', sql: MIGRATION_001_INIT_SQL },
  { version: 2, description: 'index_vectors', sql: MIGRATION_002_INDEX_VECTORS_SQL },
  {
    version: 3,
    description: 'session_interrupted_status',
    sql: MIGRATION_003_SESSION_INTERRUPTED_STATUS_SQL,
    foreignKeysOff: true,
  },
  {
    version: 4,
    description: 'trace_columns',
    sql: MIGRATION_004_TRACE_COLUMNS_SQL,
  },
  // §34.4.1 Phase 3 余项 / L1.6 / ADR-0068（v1.76）：session.activeSkill 列
  {
    version: 5,
    description: 'session_active_skill',
    sql: MIGRATION_005_SESSION_ACTIVE_SKILL_SQL,
  },
  // §19 M5+ / v1.92+ Models-rescue：session.active_model_id 列（per-session 模型绑定）
  {
    version: 6,
    description: 'session_active_model_id',
    sql: MIGRATION_006_SESSION_ACTIVE_MODEL_ID_SQL,
  },
  // §human-input §multi-session / §cross-restart-recovery：human_input_pending 表
  //   把 ask_user 真挂起持久化到 SQLite；product 设计：跨重启恢复、多 session 隔离、
  //   cancel/abort 原子清理。详见 007_human_input_pending.ts 注释。
  {
    version: 7,
    description: 'human_input_pending',
    sql: MIGRATION_007_HUMAN_INPUT_PENDING_SQL,
  },
  // 一轮输入的回退点：文件树锚点 + 会话事件锚点（一键回退）
  {
    version: 8,
    description: 'turn_checkpoint',
    sql: MIGRATION_008_TURN_CHECKPOINT_SQL,
  },
  // 方案 A：跨轮 prompt transcript（原样重放 LlmMessage[]，修 tool 消息丢失）
  {
    version: 9,
    description: 'session_prompt_transcript',
    sql: MIGRATION_009_SESSION_PROMPT_TRANSCRIPT_SQL,
  },
  // P0/P1：记忆 FTS5 倒排 + 向量 BLOB + 曝光日志
  {
    version: 10,
    description: 'memory_retrieval',
    sql: MIGRATION_010_MEMORY_RETRIEVAL_SQL,
  },
  // P2：稳定记忆包（缓存前缀内、按 epoch 发布、内容寻址、可回滚）
  {
    version: 11,
    description: 'memory_pack',
    sql: MIGRATION_011_MEMORY_PACK_SQL,
  },
  // P3：归因 + utility（价值闭环）
  {
    version: 12,
    description: 'memory_attribution',
    sql: MIGRATION_012_MEMORY_ATTRIBUTION_SQL,
  },
  // P4：触发式记忆 + 待确认队列 + 固化记录
  {
    version: 13,
    description: 'memory_governance',
    sql: MIGRATION_013_MEMORY_GOVERNANCE_SQL,
  },
  // P4/P5：Pack 回滚锁定 + 固化跨进程租约锁
  {
    version: 14,
    description: 'memory_rollback_lock',
    sql: MIGRATION_014_MEMORY_ROLLBACK_LOCK_SQL,
  },
  // P2：运行中排队消息持久化（崩溃 / 重启后恢复）
  {
    version: 15,
    description: 'pending_input',
    sql: MIGRATION_015_PENDING_INPUT_SQL,
  },
  // §Cache-diag / P1：usage_record 加 cacheable_tokens（可缓存前缀 token 数）
  //   → 用于算「前缀命中率」= cached / cacheable，剔除结构性不可缓存部分的干扰
  {
    version: 16,
    description: 'usage_cacheable_tokens',
    sql: MIGRATION_016_USAGE_CACHEABLE_TOKENS_SQL,
  },
  // 方案 B：提问点回退（kind='ask' + question_json）
  {
    version: 17,
    description: 'turn_checkpoint_ask',
    sql: MIGRATION_017_TURN_CHECKPOINT_ASK_SQL,
  },
  // §remote-v1：飞书远程控制层的会话绑定 / 待办映射 / 事件幂等
  {
    version: 18,
    description: 'remote_control',
    sql: MIGRATION_018_REMOTE_SQL,
  },
  // 皮肤系统：AI 生成 / 用户导入的皮肤配色方案持久化
  {
    version: 19,
    description: 'skin',
    sql: MIGRATION_019_SKIN_SQL,
  },
  // §10.6 v2：多规则定时任务（after/at/every/daily/weekly/cron + 显式时区 + 交付历史）
  {
    version: 20,
    description: 'schedule_v2',
    sql: MIGRATION_020_SCHEDULE_V2_SQL,
  },
  // §10.6 v1 下线：DROP 旧 TaskQueue 两张表（task_schedule / task_run）。
  //   v2 已覆盖全部能力；删除前两库实测 0 行、生产入口全部不可达。
  {
    version: 21,
    description: 'drop_task_queue_v1',
    sql: MIGRATION_021_DROP_TASK_QUEUE_V1_SQL,
  },
];

export function ensureSchemaTable(db: DbHandle): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version     INTEGER PRIMARY KEY,
      applied_at  TEXT NOT NULL,
      description TEXT
    );
  `);
}

export function currentVersion(db: DbHandle): number {
  ensureSchemaTable(db);
  const row = db
    .prepare<[], { version: number }>(
      'SELECT COALESCE(MAX(version), 0) AS version FROM schema_version',
    )
    .get();
  return row?.version ?? 0;
}

export function runMigrations(db: DbHandle, migrations: readonly Migration[] = MIGRATIONS): number {
  ensureSchemaTable(db);
  const cur = currentVersion(db);
  const latestKnown = migrations.reduce((max, m) => Math.max(max, m.version), 0);
  if (cur > latestKnown) {
    throw new Error(
      `database schema version ${cur} is newer than code schema version ${latestKnown}; refusing to run migrations`,
    );
  }
  let applied = 0;
  const insertStmt = db.prepare(
    'INSERT INTO schema_version (version, applied_at, description) VALUES (?, ?, ?)',
  );
  for (const m of migrations) {
    if (m.version <= cur) continue;
    if (m.foreignKeysOff === true) {
      db.exec('PRAGMA foreign_keys = OFF');
      try {
        db.transaction(() => {
          db.exec(m.sql);
          const violations = db.prepare('PRAGMA foreign_key_check').all();
          if (violations.length > 0) {
            throw new Error(
              `migration ${m.version} violated foreign keys: ${JSON.stringify(violations)}`,
            );
          }
          insertStmt.run(m.version, new Date().toISOString(), m.description);
        })();
      } finally {
        db.exec('PRAGMA foreign_keys = ON');
      }
    } else {
      db.transaction(() => {
        db.exec(m.sql);
        insertStmt.run(m.version, new Date().toISOString(), m.description);
      })();
    }
    applied += 1;
  }
  return applied;
}
