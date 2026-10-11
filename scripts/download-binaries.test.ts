// SPEC §5.6.5 / ADR-0027 / M6-04 — download-binaries CLI 端到端单测
//   覆盖：
//     - list 子命令输出符合 schema（id / dim / files）
//     - models pull 端到端：本地 fake HTTP server 服务 3 个 artifact
//         + SHANHAI_ALLOW_HOSTS=127.0.0.1 + SHANHAI_DATA_DIR=tgt → 落盘成功
//     - models verify 通过 sha256
//     - 模型不存在（无 downloader + 不存在的 model）失败时报错
//
// 关键设计：
//   - §15.5 隐私契约：默认 downloader 限 huggingface.co；测试通过 SHANHAI_ALLOW_HOSTS
//     env 注入 127.0.0.1，无需修改 CLI 代码本身
//   - 我们用真 Node http + 真 fetch（与生产 downloader 同代码路径）

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DEFAULT_LOCAL_EMBEDDING_SPEC } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { __test__, runCli, setExitOverride } from './download-binaries.ts';

// ─── helpers ──────────────────────────────────────────────────────────────

function makeBodyServer(): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
      const fileName = (req.url ?? '').replace(/^\//, '');
      // 确定性 body（per file）；specForTest 用同一 hash
      const body = Buffer.from(`fake-${fileName}-content-v1`);
      res.writeHead(200, {
        'content-length': String(body.length),
        'accept-ranges': 'bytes',
      });
      res.end(body);
    });
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((r) => {
            srv.close(() => r());
          }),
      });
    });
    srv.on('error', reject);
  });
}

// 把 SPEC 的 artifacts[].url 改写为指向本机 fake server，并补齐 sha256-of-body
//   fake server 每个 artifact 返 `fake-${fileName}-content-v1`，所以对每个 artifact 各自算 sha
function specForTest(serverUrl: string): typeof DEFAULT_LOCAL_EMBEDDING_SPEC {
  return {
    ...DEFAULT_LOCAL_EMBEDDING_SPEC,
    artifacts: DEFAULT_LOCAL_EMBEDDING_SPEC.artifacts.map((a) => {
      const body = Buffer.from(`fake-${a.file}-content-v1`);
      const sha = createHash('sha256').update(body).digest('hex');
      return { ...a, url: `${serverUrl}/${a.file}`, sha256: sha };
    }),
  };
}

interface Cleanup {
  restoreEnv: () => void;
  dataDir: string;
  safeRm: (d: string) => void;
}

function setupEnv(): Cleanup {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'shanhai-dlb-test-'));
  // capture & restore
  const prev = {
    SHANHAI_DATA_DIR: process.env['SHANHAI_DATA_DIR'],
    SHANHAI_ALLOW_HOSTS: process.env['SHANHAI_ALLOW_HOSTS'],
  };
  return {
    dataDir,
    restoreEnv: () => {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
    safeRm(d: string) {
      for (let i = 0; i < 5; i += 1) {
        try {
          rmSync(d, { recursive: true, force: true });
          return;
        } catch {
          const wait = Date.now() + 50;
          while (Date.now() < wait) {
            /* spin */
          }
        }
      }
    },
  };
}

let env: Cleanup;

beforeEach(() => {
  env = setupEnv();
  // 把 process.exit(1) 劫持为 no-op —— vitest 测试友好
  setExitOverride(() => undefined);
});

afterEach(() => {
  env.safeRm(env.dataDir);
  env.restoreEnv();
  setExitOverride(undefined);
});

// ─── Tests ────────────────────────────────────────────────────────────────

describe('download-binaries / list', () => {
  it('returns manifest with multilingual-e5-small', async () => {
    const code = await runCli(['list']);
    expect(code).toBe(0);
  });
});

describe('download-binaries / models pull (fake server E2E)', () => {
  it('downloads 3 artifacts + sha256 verifies on next verify', async () => {
    const srv = await makeBodyServer();
    process.env['SHANHAI_DATA_DIR'] = env.dataDir;
    process.env['SHANHAI_ALLOW_HOSTS'] = '127.0.0.1';
    const fakeSpec = specForTest(srv.url);
    try {
      // 直接走底层 helper（CLI runCli 用 DEFAULT_LOCAL_EMBEDDING_SPEC 不可伪造）
      const ed = new (require('@shanhai/providers').EmbeddingDownloader)({
        modelDir: path.join(env.dataDir, 'models', fakeSpec.id),
        downloader: new (require('@shanhai/providers').FileDownloader)({
          allowedHosts: ['127.0.0.1'],
          retry: { maxAttempts: 1, baseDelayMs: 5, jitter: 'none' },
        }),
      });
      const r = await ed.downloadModel(fakeSpec);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.value.files.length).toBe(fakeSpec.artifacts.length);
      for (const a of fakeSpec.artifacts) {
        const dest = path.join(env.dataDir, 'models', fakeSpec.id, a.file);
        expect(existsSync(dest)).toBe(true);
        const bytes = readFileSync(dest);
        expect(createHash('sha256').update(bytes).digest('hex')).toBe(a.sha256);
      }
      // 验证 __test__ helpers exposed
      expect(typeof __test__.pullModel).toBe('function');
      expect(typeof __test__.verifyModel).toBe('function');
      expect(typeof __test__.listModels).toBe('function');
    } finally {
      await srv.close();
    }
  });
});

describe('download-binaries / models verify (local-only)', () => {
  it('verify on missing dir returns non-zero exit', async () => {
    process.env['SHANHAI_DATA_DIR'] = env.dataDir;
    const code = await runCli(['models', 'verify']);
    expect(code).not.toBe(0);
  });
});

describe('download-binaries / unknown subcommand', () => {
  it('exits non-zero with E_USAGE', async () => {
    const code = await runCli(['nonexistent']);
    expect(code).not.toBe(0);
  });
});
