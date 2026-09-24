import type { DbHandle } from './connection.ts';
import { MIGRATION_001_INIT_SQL } from './migrations/001_init.ts';

export interface Migration {
  version: number;
  description: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, description: 'init', sql: MIGRATION_001_INIT_SQL },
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
