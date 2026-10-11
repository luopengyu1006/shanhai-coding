import { describe, expect, it } from 'vitest';
import {
  closeDb,
  detectSqliteVecLoaded,
  inTransaction,
  loadSqliteVecExtension,
  openDb,
  SqliteVecLoadError,
} from './connection.ts';
import { currentVersion, runMigrations } from './migration-runner.ts';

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
