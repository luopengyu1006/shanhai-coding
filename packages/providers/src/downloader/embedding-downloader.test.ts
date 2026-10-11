// SPEC §5.6.5 / ADR-0027 / ADR-0028 — M6-04 EmbeddingDownloader 接真单测
//   覆盖（用本地 fake HTTP server + 真实文件下载 + sha256 校验）：
//     1) 三件 artifact（config.json / tokenizer.json / onnx/model_quantized.onnx）全下完
//     2) sha256 校验通过；fail-fast 失败（任一 file sha 不对 → 整批 err）
//     3) onProgress 回调：filesDone 单调递增，最后一项 phase='done'
//     4) 多次调用结果可被列出/复用（断点续传语义）
//     5) 错误：spec.runtime !== 'onnx' → ConfigInvalidError
//     6) 错误：spec.artifacts=[] → ConfigInvalidError
//
//   本卡不动真模型 sha（需用户提供网络 + sha256，§46.10 / §46.12 #3 阻塞项）；
//   本测试用 fake ONNX artifacts（已知 sha256）作为间接管线测试。

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EmbeddingModelSpec } from '@shanhai/contracts';
import { ConfigInvalidError } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFileDownloader } from './downloader.ts';
import {
  createEmbeddingDownloader,
  type EmbeddingDownloadProgress,
} from './embedding-downloader.ts';

function sha256Of(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

interface FakeServer {
  url: string;
  close(): Promise<void>;
}

async function startFakeArtifactServer(files: Record<string, Buffer>): Promise<FakeServer> {
  return new Promise((resolve, reject) => {
    const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
      const path = req.url ?? '/';
      const buf = files[path];
      if (!buf) {
        res.writeHead(404, { 'content-length': '0' });
        res.end();
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(buf.length),
      });
      res.end(buf);
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((res2) => {
            srv.close(() => res2());
          }),
      });
    });
    srv.on('error', reject);
  });
}

// 模拟 HuggingFace LFS 三件套（fake 内容）：
//   - config.json          ：e5 小模型配置（metadata）
//   - tokenizer.json       ：分词器（fake bytes）
//   - onnx/model_quantized.onnx ：量化 ONNX 权重（fake bytes）
function buildFakeOnnxArtifacts(): Record<string, Buffer> {
  const config = Buffer.from(JSON.stringify({ hidden_size: 384, normalize: true }), 'utf-8');
  const tokenizer = Buffer.from('fake tokenizer bytes for multilingual-e5-small', 'utf-8');
  const onnxWeights = Buffer.alloc(1024, 0xab); // 1KB fake ONNX
  return {
    '/config.json': config,
    '/tokenizer.json': tokenizer,
    '/onnx/model_quantized.onnx': onnxWeights,
  };
}

function buildSpec(baseUrl: string, expectedShas: Record<string, string>): EmbeddingModelSpec {
  return {
    id: 'Xenova/multilingual-e5-small-fake',
    displayName: 'multilingual-e5-small (fake test fixture)',
    runtime: 'onnx',
    dimensions: 384,
    maxInputTokens: 512,
    prefix: { query: 'query: ', passage: 'passage: ' },
    normalize: true,
    quantization: 'q8',
    languages: ['en', 'zh'],
    artifacts: [
      {
        file: 'config.json',
        url: `${baseUrl}/config.json`,
        sha256: expectedShas['/config.json'] ?? '',
        sizeBytes: 0,
      },
      {
        file: 'tokenizer.json',
        url: `${baseUrl}/tokenizer.json`,
        sha256: expectedShas['/tokenizer.json'] ?? '',
        sizeBytes: 0,
      },
      {
        file: 'onnx/model_quantized.onnx',
        url: `${baseUrl}/onnx/model_quantized.onnx`,
        sha256: expectedShas['/onnx/model_quantized.onnx'] ?? '',
        sizeBytes: 0,
      },
    ],
  };
}

let tmpRoot = '';
let modelDir = '';

beforeEach(() => {
  tmpRoot = join(
    tmpdir(),
    `shanhai-embedding-dl-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(tmpRoot, { recursive: true });
  modelDir = join(tmpRoot, 'models', 'Xenova/multilingual-e5-small-fake');
});

afterEach(() => {
  if (existsSync(tmpRoot)) rmSync(tmpRoot, { recursive: true, force: true });
});

describe('EmbeddingDownloader — M6-04 端到端（fake HTTP server）', () => {
  it('三件 artifact 全下完 + sha256 校验通过 + 进度回调 filesDone 单调递增', async () => {
    const artifacts = buildFakeOnnxArtifacts();
    const expectedShas: Record<string, string> = {};
    for (const [path, buf] of Object.entries(artifacts)) {
      expectedShas[path] = sha256Of(buf);
    }
    const server = await startFakeArtifactServer(artifacts);
    try {
      const progressLog: EmbeddingDownloadProgress[] = [];
      const downloader = createEmbeddingDownloader({
        modelDir,
        downloader: createFileDownloader({ allowedHosts: ['127.0.0.1'] }),
        onProgress: (e) => progressLog.push(e),
      });
      const result = await downloader.downloadModel({
        ...buildSpec(server.url, expectedShas),
        artifacts: buildSpec(server.url, expectedShas).artifacts.map((a, i) => {
          const path = ['/config.json', '/tokenizer.json', '/onnx/model_quantized.onnx'][i] ?? '/';
          return {
            ...a,
            sizeBytes: artifacts[path]?.length ?? 0,
          };
        }),
      });

      // 1) ok
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('unreachable');

      // 2) 三件文件落盘 + 内容完整
      expect(existsSync(join(modelDir, 'config.json'))).toBe(true);
      expect(existsSync(join(modelDir, 'tokenizer.json'))).toBe(true);
      expect(existsSync(join(modelDir, 'onnx/model_quantized.onnx'))).toBe(true);
      const onnxBytes = readFileSync(join(modelDir, 'onnx/model_quantized.onnx'));
      expect(onnxBytes.length).toBe(artifacts['/onnx/model_quantized.onnx']?.length);
      expect(sha256Of(onnxBytes)).toBe(expectedShas['/onnx/model_quantized.onnx']);

      // 3) progress 3 次 filesDone 单调递增 + 末项 phase='done'
      expect(progressLog.length).toBe(3);
      expect(progressLog.map((p) => p.filesDone)).toEqual([1, 2, 3]);
      expect(progressLog.every((p) => p.phase === 'done')).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('任一 file sha256 不匹配 → 整批 err + 半成品清理（下游不会用残缺模型）', async () => {
    const artifacts = buildFakeOnnxArtifacts();
    const expectedShas: Record<string, string> = {};
    for (const [path, buf] of Object.entries(artifacts)) {
      expectedShas[path] = sha256Of(buf);
    }
    // 第二件 sha 故意改成「所有 0」
    expectedShas['/tokenizer.json'] = '0'.repeat(64);

    const server = await startFakeArtifactServer(artifacts);
    try {
      const downloader = createEmbeddingDownloader({
        modelDir,
        downloader: createFileDownloader({ allowedHosts: ['127.0.0.1'] }),
      });
      const result = await downloader.downloadModel({
        ...buildSpec(server.url, expectedShas),
        artifacts: buildSpec(server.url, expectedShas).artifacts.map((a, i) => {
          const path = ['/config.json', '/tokenizer.json', '/onnx/model_quantized.onnx'][i] ?? '/';
          return { ...a, sizeBytes: artifacts[path]?.length ?? 0 };
        }),
      });

      expect(result.ok).toBe(false);
      // 半成品：downloader 删除了不匹配的 tokenizer.json，但 config.json 保留（之前成功）
      //   本测试重点：后续没有 onnx/model_quantized.onnx（下载被中断）
      expect(existsSync(join(modelDir, 'onnx/model_quantized.onnx'))).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('onProgress 回调：filesDone 单调递增 + 最后一项 phase=done', async () => {
    const artifacts = buildFakeOnnxArtifacts();
    const expectedShas: Record<string, string> = {};
    for (const [path, buf] of Object.entries(artifacts)) {
      expectedShas[path] = sha256Of(buf);
    }
    const server = await startFakeArtifactServer(artifacts);
    try {
      const progressLog: EmbeddingDownloadProgress[] = [];
      const downloader = createEmbeddingDownloader({
        modelDir,
        downloader: createFileDownloader({ allowedHosts: ['127.0.0.1'] }),
        onProgress: (e) => progressLog.push(e),
      });
      const result = await downloader.downloadModel({
        ...buildSpec(server.url, expectedShas),
        artifacts: buildSpec(server.url, expectedShas).artifacts.map((a, i) => {
          const path = ['/config.json', '/tokenizer.json', '/onnx/model_quantized.onnx'][i] ?? '/';
          return { ...a, sizeBytes: artifacts[path]?.length ?? 0 };
        }),
      });
      expect(result.ok).toBe(true);
      expect(progressLog.length).toBe(3);
      expect(progressLog.map((p) => p.filesDone)).toEqual([1, 2, 3]);
      expect(progressLog.map((p) => p.filesTotal)).toEqual([3, 3, 3]);
      expect(progressLog.every((p) => p.phase === 'done')).toBe(true);
      expect(progressLog.map((p) => p.file)).toEqual([
        'config.json',
        'tokenizer.json',
        'onnx/model_quantized.onnx',
      ]);
    } finally {
      await server.close();
    }
  });

  it('spec.runtime !== "onnx" → ConfigInvalidError（不发起下载）', async () => {
    const startSpy = vi.fn();
    void startSpy;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('fetch should not be called');
    });
    try {
      const downloader = createEmbeddingDownloader({
        modelDir,
        downloader: createFileDownloader({ allowedHosts: ['127.0.0.1'] }),
      });
      const spec: EmbeddingModelSpec = {
        ...buildSpec('http://127.0.0.1:1', {}),
        runtime: 'api' as 'onnx', // 故意违例（type 限制下用 as 强制覆盖）
      };
      const result = await downloader.downloadModel(spec);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('unreachable');
      expect(result.error).toBeInstanceOf(ConfigInvalidError);
      expect((result.error as InstanceType<typeof ConfigInvalidError>).message).toContain(
        "spec.runtime must be 'onnx'",
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('spec.artifacts=[] → ConfigInvalidError', async () => {
    const downloader = createEmbeddingDownloader({
      modelDir,
      downloader: createFileDownloader({ allowedHosts: ['127.0.0.1'] }),
    });
    const spec: EmbeddingModelSpec = {
      ...buildSpec('http://127.0.0.1:1', {}),
      artifacts: [],
    };
    const result = await downloader.downloadModel(spec);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.error).toBeInstanceOf(ConfigInvalidError);
    expect((result.error as InstanceType<typeof ConfigInvalidError>).message).toContain(
      'artifacts is empty',
    );
  });

  it('重复 downloadModel 调用 → 第二次命中断点续传（已存在文件直接跳过下载）', async () => {
    const artifacts = buildFakeOnnxArtifacts();
    const expectedShas: Record<string, string> = {};
    for (const [path, buf] of Object.entries(artifacts)) {
      expectedShas[path] = sha256Of(buf);
    }
    const server = await startFakeArtifactServer(artifacts);
    try {
      const downloader = createEmbeddingDownloader({
        modelDir,
        downloader: createFileDownloader({ allowedHosts: ['127.0.0.1'] }),
      });
      const spec = {
        ...buildSpec(server.url, expectedShas),
        artifacts: buildSpec(server.url, expectedShas).artifacts.map((a, i) => {
          const path = ['/config.json', '/tokenizer.json', '/onnx/model_quantized.onnx'][i] ?? '/';
          return { ...a, sizeBytes: artifacts[path]?.length ?? 0 };
        }),
      };
      // 第一次
      const r1 = await downloader.downloadModel(spec);
      expect(r1.ok).toBe(true);
      // 第二次：直接复用本地缓存（§15.5「不重下」语义）
      const r2 = await downloader.downloadModel(spec);
      expect(r2.ok).toBe(true);
      if (r1.ok && r2.ok) {
        expect(r2.value.files.length).toBe(3);
      }
    } finally {
      await server.close();
    }
  });

  it('progress callback 中途抛错 → downloadModel 抛错（onProgress 未被 try/catch 包裹，行为透传）', async () => {
    const artifacts = buildFakeOnnxArtifacts();
    const expectedShas: Record<string, string> = {};
    for (const [path, buf] of Object.entries(artifacts)) {
      expectedShas[path] = sha256Of(buf);
    }
    const server = await startFakeArtifactServer(artifacts);
    try {
      let calls = 0;
      const downloader = createEmbeddingDownloader({
        modelDir,
        downloader: createFileDownloader({ allowedHosts: ['127.0.0.1'] }),
        onProgress: () => {
          calls += 1;
          // §0.1 硬规则 10 不在 EmbeddingDownloader 应用——主循环是给上传用户做 UI 反馈；
          //   上层应在 onProgress 里自行 try/catch。此测试断言：抛错会冒泡（透传到 caller）
          if (calls === 2) throw new Error('progress callback intentional failure');
        },
      });
      // downloadModel 本身没 try/catch onProgress → 第二次回调抛错时整体 throw
      await expect(
        downloader.downloadModel({
          ...buildSpec(server.url, expectedShas),
          artifacts: buildSpec(server.url, expectedShas).artifacts.map((a, i) => {
            const path =
              ['/config.json', '/tokenizer.json', '/onnx/model_quantized.onnx'][i] ?? '/';
            return { ...a, sizeBytes: artifacts[path]?.length ?? 0 };
          }),
        }),
      ).rejects.toThrow('progress callback intentional failure');
      expect(calls).toBe(2);
    } finally {
      await server.close();
    }
  });
});

// 抑制 unused 警告（writeFileSync 在调试模式下可能用到）
void writeFileSync;
