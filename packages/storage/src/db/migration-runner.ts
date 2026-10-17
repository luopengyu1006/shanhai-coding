import type { DbHandle } from './connection.ts';
import { MIGRATION_001_INIT_SQL } from './migrations/001_init.ts';
import { MIGRATION_002_INDEX_VECTORS_SQL } from './migrations/002_index_vectors.ts';
import { MIGRATION_003_SESSION_INTERRUPTED_STATUS_SQL } from './migrations/003_session_interrupted_status.ts';
import { MIGRATION_004_TRACE_COLUMNS_SQL } from './migrations/004_trace_columns.ts';
import { MIGRATION_005_SESSION_ACTIVE_SKILL_SQL } from './migrations/005_session_active_skill.ts';
import { MIGRATION_006_SESSION_ACTIVE_MODEL_ID_SQL } from './migrations/006_session_active_model_id.ts';

export interface Migration {
  version: number;
  description: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, description: 'init', sql: MIGRATION_001_INIT_SQL },
  { version: 2, description: 'index_vectors', sql: MIGRATION_002_INDEX_VECTORS_SQL },
  {
    version: 3,
    description: 'session_interrupted_status',
    sql: MIGRATION_003_SESSION_INTERRUPTED_STATUS_SQL,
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
  let applied = 0;
  const insertStmt = db.prepare(
    'INSERT INTO schema_version (version, applied_at, description) VALUES (?, ?, ?)',
  );
  for (const m of migrations) {
    if (m.version <= cur) continue;
    db.transaction(() => {
      db.exec(m.sql);
      insertStmt.run(m.version, new Date().toISOString(), m.description);
    })();
    applied += 1;
  }
  return applied;
}
