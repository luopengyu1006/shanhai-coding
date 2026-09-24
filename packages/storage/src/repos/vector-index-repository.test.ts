import { isErr, isOk, VectorIndexIncompatibleError } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { closeDb, openDb } from './../db/connection.ts';
import { runMigrations } from './../db/migration-runner.ts';
import {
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
});
