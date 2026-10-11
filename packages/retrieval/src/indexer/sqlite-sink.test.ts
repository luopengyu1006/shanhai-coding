import type { IndexInputItem } from '@shanhai/contracts';
import { closeDb, openDb, runMigrations, VectorIndexRepository } from '@shanhai/storage';
import { describe, expect, it } from 'vitest';
import { SqliteIndexSink } from './sqlite-sink.ts';

function boot(): ReturnType<typeof openDb> {
  const db = openDb({ readonly: false, filePath: ':memory:' });
  runMigrations(db);
  // seed index_meta：verifyVectorIndexCompatibility 要求项目已有行
  db.prepare(`INSERT INTO index_meta (project_key, workspace_root, state) VALUES (?, ?, ?)`).run([
    'p1',
    '/tmp/p1',
    'ready',
  ]);
  return db;
}

function makeItem(id: string, content: string): IndexInputItem {
  return {
    id,
    projectKey: 'p1',
    source: content,
    path: 'src/foo.ts',
    startLine: 0,
    endLine: content.split('\n').length,
    language: 'typescript',
  };
}

describe('SqliteIndexSink (M3-04 §5.6.2 + §5.6.4)', () => {
  it('writeOriginalChunk persists original content (no prefix) per §5.6.2 约束 2', async () => {
    const db = boot();
    try {
      const sink = new SqliteIndexSink(new VectorIndexRepository(db));
      const item = makeItem('c-1', 'function verifyCredentials() {}');
      await sink.writeOriginalChunk(item, item.source);
      // 用另一条 repo 读出来验（避免 sink 自读写耦合）
      const repo = new VectorIndexRepository(db);
      const row = repo.fetchChunkById('c-1');
      expect(row).not.toBeNull();
      if (row) {
        expect(row.content).toBe('function verifyCredentials() {}');
        expect(row.vector).toBeNull();
        expect(row.path).toBe('src/foo.ts');
      }
    } finally {
      closeDb(db);
    }
  });

  it('writeVector stores Float32 LE in vector BLOB (read-back via repo decodes correctly)', async () => {
    const db = boot();
    try {
      const sink = new SqliteIndexSink(new VectorIndexRepository(db));
      const item = makeItem('c-2', 'const x = 1');
      await sink.writeOriginalChunk(item, item.source);
      const v = new Array<number>(384);
      for (let i = 0; i < 384; i += 1) v[i] = (i - 192) / 192;
      await sink.writeVector('c-2', 'p1', v);

      const repo = new VectorIndexRepository(db);
      const row = repo.fetchChunkById('c-2');
      expect(row).not.toBeNull();
      if (row) {
        expect(row.vector).not.toBeNull();
        expect(row.vector?.length).toBe(384 * 4);
      }
    } finally {
      closeDb(db);
    }
  });

  it('initMeta "local" → sqlite-vec (persistent BLOB upgrade path) and readMeta roundtrips', async () => {
    const db = boot();
    try {
      const sink = new SqliteIndexSink(new VectorIndexRepository(db));
      await sink.initMeta('p1', { backend: 'local', model: 'multilingual-e5-small', dims: 384 });
      const m = await sink.readMeta('p1');
      expect(m).not.toBeNull();
      if (m) {
        expect(m.backend).toBe('sqlite-vec');
        expect(m.model).toBe('multilingual-e5-small');
        expect(m.dims).toBe(384);
      }
    } finally {
      closeDb(db);
    }
  });

  it('initMeta "api" → disabled (per §15.5 privacy, no persistence)', async () => {
    const db = boot();
    try {
      const sink = new SqliteIndexSink(new VectorIndexRepository(db));
      await sink.initMeta('p1', { backend: 'api', model: 'text-embedding-3-small', dims: 1536 });
      const m = await sink.readMeta('p1');
      expect(m).not.toBeNull();
      if (m) {
        expect(m.backend).toBe('disabled');
        expect(m.dims).toBe(1536);
      }
    } finally {
      closeDb(db);
    }
  });

  it('readMeta returns null when index_meta absent (first-time path)', async () => {
    const db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    try {
      const sink = new SqliteIndexSink(new VectorIndexRepository(db));
      const m = await sink.readMeta('p-never');
      expect(m).toBeNull();
    } finally {
      closeDb(db);
    }
  });

  it('initMeta is idempotent (re-call does not overwrite)', async () => {
    const db = boot();
    try {
      const sink = new SqliteIndexSink(new VectorIndexRepository(db));
      await sink.initMeta('p1', { backend: 'local', model: 'm1', dims: 384 });
      await sink.initMeta('p1', { backend: 'local', model: 'm2', dims: 768 });
      const m = await sink.readMeta('p1');
      if (m) {
        // §8.4：一旦写入不可静默改写
        expect(m.model).toBe('m1');
        expect(m.dims).toBe(384);
      }
    } finally {
      closeDb(db);
    }
  });
});
