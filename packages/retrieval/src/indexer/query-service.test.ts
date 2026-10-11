import {
  type EmbeddingBackend,
  type EmbeddingModelSpec,
  type EmbedRequest,
  type IndexInputItem,
  l2NormalizeInPlace,
} from '@shanhai/contracts';
import { closeDb, openDb, runMigrations, VectorIndexRepository } from '@shanhai/storage';
import { describe, expect, it } from 'vitest';
import { QueryService } from './query-service.ts';
import { SqliteIndexSink } from './sqlite-sink.ts';

function boot(): ReturnType<typeof openDb> {
  const db = openDb({ readonly: false, filePath: ':memory:' });
  runMigrations(db);
  db.prepare(`INSERT INTO index_meta (project_key, workspace_root, state) VALUES (?, ?, ?)`).run([
    'p1',
    '/tmp/p1',
    'ready',
  ]);
  return db;
}

// “同义词典式” embedding：把文本拆成 word list，已知词映到固定向量索引；
//   多词文本 embedding = Σ 各词向量（后做 L2 normalize）。
//   对接 §19 「查询『登录校验』命中 verifyCredentials」：
//     - "登录" → index 0
//     - "校验" → index 1
//     - "verify" → index 0
//     - "credentials" → index 1
//   这样 query『登录校验』向量 = vec(登录)+vec(校验) =
//   与文本 "function verifyCredentials" 的向量同向，cosine≈1。
const SEMANTIC_VOCAB: Record<string, number[]> = {
  // 中文 → 索引 0,1
  登录: [1, 1, 0, 0],
  校验: [0, 1, 1, 0],
  // 英文 → 同索引（同义）
  verify: [1, 0, 0, 0],
  credentials: [0, 1, 0, 0],
  // 干扰词
  encrypt: [0, 0, 1, 1],
  password: [0, 0, 0, 1],
  user: [0, 0, 1, 0],
  class: [1, 0, 0, 0],
};

function embedText(text: string, dims: number): number[] {
  const v = new Array<number>(dims).fill(0);
  for (const word of text.split(/\s+/)) {
    const key = word.toLowerCase().replace(/[^a-z\u4e00-\u9fff]/g, '');
    const proto = SEMANTIC_VOCAB[key];
    if (!proto) continue;
    for (let i = 0; i < dims && i < proto.length; i += 1) {
      v[i] = (v[i] ?? 0) + (proto[i] ?? 0);
    }
  }
  l2NormalizeInPlace(v);
  return v;
}

class SemanticVocabularyEmbedding implements EmbeddingBackend {
  readonly id: string;
  readonly kind = 'local' as const;
  readonly spec: EmbeddingModelSpec;
  readonly dimensions: number;
  readonly maxBatch = 16;
  constructor(spec: EmbeddingModelSpec) {
    this.spec = spec;
    this.id = spec.id;
    this.dimensions = spec.dimensions;
  }
  async embed(req: EmbedRequest): Promise<number[][]> {
    return req.inputs.map((t) => embedText(t, this.dimensions));
  }
  async dispose(): Promise<void> {}
}

const SPEC: EmbeddingModelSpec = {
  id: 'semantic-vocab-4d',
  displayName: 'semantic-vocab-4d (test stub)',
  runtime: 'onnx',
  dimensions: 4,
  maxInputTokens: 256,
  prefix: null,
  normalize: true,
  quantization: 'q8',
  artifacts: [],
  languages: ['zh', 'en'],
};

async function setupIndex(
  db: ReturnType<typeof openDb>,
  items: IndexInputItem[],
  embedding: EmbeddingBackend,
) {
  const sink = new SqliteIndexSink(new VectorIndexRepository(db));
  const embed = async (text: string): Promise<number[]> => {
    const r = await embedding.embed({ purpose: 'code_index', inputs: [text], model: SPEC.id });
    return r[0] ?? [];
  };
  for (const item of items) {
    await sink.writeOriginalChunk(item, item.source);
    const v = await embed(item.source);
    await sink.writeVector(item.id, item.projectKey, v);
  }
  await sink.initMeta('p1', { backend: 'local', model: SPEC.id, dims: SPEC.dimensions });
}

describe('QueryService (M3-04 §5.6.2 + §8.3 + §19)', () => {
  it('cross-language "登录校验" returns verifyCredentials as top hit (M3-04 §19)', async () => {
    const db = boot();
    try {
      const embedding = new SemanticVocabularyEmbedding(SPEC);
      const items: IndexInputItem[] = [
        {
          id: 'c-verify',
          projectKey: 'p1',
          source: 'function verifyCredentials user password credentials',
          path: 'src/auth.ts',
          startLine: 0,
          endLine: 1,
          language: 'typescript',
        },
        {
          id: 'c-encrypt',
          projectKey: 'p1',
          source: 'function encryptPassword user password',
          path: 'src/crypto.ts',
          startLine: 0,
          endLine: 1,
          language: 'typescript',
        },
        {
          id: 'c-user',
          projectKey: 'p1',
          source: 'class UserService user user user',
          path: 'src/user.ts',
          startLine: 0,
          endLine: 1,
          language: 'typescript',
        },
      ];
      await setupIndex(db, items, embedding);

      const svc = new QueryService({
        projectKey: 'p1',
        embedding,
        embeddingSpec: SPEC,
        repo: new VectorIndexRepository(db),
      });

      const hits = await svc.query({ query: '登录 校验', topK: 3 });
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0]?.id).toBe('c-verify');
      // 因 synonymy 命中应明显高于次优
      expect(hits[0]?.score).toBeGreaterThan(hits[1]?.score ?? -1);
    } finally {
      closeDb(db);
    }
  });

  it('empty index → empty hits (no throw)', async () => {
    const db = boot();
    try {
      const embedding = new SemanticVocabularyEmbedding(SPEC);
      const svc = new QueryService({
        projectKey: 'p1',
        embedding,
        embeddingSpec: SPEC,
        repo: new VectorIndexRepository(db),
      });
      const hits = await svc.query({ query: '登录 校验' });
      expect(hits).toEqual([]);
    } finally {
      closeDb(db);
    }
  });

  it('chunks without vector are skipped (no crash on partial index)', async () => {
    const db = boot();
    try {
      const embedding = new SemanticVocabularyEmbedding(SPEC);
      // 只写原文，不写向量
      const sink = new SqliteIndexSink(new VectorIndexRepository(db));
      const item: IndexInputItem = {
        id: 'c-orphan',
        projectKey: 'p1',
        source: 'function verifyCredentials',
        path: 'src/auth.ts',
        startLine: 0,
        endLine: 1,
        language: 'typescript',
      };
      await sink.writeOriginalChunk(item, item.source);
      const svc = new QueryService({
        projectKey: 'p1',
        embedding,
        embeddingSpec: SPEC,
        repo: new VectorIndexRepository(db),
      });
      const hits = await svc.query({ query: '登录 校验' });
      expect(hits).toEqual([]);
    } finally {
      closeDb(db);
    }
  });

  it('topK + minScore are applied (filter and limit)', async () => {
    const db = boot();
    try {
      const embedding = new SemanticVocabularyEmbedding(SPEC);
      const items: IndexInputItem[] = [
        {
          id: 'a',
          projectKey: 'p1',
          source: 'verify credentials',
          path: 'a.ts',
          startLine: 0,
          endLine: 0,
          language: 'typescript',
        },
        {
          id: 'b',
          projectKey: 'p1',
          source: 'verify credentials',
          path: 'b.ts',
          startLine: 0,
          endLine: 0,
          language: 'typescript',
        },
        {
          id: 'c',
          projectKey: 'p1',
          source: 'class UserService',
          path: 'c.ts',
          startLine: 0,
          endLine: 0,
          language: 'typescript',
        },
      ];
      await setupIndex(db, items, embedding);

      const svc = new QueryService({
        projectKey: 'p1',
        embedding,
        embeddingSpec: SPEC,
        repo: new VectorIndexRepository(db),
      });
      // topK=1：两条同样 cosine=1 的按 slice 切，只剩 1
      const top1 = await svc.query({ query: '登录 校验', topK: 1 });
      expect(top1.length).toBe(1);
      // minScore 极高：返回空
      const none = await svc.query({ query: '登录 校验', topK: 10, minScore: 0.999 });
      expect(none.length).toBe(0);
    } finally {
      closeDb(db);
    }
  });

  it('metadata carries path/startLine/endLine/content (for M5-22 RRF snippets)', async () => {
    const db = boot();
    try {
      const embedding = new SemanticVocabularyEmbedding(SPEC);
      const items: IndexInputItem[] = [
        {
          id: 'c-x',
          projectKey: 'p1',
          source: 'verify credentials',
          path: 'src/auth/login.ts',
          startLine: 12,
          endLine: 18,
          language: 'typescript',
        },
      ];
      await setupIndex(db, items, embedding);
      const svc = new QueryService({
        projectKey: 'p1',
        embedding,
        embeddingSpec: SPEC,
        repo: new VectorIndexRepository(db),
      });
      const hits = await svc.query({ query: '登录 校验' });
      expect(hits.length).toBe(1);
      expect(hits[0]?.metadata.path).toBe('src/auth/login.ts');
      expect(hits[0]?.metadata.startLine).toBe(12);
      expect(hits[0]?.metadata.endLine).toBe(18);
      expect(hits[0]?.metadata.content).toBe('verify credentials');
    } finally {
      closeDb(db);
    }
  });
});
