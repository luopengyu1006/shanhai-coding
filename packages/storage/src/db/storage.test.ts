import { describe, expect, it } from 'vitest';
import {
  closeDb,
  detectSqliteVecLoaded,
  inTransaction,
  loadSqliteVecExtension,
  openDb,
  SqliteVecLoadError,
} from './connection.ts';
import { currentVersion, MIGRATIONS, runMigrations } from './migration-runner.ts';

describe('storage / migrations', () => {
  it('openDb applies PRAGMAs and migration runs idempotently', () => {
    const db = openDb({ readonly: false, filePath: ':memory:' });
    const first = runMigrations(db);
    // M3-04 引入 migration 002（vector BLOB 降级路径）后，最高版本变 2；
    //   测试只断言「至少跑过 migration 1」+「currentVersion 一致」以兼容后续增量。
    expect(first).toBeGreaterThanOrEqual(1);
    expect(currentVersion(db)).toBe(first);

    const second = runMigrations(db);
    expect(second).toBe(0);
    expect(currentVersion(db)).toBe(first);

    const tables = db
      .prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
      )
      .all();
    const names = new Set(tables.map((r) => r.name));
    for (const t of [
      'session',
      'session_event',
      'message',
      'tool_call',
      'artifact',
      'memory',
      'working_memory',
      'session_file_touch',
      'checkpoint',
      'permission_rule',
      'plugin_trust',
      'index_meta',
      'index_file',
      'index_symbol',
      'index_chunk',
      'usage_record',
      'run',
      'task_schedule',
      'task_run',
      'session_lock',
      'config_profile',
      'trace',
      'schema_version',
    ]) {
      expect(names.has(t)).toBe(true);
    }

    closeDb(db);
  });

  it('migration 003 rebuilds session table without cascading child rows', () => {
    const db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(
      db,
      MIGRATIONS.filter((m) => m.version <= 2),
    );
    db.exec(
      `INSERT INTO session (id, title, workspace_root, project_key, profile_id, status,
         created_at, updated_at, last_event_seq, budget_json, totals_json, tags_json)
       VALUES ('s1', 't', '/tmp', 'p', 'default', 'idle',
         '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 0, '{}', '{}', '[]')`,
    );
    db.exec(
      `INSERT INTO session_event (session_id, seq, event_id, type, run_id, at, payload)
       VALUES ('s1', 1, 'e1', 'run.started', 'r1', '2026-01-01T00:00:01.000Z', '{}')`,
    );
    db.exec(
      `INSERT INTO artifact (id, session_id, run_id, tool_call_id, tool_name, path, mime_type,
         bytes, lines, sha256, summary, preview, created_at, last_access)
       VALUES ('a1', 's1', NULL, NULL, 'read_file', '/tmp/x', 'text/plain',
         1, 1, 'h', 's', 'p', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    );

    expect(runMigrations(db)).toBeGreaterThanOrEqual(1);
    expect(db.prepare<[], { n: number }>('SELECT COUNT(*) AS n FROM session_event').get()?.n).toBe(
      1,
    );
    expect(db.prepare<[], { n: number }>('SELECT COUNT(*) AS n FROM artifact').get()?.n).toBe(1);
    expect(
      db.prepare<[], { status: string }>("SELECT status FROM session WHERE id = 's1'").get()
        ?.status,
    ).toBe('idle');
    closeDb(db);
  });

  it('refuses to migrate a database newer than the code schema', () => {
    const db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    db.prepare(
      'INSERT INTO schema_version (version, applied_at, description) VALUES (?, ?, ?)',
    ).run(999, '2026-01-01T00:00:00.000Z', 'future');
    expect(() => runMigrations(db)).toThrow(/newer than code schema/);
    closeDb(db);
  });

  it('inTransaction executes body and returns result', () => {
    const db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    const result = inTransaction(db, () => {
      db.exec('CREATE TABLE t (x INTEGER)');
      db.prepare('INSERT INTO t (x) VALUES (?)').run(7);
      return db.prepare<[], { x: number }>('SELECT x FROM t').get()?.x;
    });
    expect(result).toBe(7);
    closeDb(db);
  });
});

describe('storage / sqlite-vec probe (M3-01 §18.3 降级路径)', () => {
  it('detectSqliteVecLoaded returns false when extension not loaded', () => {
    const db = openDb({ readonly: false, filePath: ':memory:' });
    try {
      expect(detectSqliteVecLoaded(db)).toBe(false);
    } finally {
      closeDb(db);
    }
  });

  it('loadSqliteVecExtension throws SqliteVecLoadError when path is invalid', () => {
    const db = openDb({ readonly: false, filePath: ':memory:' });
    try {
      expect(() =>
        loadSqliteVecExtension(db, {
          extensionPath: '/no/such/path.<ext>',
        }),
      ).toThrow(SqliteVecLoadError);
    } finally {
      closeDb(db);
    }
  });

  it('SqliteVecLoadError carries underlying cause', () => {
    const db = openDb({ readonly: false, filePath: ':memory:' });
    try {
      try {
        loadSqliteVecExtension(db, { extensionPath: '/no/such/path.<ext>' });
      } catch (e) {
        expect(e).toBeInstanceOf(SqliteVecLoadError);
        if (e instanceof SqliteVecLoadError) {
          expect(e.message).toContain('failed to load sqlite-vec extension');
          expect(e.cause).toBeDefined();
        }
      }
    } finally {
      closeDb(db);
    }
  });
});
