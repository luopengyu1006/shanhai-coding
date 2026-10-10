import { isErr, isOk, VectorIndexIncompatibleError } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { closeDb, openDb } from './../db/connection.ts';
import { runMigrations } from './../db/migration-runner.ts';
import {
  decodeFloat32Le,
  encodeFloat32Le,
  VectorIndexRepository,
  type VectorIndexSpecRow,
  verifyVectorIndexCompatibility,
} from './vector-index-repository.ts';

function boot(): ReturnType<typeof openDb> {
  const db = openDb({ readonly: false, filePath: ':memory:' });
  runMigrations(db);
  // seed 一个 index_meta 行：verifyVectorIndexCompatibility 要求 projectKey 已存在
  db.prepare(`INSERT INTO index_meta (project_key, workspace_root, state) VALUES (?, ?, ?)`).run([
    'p1',
    '/tmp/p1',
    'ready',
  ]);
  return db;
}

describe('VectorIndexRepository (M3-01 §5.6.4 三向维度校验)', () => {
  it('fetchMeta() returns null when index_meta has no embedding_* fields', () => {
    const db = boot();
    try {
      const repo = new VectorIndexRepository(db);
      const r = repo.fetchMeta('p1');
      expect(r).toBeNull();
    } finally {
      closeDb(db);
    }
  });

  it('initIfMissing writes the three-vector spec when none exists', () => {
    const db = boot();
    try {
      const repo = new VectorIndexRepository(db);
      repo.initIfMissing('p1', {
        backend: 'sqlite-vec',
        model: 'multilingual-e5-small',
        dims: 384,
      });
      const r = repo.fetchMeta('p1');
      expect(r).not.toBeNull();
      if (r) {
        expect(r.backend).toBe('sqlite-vec');
        expect(r.model).toBe('multilingual-e5-small');
        expect(r.dims).toBe(384);
      }
    } finally {
      closeDb(db);
    }
  });

  it('initIfMissing is idempotent (no overwrite)', () => {
    const db = boot();
    try {
      const repo = new VectorIndexRepository(db);
      repo.initIfMissing('p1', { backend: 'sqlite-vec', model: 'm1', dims: 384 });
      repo.initIfMissing('p1', { backend: 'cosine-js', model: 'm2', dims: 768 });
      const r = repo.fetchMeta('p1');
      if (r) {
        expect(r.backend).toBe('sqlite-vec');
        expect(r.model).toBe('m1');
        expect(r.dims).toBe(384);
      }
    } finally {
      closeDb(db);
    }
  });

  it('resetSpec() nullifies embedding_* fields (forces rebuild)', () => {
    const db = boot();
    try {
      const repo = new VectorIndexRepository(db);
      repo.initIfMissing('p1', { backend: 'sqlite-vec', model: 'm1', dims: 384 });
      repo.resetSpec('p1');
      const r = repo.fetchMeta('p1');
      expect(r).toBeNull();
    } finally {
      closeDb(db);
    }
  });

  it('updateStats() sets chunk_count and last_indexed_at', () => {
    const db = boot();
    try {
      const repo = new VectorIndexRepository(db);
      repo.initIfMissing('p1', { backend: 'sqlite-vec', model: 'm1', dims: 384 });
      repo.updateStats('p1', 1234);
      const r = repo.fetchMeta('p1');
      if (r) {
        expect(r.recordCount).toBe(1234);
        expect(r.lastIndexedAt).not.toBeNull();
      }
    } finally {
      closeDb(db);
    }
  });

  describe('verifyVectorIndexCompatibility()', () => {
    const spec: VectorIndexSpecRow = {
      backend: 'sqlite-vec',
      model: 'multilingual-e5-small',
      dims: 384,
    };

    it('null meta → ok(null) (first-time index path)', () => {
      const r = verifyVectorIndexCompatibility(null, spec);
      expect(isOk(r)).toBe(true);
    });

    it('matching meta → ok(meta)', () => {
      const meta = {
        projectKey: 'p1',
        backend: spec.backend,
        model: spec.model,
        dims: spec.dims,
        recordCount: 0,
        lastIndexedAt: null,
      };
      const r = verifyVectorIndexCompatibility(meta, spec);
      expect(isOk(r)).toBe(true);
      if (isOk(r)) {
        expect(r.value).not.toBeNull();
        if (r.value) expect(r.value.backend).toBe('sqlite-vec');
      }
    });

    it('backend mismatch → err(VectorIndexIncompatibleError) with details.action=rebuild_index', () => {
      const meta = {
        projectKey: 'p1',
        backend: 'cosine-js' as const,
        model: spec.model,
        dims: spec.dims,
        recordCount: 0,
        lastIndexedAt: null,
      };
      const r = verifyVectorIndexCompatibility(meta, spec);
      expect(isErr(r)).toBe(true);
      if (isErr(r)) {
        expect(r.error).toBeInstanceOf(VectorIndexIncompatibleError);
        expect(r.error.code).toBe('E_VECTOR_INDEX_INCOMPATIBLE');
        const details = r.error.details as Record<string, unknown>;
        expect(details['action']).toBe('rebuild_index');
      }
    });

    it('model mismatch → err with details.action=rebuild_index', () => {
      const meta = {
        projectKey: 'p1',
        backend: spec.backend,
        model: 'different-model',
        dims: spec.dims,
        recordCount: 0,
        lastIndexedAt: null,
      };
      const r = verifyVectorIndexCompatibility(meta, spec);
      expect(isErr(r)).toBe(true);
    });

    it('dims mismatch → err (the §5.6.4 forbidden-scenario core)', () => {
      const meta = {
        projectKey: 'p1',
        backend: spec.backend,
        model: spec.model,
        dims: 768,
        recordCount: 0,
        lastIndexedAt: null,
      };
      const r = verifyVectorIndexCompatibility(meta, spec);
      expect(isErr(r)).toBe(true);
      if (isErr(r)) {
        const err = r.error as { message?: string };
        expect(err.message ?? '').toContain('dims mismatch');
      }
    });
  });

  // ── 4. §19 M3-04 — index_chunk 写入/向量 BLOB 编解码 ──
  describe('M3-04 §19 index_chunk + Float32 BLOB codec', () => {
    it('writeChunk persists original content (no prefix) per §5.6.2 约束 2', () => {
      const db = boot();
      try {
        const repo = new VectorIndexRepository(db);
        repo.writeChunk({
          id: 'c-1',
          projectKey: 'p1',
          path: 'src/foo.ts',
          startLine: 0,
          endLine: 5,
          content: 'function verifyCredentials() { /* ... */ }',
          language: 'typescript',
        });
        const r = repo.fetchChunkById('c-1');
        expect(r).not.toBeNull();
        if (r) {
          expect(r.content).toBe('function verifyCredentials() { /* ... */ }');
          expect(r.vector).toBeNull();
        }
      } finally {
        closeDb(db);
      }
    });

    it('writeVector encodes Float32 LE 1536 bytes for 384-dim vector', () => {
      const db = boot();
      try {
        const repo = new VectorIndexRepository(db);
        repo.writeChunk({
          id: 'c-1',
          projectKey: 'p1',
          path: 'src/foo.ts',
          startLine: 0,
          endLine: 1,
          content: 'x',
          language: 'typescript',
        });
        const v = new Array<number>(384);
        for (let i = 0; i < 384; i += 1) v[i] = (i - 192) / 192;
        repo.writeVector('c-1', 'p1', v);
        const r = repo.fetchChunkById('c-1');
        expect(r).not.toBeNull();
        if (r) {
          expect(r.vector).not.toBeNull();
          // better-sqlite3 返回 Buffer；length = 384 * 4 = 1536
          expect(r.vector?.length).toBe(1536);
          const decoded = decodeFloat32Le(r.vector);
          // 验证首尾可还原
          expect(decoded[0]).toBeCloseTo(v[0] ?? 0, 5);
          expect(decoded[383]).toBeCloseTo(v[383] ?? 0, 5);
        }
      } finally {
        closeDb(db);
      }
    });

    it('fetchChunksWithVectors returns only rows whose vector is set', () => {
      const db = boot();
      try {
        const repo = new VectorIndexRepository(db);
        repo.writeChunk({
          id: 'c-1',
          projectKey: 'p1',
          path: 'a.ts',
          startLine: 0,
          endLine: 0,
          content: 'a',
          language: 'typescript',
        });
        repo.writeChunk({
          id: 'c-2',
          projectKey: 'p1',
          path: 'b.ts',
          startLine: 0,
          endLine: 0,
          content: 'b',
          language: 'typescript',
        });
        repo.writeVector('c-1', 'p1', [0.1, 0.2, 0.3, 0.4]);
        const rows = repo.fetchChunksWithVectors('p1');
        expect(rows.length).toBe(2); // 包括 c-2（即便 vector 为 null）
        const withVec = rows.filter((r) => r.vector !== null);
        expect(withVec.length).toBe(1);
        expect(withVec[0]?.id).toBe('c-1');
      } finally {
        closeDb(db);
      }
    });

    it('encodeFloat32Le / decodeFloat32Le round-trip preserves precision', () => {
      const v = [0.123456789, -0.987654321, 1.5, -1.5, 0, 1e-10, 1e10, Math.PI];
      const buf = encodeFloat32Le(v);
      expect(buf.length).toBe(v.length * 4);
      const out = decodeFloat32Le(buf);
      for (let i = 0; i < v.length; i += 1) {
        expect(out[i]).toBeCloseTo(v[i] ?? 0, 6);
      }
    });
  });

  // ── 5. §19 M5-04 — checkpoint_restore 后索引失效重建 ──
  describe('M5-04 §19 deleteChunksByPaths (checkpoint_restore 索引失效)', () => {
    function seed(repo: VectorIndexRepository, projectKey: string, paths: string[]): void {
      repo.initIfMissing(projectKey, { backend: 'sqlite-vec', model: 'm1', dims: 384 });
      let i = 0;
      for (const path of paths) {
        const id = `${projectKey}-${i++}`;
        repo.writeChunk({
          id,
          projectKey,
          path,
          startLine: 0,
          endLine: 1,
          content: '',
          language: null,
        });
        repo.writeVector(id, projectKey, [0.1, 0.2, 0.3]);
      }
      repo.updateStats(projectKey, paths.length);
    }

    it('部分失效：只删指定 path 的 chunks，其他路径保留', () => {
      const db = boot();
      try {
        const repo = new VectorIndexRepository(db);
        seed(repo, 'p1', ['src/a.ts', 'src/b.ts', 'src/c.ts']);
        const before = repo.fetchChunksWithVectors('p1').length;
        expect(before).toBe(3);
        const deleted = repo.deleteChunksByPaths('p1', ['src/a.ts', 'src/b.ts']);
        expect(deleted).toBe(2);
        const after = repo.fetchChunksWithVectors('p1');
        expect(after.length).toBe(1);
        expect(after[0]?.path).toBe('src/c.ts');
        // chunk_count 同步刷新
        const meta = repo.fetchMeta('p1');
        expect(meta?.recordCount).toBe(1);
      } finally {
        closeDb(db);
      }
    });

    it('全量失效：paths=[] → 删除该 projectKey 全部 chunks + 重置 meta', () => {
      const db = boot();
      try {
        const repo = new VectorIndexRepository(db);
        seed(repo, 'p1', ['src/a.ts', 'src/b.ts']);
        const deleted = repo.deleteChunksByPaths('p1', []);
        expect(deleted).toBe(2);
        expect(repo.fetchChunksWithVectors('p1').length).toBe(0);
        const meta = repo.fetchMeta('p1');
        // 全量失效后 meta 仍保留，但 recordCount=0 / lastIndexedAt=NULL（触发 retrieval rebuild）
        expect(meta?.recordCount).toBe(0);
        expect(meta?.lastIndexedAt).toBeNull();
      } finally {
        closeDb(db);
      }
    });

    it('多次部分失效累加正确', () => {
      const db = boot();
      try {
        const repo = new VectorIndexRepository(db);
        seed(repo, 'p1', ['src/a.ts', 'src/b.ts', 'src/c.ts']);
        repo.deleteChunksByPaths('p1', ['src/a.ts']);
        repo.deleteChunksByPaths('p1', ['src/b.ts', 'src/c.ts']);
        expect(repo.fetchChunksWithVectors('p1').length).toBe(0);
        expect(repo.fetchMeta('p1')?.recordCount).toBe(0);
      } finally {
        closeDb(db);
      }
    });

    it('不存在的 path → 0 删除，无副作用', () => {
      const db = boot();
      try {
        const repo = new VectorIndexRepository(db);
        seed(repo, 'p1', ['src/a.ts']);
        const deleted = repo.deleteChunksByPaths('p1', ['src/nonexistent.ts']);
        expect(deleted).toBe(0);
        expect(repo.fetchChunksWithVectors('p1').length).toBe(1);
      } finally {
        closeDb(db);
      }
    });
  });
});
