import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  EmbeddingModelSpec,
  EmbedRequest,
  IndexInputItem,
  Language,
} from '@shanhai/contracts';
import { closeDb, openDb, runMigrations, VectorIndexRepository } from '@shanhai/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type FileEntry, IndexBuilder } from './index-builder.ts';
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

// §19 M3-04 用的最小语义替身（确定性、跨语言）：
//   * ASCII 词按空格切 + camelCase 拆词
//   * 中文逐字拆（不做分词粒度判断，每字一 token；与 multilingual-e5 等 BPE 模型近似）
//   * 每个 token 命中词表则累加对应向量；最终 L2 normalize
const VOCAB: Record<string, number[]> = {
  登: [1, 1, 0, 0],
  录: [0, 1, 0, 0],
  校: [0, 1, 1, 0],
  验: [0, 0, 1, 0],
  verify: [1, 0, 0, 0],
  credentials: [0, 1, 0, 0],
  authenticate: [1, 0, 0, 0],
  class: [1, 0, 0, 0],
  user: [0, 0, 1, 0],
  service: [0, 0, 0, 1],
  password: [0, 0, 0, 1],
  function: [0, 0, 0, 0], // noise word
};

function tokenize(text: string): string[] {
  // 1. ASCII word boundary split
  // 2. each ASCII word → split on uppercase boundaries (camelCase)
  // 3. each chinese char → emit individually
  const out: string[] = [];
  let buf = '';
  const flushAscii = () => {
    if (!buf) return;
    // split camelCase into Verify / Credentials
    const sub = buf.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
    for (const w of sub.split(/\s+/)) if (w) out.push(w);
    buf = '';
  };
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    const isCJK = code >= 0x4e00 && code <= 0x9fff;
    const isAscii =
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a);
    if (isCJK) {
      flushAscii();
      out.push(ch);
    } else if (isAscii) {
      buf += ch;
    } else {
      // 标点 / 空格 → flush ascii word
      flushAscii();
    }
  }
  flushAscii();
  return out;
}

function embedWords(text: string, dims: number): number[] {
  const v = new Array<number>(dims).fill(0);
  for (const tok of tokenize(text)) {
    const p = VOCAB[tok];
    if (!p) continue;
    for (let i = 0; i < dims && i < p.length; i += 1) v[i] = (v[i] ?? 0) + (p[i] ?? 0);
  }
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
}

const SPEC: EmbeddingModelSpec = {
  id: 'semantic-vocab-4d',
  displayName: 'semantic-vocab-4d (test stub)',
  runtime: 'onnx',
  dimensions: 4,
  maxInputTokens: 512,
  prefix: null,
  normalize: true,
  quantization: 'q8',
  artifacts: [],
  languages: ['zh', 'en'],
};

const embeddingAdapter = {
  id: SPEC.id,
  kind: 'local' as const,
  spec: SPEC,
  dimensions: SPEC.dimensions,
  maxBatch: 16,
  async embed(req: EmbedRequest): Promise<number[][]> {
    return req.inputs.map((t) => embedWords(t, SPEC.dimensions));
  },
  async dispose(): Promise<void> {},
};

describe('IndexBuilder (M3-04 §5.6.6 + §16.2)', () => {
  it('filesToIndexItems produces one IndexInputItem per chunk (line-window)', () => {
    const sink = new SqliteIndexSink(new VectorIndexRepository(boot()));
    const b = new IndexBuilder({ projectKey: 'p1', spec: SPEC, sink });
    // 写一个 ~120 行的源码以触发 line-window 切多块（默认 linesPerWindow=80, overlap=16）
    const lines = Array.from({ length: 120 }, (_, i) => `line ${i}: const x = ${i};`).join('\n');
    const items: IndexInputItem[] = b.filesToIndexItems([
      { path: 'a.ts', content: lines, language: 'typescript' as Language },
    ]);
    expect(items.length).toBeGreaterThanOrEqual(2);
    // 每条都有自己的 uuid
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
    // 行号单调递增（chunk 间允许 overlap，所以不强断 ≥ 前一 endLine）
    for (let i = 1; i < items.length; i += 1) {
      const cur = items[i];
      const prev = items[i - 1];
      if (!cur || !prev) throw new Error('unreachable: indexed item missing');
      expect(cur.startLine).toBeGreaterThan(prev.startLine);
      expect(cur.endLine).toBeGreaterThan(prev.endLine);
    }
  });

  it('buildFromFiles end-to-end: 索引 → 查询 "登录校验" 命中 verifyCredentials（§19）', async () => {
    const db = boot();
    try {
      const repo = new VectorIndexRepository(db);
      const sink = new SqliteIndexSink(repo);
      const b = new IndexBuilder({ projectKey: 'p1', spec: SPEC, sink, rateLimitPerSec: 1000 });

      const files: FileEntry[] = [
        {
          path: 'src/auth/login.ts',
          content: 'function verifyCredentials(user, password) { /* 登录校验 */ }',
          language: 'typescript' as Language,
        },
        {
          path: 'src/auth/oauth.ts',
          content: 'function encryptToken(token) { /* 加密令牌 */ }',
          language: 'typescript' as Language,
        },
        {
          path: 'src/users/UserService.ts',
          content: 'class UserService { }',
          language: 'typescript' as Language,
        },
      ];

      const result = await b.buildFromFiles(files, embeddingAdapter);
      expect(result.totalFiles).toBe(3);
      expect(result.totalChunks).toBeGreaterThan(0);
      expect(result.succeeded).toBe(result.totalChunks);

      // 用 QueryService 跑 §19 验收 query
      const svc = new QueryService({
        projectKey: 'p1',
        embedding: embeddingAdapter,
        embeddingSpec: SPEC,
        repo,
      });
      const hits = await svc.query({ query: '登录 校验', topK: 5 });
      expect(hits.length).toBeGreaterThan(0);
      // 首条命中的 path 应该是 login.ts（含 verifyCredentials）
      expect(hits[0]?.metadata.path).toBe('src/auth/login.ts');
      // 首条命中应显著高于次优（§19 中英跨语言召回语义）
      expect(hits[0]?.score).toBeGreaterThan(hits[1]?.score ?? -1);
    } finally {
      closeDb(db);
    }
  });

  // ─── §19 M5-22：fullRebuild + scanner ───
  describe('IndexBuilder.fullRebuild (M5-22)', () => {
    let tmp: string;
    beforeEach(() => {
      tmp = mkdtempSync(join(tmpdir(), 'idx-frebuild-'));
    });
    afterEach(() => {
      rmSync(tmp, { recursive: true, force: true });
    });

    it('scanner 跳过 DEFAULT_INDEX_IGNORE（node_modules / .git / dist）', () => {
      const sink = new SqliteIndexSink(new VectorIndexRepository(boot()));
      const b = new IndexBuilder({ projectKey: 'p1', spec: SPEC, sink });
      mkdirSync(join(tmp, 'src'), { recursive: true });
      mkdirSync(join(tmp, 'node_modules', 'foo'), { recursive: true });
      mkdirSync(join(tmp, '.git', 'objects'), { recursive: true });
      mkdirSync(join(tmp, 'dist'), { recursive: true });
      writeFileSync(join(tmp, 'src', 'app.ts'), 'export const x = 1;');
      writeFileSync(join(tmp, 'node_modules', 'foo', 'index.js'), 'module.exports = 1;');
      writeFileSync(join(tmp, '.git', 'objects', 'a'), 'binary');
      writeFileSync(join(tmp, 'dist', 'app.js'), 'var x = 1;');

      // 直接用 scanWorkspace（private 化；通过反射拿方法）验证扫描行为
      const scanFn = (
        b as unknown as {
          scanWorkspace: (
            root: string,
            projectKey: string,
          ) => {
            entries: Array<{ path: string }>;
            scanned: number;
            skipped: number;
          };
        }
      ).scanWorkspace.bind(b);
      const { entries, scanned, skipped } = scanFn(tmp, 'p1');

      expect(scanned).toBe(1);
      expect(entries[0]?.path).toBe(join('src', 'app.ts'));
      // skipped = 3（node_modules + .git + dist 三个目录）
      expect(skipped).toBe(3);
    });

    it('scanner 尊重 maxDepth', () => {
      const sink = new SqliteIndexSink(new VectorIndexRepository(boot()));
      const b = new IndexBuilder({
        projectKey: 'p1',
        spec: SPEC,
        sink,
        maxDepth: 1,
        ignore: [], // 关闭 ignore 以纯测试 maxDepth
      });
      mkdirSync(join(tmp, 'a', 'b', 'c'), { recursive: true });
      writeFileSync(join(tmp, 'a', 'b', 'c', 'deep.ts'), 'x');

      const scanFn = (
        b as unknown as {
          scanWorkspace: (
            root: string,
            projectKey: string,
          ) => {
            entries: Array<{ path: string }>;
            scanned: number;
            skipped: number;
          };
        }
      ).scanWorkspace.bind(b);
      const { entries } = scanFn(tmp, 'p1');

      // maxDepth=1 表示只能递归一层，所以 a/b/ 下还有 c/，depth=2 > 1 → 跳过
      // entries 至少包含 depth=0 的 a/（如果是 dir）或 a 目录中的直接文件
      // 实际验证：scanWorkspace 会在 depth=0 入栈，读取 tmp/ → 看到 'a' 进入 depth=1
      // 读 a/ → 看到 'b' 进入 depth=2 > 1 跳过；b/ 不会被遍历
      // 所以 entries 应该是 []（没有任何 depth=1 的直接子文件）
      expect(entries.length).toBe(0);
    });

    it('scanner 跳过超过 maxFileBytes 的文件', () => {
      const sink = new SqliteIndexSink(new VectorIndexRepository(boot()));
      const b = new IndexBuilder({
        projectKey: 'p1',
        spec: SPEC,
        sink,
        ignore: [],
        maxFileBytes: 100, // 100B 上限
      });
      writeFileSync(join(tmp, 'small.ts'), 'a'.repeat(50));
      writeFileSync(join(tmp, 'big.ts'), 'a'.repeat(200));

      const scanFn = (
        b as unknown as {
          scanWorkspace: (
            root: string,
            projectKey: string,
          ) => {
            entries: Array<{ path: string }>;
            scanned: number;
            skipped: number;
          };
        }
      ).scanWorkspace.bind(b);
      const { entries, skipped } = scanFn(tmp, 'p1');

      expect(entries.length).toBe(1);
      expect(entries[0]?.path).toBe('small.ts');
      expect(skipped).toBe(1);
    });

    it('scanner 返回相对路径而非绝对路径', () => {
      const sink = new SqliteIndexSink(new VectorIndexRepository(boot()));
      const b = new IndexBuilder({
        projectKey: 'p1',
        spec: SPEC,
        sink,
        ignore: [],
      });
      mkdirSync(join(tmp, 'sub'), { recursive: true });
      writeFileSync(join(tmp, 'sub', 'file.ts'), 'x');

      const scanFn = (
        b as unknown as {
          scanWorkspace: (
            root: string,
            projectKey: string,
          ) => {
            entries: Array<{ path: string }>;
            scanned: number;
            skipped: number;
          };
        }
      ).scanWorkspace.bind(b);
      const { entries } = scanFn(tmp, 'p1');

      expect(entries.length).toBe(1);
      const path = entries[0]?.path ?? '';
      expect(path).not.toContain(tmp); // 不应是绝对路径
      expect(path).toBe(join('sub', 'file.ts'));
    });

    it('scanner 在 workspace 不存在时返空 entries（§0.4 显式失败）', () => {
      const sink = new SqliteIndexSink(new VectorIndexRepository(boot()));
      const b = new IndexBuilder({ projectKey: 'p1', spec: SPEC, sink });
      const scanFn = (
        b as unknown as {
          scanWorkspace: (
            root: string,
            projectKey: string,
          ) => {
            entries: unknown[];
            scanned: number;
            skipped: number;
          };
        }
      ).scanWorkspace.bind(b);
      const { entries, scanned } = scanFn(join(tmp, 'does-not-exist'), 'p1');
      expect(entries.length).toBe(0);
      expect(scanned).toBe(0);
    });

    it('fullRebuild 端到端：scan → chunk → buildAll → query "登录校验" 命中 verifyCredentials', async () => {
      // 写一个真实的 workspace
      mkdirSync(join(tmp, 'src', 'auth'), { recursive: true });
      mkdirSync(join(tmp, 'node_modules', 'leftpad'), { recursive: true });
      writeFileSync(
        join(tmp, 'src', 'auth', 'login.ts'),
        'function verifyCredentials(user, password) { /* 登录校验 */ }',
      );
      writeFileSync(
        join(tmp, 'src', 'auth', 'oauth.ts'),
        'function encryptToken(token) { /* 加密令牌 */ }',
      );
      writeFileSync(join(tmp, 'node_modules', 'leftpad', 'index.js'), 'module.exports=1;');

      const db = boot();
      try {
        const repo = new VectorIndexRepository(db);
        const sink = new SqliteIndexSink(repo);
        const b = new IndexBuilder({
          projectKey: 'p1',
          spec: SPEC,
          sink,
          rateLimitPerSec: 1000,
        });

        const result = await b.fullRebuild(tmp, 'p1', embeddingAdapter);
        // 1 个文件被 skip（node_modules/leftpad/index.js 整个目录被 ignore）
        expect(result.scannedFiles).toBe(2);
        expect(result.skippedFiles).toBeGreaterThanOrEqual(1); // node_modules 目录至少 1 个 skip
        expect(result.totalFiles).toBe(2);
        expect(result.totalChunks).toBeGreaterThanOrEqual(2);
        expect(result.succeeded).toBe(result.totalChunks);
        expect(result.failed).toBe(0);
        expect(result.lastError).toBeNull();
        expect(result.scanDurationMs).toBeGreaterThanOrEqual(0);

        // 端到端：query 命中 verifyCredentials
        const svc = new QueryService({
          projectKey: 'p1',
          embedding: embeddingAdapter,
          embeddingSpec: SPEC,
          repo,
        });
        const hits = await svc.query({ query: '登录 校验', topK: 5 });
        expect(hits.length).toBeGreaterThan(0);
        expect(hits[0]?.metadata.path).toBe(join('src', 'auth', 'login.ts'));
      } finally {
        closeDb(db);
      }
    });

    it('fullRebuild 在 workspace 不存在时不抛错（§0.1 硬规则 10）', async () => {
      const db = boot();
      try {
        const repo = new VectorIndexRepository(db);
        const sink = new SqliteIndexSink(repo);
        const b = new IndexBuilder({
          projectKey: 'p1',
          spec: SPEC,
          sink,
          rateLimitPerSec: 1000,
        });
        const result = await b.fullRebuild(join(tmp, 'no-such-dir'), 'p1', embeddingAdapter);
        expect(result.totalFiles).toBe(0);
        expect(result.totalChunks).toBe(0);
        expect(result.lastError).toBeNull();
      } finally {
        closeDb(db);
      }
    });
  });
});
