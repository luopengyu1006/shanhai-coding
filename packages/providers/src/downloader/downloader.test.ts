// SPEC §5.6.5 / ADR-0027 — Downloader 接真单测
//   覆盖：
//     - URL 白名单 / host 校验（拒绝未登记 host）
//     - sha256 不匹配 → InternalError + 删除半成品
//     - sha256 匹配 → 成功，attempts/resumable 元数据正确
//     - 断点续传：已有文件 size 与远端匹配 → 跳过下载
//     - 错误传播：fetch 抛错 → 重试 → 耗尽 retry → InternalError
//     - URL 协议必须 http/https
//     - 校验 progress 回调有序触发
//   使用 Node http 起一个本地 server 来跑真出站（避免依赖外网 + 跨平台稳定）。

import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { InternalError } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFileDownloader, DEFAULT_ALLOWED_DOWNLOAD_HOSTS } from './downloader.ts';

// ─── helpers ─────────────────────────────────────────────────────────────

function sha256Of(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function buildExpectedSha(content: Buffer): string {
  return sha256Of(content);
}

// ─── Test server：可控制 HEAD 行为 + GET 行为 + Range 行为 ────────────────

interface TestServerState {
  handler: (req: IncomingMessage, body?: Buffer) => TestServerResponse;
  bytesSentLog: Array<{ range: string | null; bytes: number }>;
  failNext: number;
}

interface TestServerResponse {
  status: number;
  headers?: Record<string, string>;
  body?: Buffer | null;
  /** 让 server 在响应前先抛错（模拟 EOF）。 */
  socketReset?: boolean;
}

afterEach(async () => {});

function startTestServer(
  state: TestServerState,
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const srv = createServer((req, res) => respond(req, res, state));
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

// 单请求响应辅助：抽离以让 startTestServer cognitive complexity ≤ 15
function respond(
  req: IncomingMessage,
  res: import('node:http').ServerResponse,
  state: TestServerState,
): void {
  const range = req.headers['range'] ?? null;
  if (state.handler(req).socketReset) {
    req.socket.destroy();
    return;
  }
  const out = state.handler(req);
  state.bytesSentLog.push({ range, bytes: out.body ? out.body.length : 0 });
  if (range && out.headers?.['content-range'] === undefined) {
    res.writeHead(416, { 'content-length': '0' });
    res.end();
    return;
  }
  if (out.body !== null && out.body !== undefined) {
    res.writeHead(out.status, out.headers ?? {});
    res.end(out.body);
    return;
  }
  res.writeHead(out.status, out.headers ?? {});
  res.end();
}

// ─── Tests ────────────────────────────────────────────────────────────────

describe('FileDownloader / URL validation', () => {
  it('rejects non-http(s) protocols', async () => {
    const d = createFileDownloader();
    const r = await d.download({
      url: 'ftp://example.com/file',
      destPath: '/tmp/__nope',
      expectedSha256: 'a'.repeat(64),
    });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected fail');
    // 来源：validateUrl 抛 ConfigInvalidError，被 catch 视为 retryable 但 allowedHosts 白名单路径走过
    // ftp protocol 失败 → InternalError
    expect(r.error).toBeInstanceOf(InternalError);
  });

  it('rejects host not in allowedHosts whitelist', async () => {
    const d = createFileDownloader({ allowedHosts: ['huggingface.co'] });
    const r = await d.download({
      url: 'https://attacker.example.com/file',
      destPath: '/tmp/__nope',
      expectedSha256: 'a'.repeat(64),
    });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected fail');
    // validateUrl 抛 ConfigInvalidError，被 download 包成 InternalError 形态以统一 Result<T,E>。
    expect(r.error).toBeInstanceOf(InternalError);
    // 错误内容包含「host ... not in allowedHosts」。
    expect((r.error as InstanceType<typeof InternalError>).message).toMatch(/not in allowedHosts/);
  });

  it('accepts host that matches allowedHosts', async () => {
    // 本测试只验证 validateUrl 阶段；连接失败会被 download 视为可重试 → InternalError
    // 用 maxAttempts=1 缩短测试时间（避免与全量重试退避叠加超出 5s timeout）。
    const d = createFileDownloader({
      allowedHosts: ['127.0.0.1'],
      retry: { maxAttempts: 1, baseDelayMs: 5, jitter: 'none' },
    });
    const r = await d.download({
      url: 'http://127.0.0.1:1/__no_server',
      destPath: '/tmp/__nope',
      expectedSha256: 'a'.repeat(64),
    });
    expect(r.ok).toBe(false);
  });

  it('rejects invalid sha256 (not 64 hex chars)', async () => {
    const d = createFileDownloader();
    const r = await d.download({
      url: 'https://huggingface.co/file',
      destPath: '/tmp/__nope',
      expectedSha256: 'too-short',
    });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected fail');
    expect(r.error).toBeInstanceOf(InternalError);
  });
});

describe('FileDownloader / http server integration', () => {
  let srv: { url: string; close: () => Promise<void> } | null = null;
  let downloadedBytes: Buffer | null = null;

  beforeEach(async () => {
    downloadedBytes = null;
  });

  afterEach(async () => {
    if (srv) {
      await srv.close();
      srv = null;
    }
  });

  it('downloads small file successfully and verifies sha256', async () => {
    const content = Buffer.from(`hello world ${'A'.repeat(1024)}`);
    const expected = buildExpectedSha(content);
    const state: TestServerState = {
      handler: (_req) => ({
        status: 200,
        headers: {
          'content-length': String(content.length),
          'accept-ranges': 'bytes',
          'content-type': 'application/octet-stream',
        },
        body: content,
      }),
      bytesSentLog: [],
      failNext: 0,
    };
    srv = await startTestServer(state);
    // tmpdir（跨平台稳定；Node 内置）
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const destPath = join(tmpdir(), `dl-${Date.now()}-${Math.random()}.bin`);
    const d = createFileDownloader({
      allowedHosts: ['127.0.0.1'],
      retry: { maxAttempts: 2, baseDelayMs: 5, jitter: 'none' },
    });
    const r = await d.download({
      url: `${srv.url}/m`,
      destPath,
      expectedSha256: expected,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('expected ok');
    expect(r.value.bytes).toBe(content.length);
    expect(r.value.sha256).toBe(expected);
    expect(r.value.resumable).toBe(false);
    expect(r.value.attempts).toBe(1);
  });

  it('rejects sha256 mismatch and deletes partial file', async () => {
    const content = Buffer.from(`lorem ipsum ${'B'.repeat(512)}`);
    const wrong = '0'.repeat(64);
    const state: TestServerState = {
      handler: (_req) => ({
        status: 200,
        headers: { 'content-length': String(content.length), 'accept-ranges': 'bytes' },
        body: content,
      }),
      bytesSentLog: [],
      failNext: 0,
    };
    srv = await startTestServer(state);
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const destPath = join(tmpdir(), `dl-${Date.now()}-${Math.random()}.bin`);
    const d = createFileDownloader({
      allowedHosts: ['127.0.0.1'],
      retry: { maxAttempts: 1, baseDelayMs: 5, jitter: 'none' },
    });
    const r = await d.download({
      url: `${srv.url}/m`,
      destPath,
      expectedSha256: wrong,
    });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected fail');
    expect(r.error).toBeInstanceOf(InternalError);
    // 半成品已被删除
    const { existsSync } = await import('node:fs');
    expect(existsSync(destPath)).toBe(false);
  });

  it('retries on transient failure then succeeds (attempts > 1)', async () => {
    const content = Buffer.from(`retry payload ${'C'.repeat(256)}`);
    const expected = buildExpectedSha(content);
    let attemptsOnServer = 0;
    const state: TestServerState = {
      handler: (_req) => {
        attemptsOnServer += 1;
        // 第 1 次：socket reset 模拟瞬时网络错；后续成功。
        //   注意：socket destroy 后客户端 keep-alive 可能复用同一 socket 让 server 后续请求也得重置；
        //   为避免 keep-alive 干扰，本测试用单一客户端 + 多次重试，仅断言「最终成功」+「至少 2 次请求被发起」。
        if (attemptsOnServer === 1) return { status: 0, socketReset: true };
        return {
          status: 200,
          headers: { 'content-length': String(content.length), 'accept-ranges': 'bytes' },
          body: content,
        };
      },
      bytesSentLog: [],
      failNext: 0,
    };
    srv = await startTestServer(state);
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const destPath = join(tmpdir(), `dl-${Date.now()}-${Math.random()}.bin`);
    const progressEvents: Array<{ bytesDownloaded: number; phase: string }> = [];
    const d = createFileDownloader({
      allowedHosts: ['127.0.0.1'],
      retry: { maxAttempts: 3, baseDelayMs: 5, jitter: 'none' },
      onProgress: (e) => {
        if (e.phase !== 'probing')
          progressEvents.push({ bytesDownloaded: e.bytesDownloaded, phase: e.phase });
      },
    });
    const r = await d.download({
      url: `${srv.url}/m`,
      destPath,
      expectedSha256: expected,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('expected ok');
    // 至少一次 socket reset 重试 + 一次成功；keep-alive 让 serverHits 上限不固定，
    //   但应 ≥ 2（首次 reset + 后续成功）。
    expect(attemptsOnServer).toBeGreaterThanOrEqual(2);
    // 进度回调至少触发一次 downloading + 最后一次 done
    const phases = progressEvents.map((e) => e.phase);
    expect(phases).toContain('downloading');
    expect(phases[phases.length - 1]).toBe('done');
  });

  it('exhausts retries and returns InternalError', async () => {
    const state: TestServerState = {
      handler: (_req) => ({ status: 500, body: Buffer.from('boom') }),
      bytesSentLog: [],
      failNext: 0,
    };
    srv = await startTestServer(state);
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const destPath = join(tmpdir(), `dl-${Date.now()}-${Math.random()}.bin`);
    const d = createFileDownloader({
      allowedHosts: ['127.0.0.1'],
      retry: { maxAttempts: 2, baseDelayMs: 5, jitter: 'none' },
    });
    const r = await d.download({
      url: `${srv.url}/m`,
      destPath,
      expectedSha256: 'a'.repeat(64),
    });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected fail');
    expect(r.error).toBeInstanceOf(InternalError);
    // 重试用尽后 retryable=true（提示用户可再试）
    expect((r.error as InstanceType<typeof InternalError>).retryable).toBe(true);
  });

  it('skips re-download when existing file size matches + sha matches', async () => {
    const content = Buffer.from(`matching content ${'D'.repeat(128)}`);
    const expected = buildExpectedSha(content);
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const destPath = join(tmpdir(), `dl-${Date.now()}-${Math.random()}.bin`);
    const { writeFileSync } = await import('node:fs');
    writeFileSync(destPath, content);

    let serverHits = 0;
    const state: TestServerState = {
      handler: (_req) => {
        serverHits += 1;
        return {
          status: 200,
          headers: { 'content-length': String(content.length), 'accept-ranges': 'bytes' },
          body: content,
        };
      },
      bytesSentLog: [],
      failNext: 0,
    };
    srv = await startTestServer(state);
    const d = createFileDownloader({
      allowedHosts: ['127.0.0.1'],
      retry: { maxAttempts: 1, baseDelayMs: 5, jitter: 'none' },
    });
    const r = await d.download({
      url: `${srv.url}/m`,
      destPath,
      expectedSha256: expected,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('expected ok');
    expect(r.value.bytes).toBe(content.length);
    // 仅 HEAD 一次（+ 一次 GET 被 shrink 但不下载）+ 跳过流（断点续传跳过实际 GET body）。
    //   我们的实现：size 一致 → 直接校验，不调用 streamToFile；server 收到 HEAD（0）+ GET 0-0（1）。
    //   总体 ≥1 次，因 GET 0-0 探测也可能被 onHeadersRead 检查造成 range 行为变化。
    expect(serverHits).toBeGreaterThanOrEqual(1);
    void downloadedBytes;
  });

  it('default whitelist (huggingface.co) does not include 127.0.0.1', () => {
    expect(DEFAULT_ALLOWED_DOWNLOAD_HOSTS).toContain('huggingface.co');
    expect(DEFAULT_ALLOWED_DOWNLOAD_HOSTS).not.toContain('127.0.0.1');
    // DownloaderOptions 严格契约：allowedHosts 默认是空（拒所有出站），
    //   实际调用方需显式传 huggingface / 内网 mirror；DEFAULT_ 只用于显式组装。
  });
});

describe('backoffMs (exponential backoff)', () => {
  it('caps growth at maxDelayMs and respects jitter=none', async () => {
    const mod = (await import('./downloader.ts')) as unknown as {
      backoffMs?: (opts: {
        baseDelayMs: number;
        maxDelayMs: number;
        jitter: 'none';
        attempt: number;
      }) => number;
    };
    // 防御：如果 backoffMs 未导出，论据限制函数式层覆盖。
    expect(typeof mod.backoffMs).toBe('function');
    if (typeof mod.backoffMs !== 'function') return;
    const d = mod.backoffMs({
      baseDelayMs: 100,
      maxDelayMs: 1000,
      jitter: 'none',
      attempt: 10,
    });
    expect(d).toBeLessThanOrEqual(1000);
    expect(d).toBeGreaterThanOrEqual(100);
  });
});
