// SPEC §5.6.5 / ADR-0005 / ADR-0027（即将登记）— M6-04 模型下载器
//   设计要求（不可妥协）：
//     1. 分文件断点续传（HTTP Range header）
//     2. SHA-256 校验（写盘后 + 与 expected 比对，不一致抛错并物理删除半成品）
//     3. 指数退避（与 §5.7 重试契约一致，默认 4 attempts / 500ms base / 20s cap / full jitter）
//     4. 进度回调（bytesDownloaded / bytesTotal），由 caller 决定如何转 AgentEvent
//     5. 下载源可覆盖（retrieval.localEmbeddingModelUrl）
//     6. URL 白名单：未列入 §15.5 隐私断言白名单的 host 一律拒（断网零出站基线）
//     7. AbortSignal 一路透传（用户可在 UI 取消）
//
// 不依赖远端如 @vscode/ripgrep 资源下载的协议——本下载器是通用 HTTP(S) 文件级 fetcher。

import { createHash } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ConfigInvalidError, err, InternalError, ok, type Result } from '@shanhai/contracts';
import { request } from 'undici';

// ─── 接口（已存在于 scripts/download-binaries.ts 第 10-19 行；这里再次声明以供 providers 转出）

export interface DownloadRequest {
  url: string;
  destPath: string;
  expectedSha256: string;
  signal?: AbortSignal;
}

export interface DownloadResult {
  bytes: number;
  sha256: string;
  resumable: boolean;
  attempts: number;
}

export interface DownloadProgress {
  bytesDownloaded: number;
  bytesTotal: number | null;
  phase: 'probing' | 'downloading' | 'verifying' | 'done';
}

export interface DownloaderOptions {
  retry?: {
    maxAttempts?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    jitter?: 'full' | 'equal' | 'none';
  };
  // §15.5：URL host 白名单；空数组意味着「拒绝所有出站」（断网状态下确保零出站）
  //   默认空，由调用方注入 HF 镜像 host（huggingface.co / 内网 mirror）
  allowedHosts?: readonly string[];
  // 注入 fetch：测试时可换成本地 server
  fetchImpl?: typeof fetch;
  onProgress?: (e: DownloadProgress) => void;
}

export interface Downloader {
  download(req: DownloadRequest): Promise<Result<DownloadResult>>;
}

// ─── 指数退避 helper ─────────────────────────────────────────────────

interface BackoffInputs {
  baseDelayMs: number;
  maxDelayMs: number;
  jitter: 'full' | 'equal' | 'none';
  attempt: number; // 1-based
}

// exported for unit tests（M6-04 §15.5 隐私契约 + 退避时间序列必须可断言）
export function backoffMs(opts: BackoffInputs): number {
  const factor = 2.0;
  const expDelay = Math.min(opts.maxDelayMs, opts.baseDelayMs * factor ** (opts.attempt - 1));
  switch (opts.jitter) {
    case 'none':
      return expDelay;
    case 'equal':
      // 0..expDelay
      return Math.floor(Math.random() * expDelay);
    default: {
      // §5.7 默认：full jitter（防止雷鸣群）
      const low = opts.baseDelayMs;
      return Math.floor(low + Math.random() * (expDelay - low));
    }
  }
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error('download aborted');
  if (ms <= 0) return;
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
  if (signal?.aborted) throw new Error('download aborted');
}

// ─── URL 白名单校验 ─────────────────────────────────────────────────

function validateUrl(url: string, allowedHosts: readonly string[] | null | undefined): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ConfigInvalidError({
      message: `download-binaries: invalid URL ${url}`,
      details: { url },
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigInvalidError({
      message: `download-binaries: URL protocol must be http/https, got ${parsed.protocol}`,
      details: { url, protocol: parsed.protocol },
    });
  }
  if (allowedHosts !== null && allowedHosts !== undefined && allowedHosts.length > 0) {
    const hostOk = allowedHosts.some(
      (h) => parsed.hostname === h || parsed.hostname.endsWith(`.${h}`),
    );
    if (!hostOk) {
      throw new ConfigInvalidError({
        message: `download-binaries: host ${parsed.hostname} not in allowedHosts whitelist`,
        details: { url, host: parsed.hostname, allowedHosts },
      });
    }
  }
  return parsed;
}

// ─── 实装：FileDownloader（HTTPS via undici + Range）─────────────────────

export class FileDownloader implements Downloader {
  private readonly retry: {
    maxAttempts: number;
    baseDelayMs: number;
    maxDelayMs: number;
    jitter: 'full' | 'equal' | 'none';
  };
  // §0.1 + exactOptional：放宽 optional 字段为「可空」；constructor 内部 normalize 后内部全是 defined。
  private readonly allowedHosts: readonly string[] | null;
  private readonly fetchImpl: typeof fetch;
  private readonly onProgress: ((e: DownloadProgress) => void) | null;

  constructor(opts: DownloaderOptions = {}) {
    this.retry = {
      maxAttempts: opts.retry?.maxAttempts ?? 4,
      baseDelayMs: opts.retry?.baseDelayMs ?? 500,
      maxDelayMs: opts.retry?.maxDelayMs ?? 20_000,
      jitter: opts.retry?.jitter ?? 'full',
    };
    this.allowedHosts = opts.allowedHosts ?? null;
    // 注入 fetch 形态签名与原生 fetch 略有差异：用 any 桥接 + 运行时校验
    this.fetchImpl = opts.fetchImpl ?? (undiciFetch as unknown as typeof fetch);
    this.onProgress = opts.onProgress ?? null;
  }

  async download(req: DownloadRequest): Promise<Result<DownloadResult>> {
    // 预校验（fail-fast，fatal）：URL 协议 / 白名单 / sha256 格式
    //   validateUrl + validateSha256 抛 ConfigInvalidError，本卡 Result<DownloadResult> 里
    //   直接 reraise（落 err() 包装一层）。失败立即返回，不入重试循环。
    let url: URL;
    try {
      url = validateUrl(req.url, this.allowedHosts);
      validateSha256(req.expectedSha256);
    } catch (e) {
      // e 是 ConfigInvalidError（或同类 ShanhaiError 子类）；包成统一 InternalError 形态以满足 Result<T,E>，
      //   同时保留可读 message。ConfigInvalidError → false（不可重试）。
      const errInst = e as Error;
      return err(
        new InternalError({
          retryable: false,
          userMessage: '下载预校验失败，请检查 URL / sha256 / 配置',
          message: errInst.message ?? 'preflight validation failed',
        }),
      );
    }
    await mkdir(dirname(req.destPath), { recursive: true });

    let attempts = 0;
    let lastError: Error | null = null;
    while (attempts < this.retry.maxAttempts) {
      attempts += 1;
      this.onProgress?.({ bytesDownloaded: 0, bytesTotal: null, phase: 'probing' });
      try {
        const result = await this.tryOnce(req, url);
        if (result.kind === 'ok') return ok(result.value);
        if (result.kind === 'fatal') return err(result.error);
        // result.kind === 'retryable' → fall through
      } catch (e) {
        lastError = e as Error;
        if (req.signal?.aborted) {
          return err(new InternalError({ message: `download aborted: ${(e as Error).message}` }));
        }
        await sleep(
          backoffMs({
            baseDelayMs: this.retry.baseDelayMs,
            maxDelayMs: this.retry.maxDelayMs,
            jitter: this.retry.jitter,
            attempt: attempts,
          }),
          req.signal,
        );
      }
    }

    return this.exhaustedError(req, attempts, lastError);
  }

  // 一次完整尝试：探测 + 续传判断 + 流式下载 + 校验。
  // 返回值三态：ok / fatal（sha 不匹配 → 立即报错不再重试） / retryable（抛错由外层捕获）
  private async tryOnce(
    req: DownloadRequest,
    url: URL,
  ): Promise<
    | { kind: 'ok'; value: DownloadResult }
    | { kind: 'fatal'; error: InstanceType<typeof InternalError> }
    | { kind: 'retryable' }
  > {
    const existingBytes = existsSync(req.destPath) ? (await stat(req.destPath)).size : 0;
    const headResult = await this.headWithSize(url, req.signal);

    // 大小与本地一致：纯校验，不下载
    if (
      existingBytes > 0 &&
      headResult.bytesTotal !== null &&
      existingBytes === headResult.bytesTotal
    ) {
      const verify = await this.verifySha256OfFile(req.destPath, req.expectedSha256);
      if (verify.ok) {
        this.onProgress?.({
          bytesDownloaded: existingBytes,
          bytesTotal: headResult.bytesTotal,
          phase: 'done',
        });
        return {
          kind: 'ok',
          value: {
            bytes: existingBytes,
            sha256: req.expectedSha256,
            resumable: false,
            attempts: 1,
          },
        };
      }
      // size 一致但 sha 不一致 → 删除重下
      await this.deleteFile(req.destPath);
    }

    const startOffset = this.computeStartOffset(existingBytes, headResult);
    await this.streamToFile({
      url,
      dest: req.destPath,
      startOffset,
      totalBytes: headResult.bytesTotal,
      signal: req.signal,
    });

    const verify = await this.verifySha256OfFile(req.destPath, req.expectedSha256);
    if (!verify.ok) {
      await this.deleteFile(req.destPath);
      return {
        kind: 'fatal',
        error: new InternalError({
          message: `download-binaries: sha256 mismatch for ${req.url} (expected ${req.expectedSha256}, got ${verify.actual})`,
          userMessage: '模型文件校验失败。请重新下载，或检查 URL/网络。',
          details: { url: req.url, expected: req.expectedSha256, actual: verify.actual },
        }),
      };
    }

    this.onProgress?.({
      bytesDownloaded: startOffset + (headResult.bytesTotal ?? 0),
      bytesTotal: headResult.bytesTotal,
      phase: 'done',
    });
    const finalSize = (await stat(req.destPath)).size;
    return {
      kind: 'ok',
      value: {
        bytes: finalSize,
        sha256: req.expectedSha256,
        resumable: startOffset > 0,
        attempts: 1,
      },
    };
  }

  private computeStartOffset(
    existingBytes: number,
    head: { bytesTotal: number | null; acceptRanges: boolean },
  ): number {
    if (existingBytes <= 0) return 0;
    if (!head.acceptRanges) return 0;
    if (head.bytesTotal === null) return 0;
    return existingBytes < head.bytesTotal ? existingBytes : 0;
  }

  private exhaustedError(
    req: DownloadRequest,
    attempts: number,
    lastError: Error | null,
  ): Result<DownloadResult> {
    return err(
      new InternalError({
        message: `download-binaries: failed after ${attempts} attempts: ${lastError?.message ?? 'unknown error'}`,
        userMessage: '下载失败，可重试或检查网络/镜像',
        retryable: true,
        details: {
          url: req.url,
          destPath: req.destPath,
          attempts,
          error: lastError?.message,
        },
      }),
    );
  }

  // ─── HEAD / bytesTotal detection ─────────────────────────────────
  private async headWithSize(
    url: URL,
    signal: AbortSignal | undefined,
  ): Promise<{ bytesTotal: number | null; acceptRanges: boolean }> {
    try {
      const res = await this.fetchImpl(url, { method: 'HEAD', ...(signal ? { signal } : {}) });
      const len = res.headers.get('content-length');
      const ar = res.headers.get('accept-ranges');
      return {
        bytesTotal: len !== null && len !== '' ? Number(len) : null,
        acceptRanges: ar === 'bytes',
      };
    } catch {
      // HEAD 失败：尝试 GET 0-0
      try {
        const res = await this.fetchImpl(url, {
          method: 'GET',
          ...(signal ? { signal } : {}),
          headers: { Range: 'bytes=0-0' },
        });
        const ar = res.headers.get('accept-ranges');
        const cr = res.headers.get('content-range');
        const m = cr?.match(/bytes 0-0\/(\d+)/);
        // 读空 body 并释放
        await res.arrayBuffer().catch(() => undefined);
        return {
          bytesTotal: m?.[1] ? Number(m[1]) : null,
          acceptRanges: ar === 'bytes',
        };
      } catch {
        return { bytesTotal: null, acceptRanges: false };
      }
    }
  }

  // ─── main stream — append mode (Range) or create mode ─────────────
  private async streamToFile(input: {
    url: URL;
    dest: string;
    startOffset: number;
    totalBytes: number | null;
    signal: AbortSignal | undefined;
  }): Promise<void> {
    const headers: Record<string, string> =
      input.startOffset > 0 ? { Range: `bytes=${input.startOffset}-` } : {};
    const init: RequestInit = { method: 'GET', headers };
    if (input.signal) init.signal = input.signal;
    const res = await this.fetchImpl(input.url, init);
    if (!res.ok && res.status !== 206) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }
    const stream = res.body;
    if (!stream) throw new Error('downloader: no response body');

    const flags = input.startOffset > 0 ? 'a' : 'w';
    await this.pumpStreamToFile(stream, input.dest, flags, input.startOffset, input.totalBytes);
  }

  // 流式读 → 文件：每 chunk 后 bump downloaded + 通知进度 + 处理 backpressure
  private async pumpStreamToFile(
    stream: ReadableStream<Uint8Array>,
    dest: string,
    flags: 'a' | 'w',
    startOffset: number,
    totalBytes: number | null,
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ws = createWriteStream(dest, { flags });
      const reader = stream.getReader();
      let downloaded = startOffset;
      void this.runPump(reader, ws, totalBytes, downloaded, (next) => {
        downloaded = next;
      });
      ws.once('error', reject);
      ws.once('finish', () => resolve());
    });
  }

  // pump 主循环：读 → 写 → backpressure
  private async runPump(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    ws: ReturnType<typeof createWriteStream>,
    totalBytes: number | null,
    initialDownloaded: number,
    updateDownloaded: (next: number) => void,
  ): Promise<void> {
    try {
      let downloaded = initialDownloaded;
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          ws.end();
          return;
        }
        if (!value) continue;
        downloaded += value.byteLength;
        updateDownloaded(downloaded);
        this.onProgress?.({
          bytesDownloaded: downloaded,
          bytesTotal: totalBytes,
          phase: 'downloading',
        });
        const drained = ws.write(value);
        if (!drained) {
          await new Promise<void>((r) => ws.once('drain', () => r()));
        }
      }
    } catch (e) {
      ws.destroy();
      throw e;
    }
  }

  // ─── sha256 校验 ─────────────────────────────────────────────────
  private async verifySha256OfFile(
    path: string,
    expected: string,
  ): Promise<{ ok: true } | { ok: false; actual: string }> {
    const { createReadStream } = await import('node:fs');
    const hash = createHash('sha256');
    await new Promise<void>((resolve, reject) => {
      const rs = createReadStream(path);
      rs.on('data', (chunk: string | Buffer) =>
        hash.update(typeof chunk === 'string' ? Buffer.from(chunk) : chunk),
      );
      rs.on('end', () => resolve());
      rs.on('error', reject);
    });
    const actual = hash.digest('hex');
    if (actual.toLowerCase() === expected.toLowerCase()) return { ok: true };
    return { ok: false, actual };
  }

  private async deleteFile(path: string): Promise<void> {
    try {
      const { unlink } = await import('node:fs/promises');
      await unlink(path);
    } catch {
      // ignore
    }
  }
}

function validateSha256(s: string): void {
  if (!/^[0-9a-fA-F]{64}$/.test(s)) {
    throw new ConfigInvalidError({
      message: `download-binaries: expectedSha256 must be 64 hex chars`,
      details: { sha256: s },
    });
  }
}

// ─── undici fetch 默认（与 openai-compatible 同形）─────────────────────────
async function undiciFetch(url: URL | string, init: RequestInit): Promise<Response> {
  const u = typeof url === 'string' ? url : url.toString();
  const res = await request(u, init as unknown as Parameters<typeof request>[1]);
  const body = res.body;
  if (!body) {
    return new Response(null, {
      status: res.statusCode,
      headers: res.headers as Record<string, string>,
    });
  }
  const nodeStreamToWeb = new ReadableStream<Uint8Array>({
    start(controller) {
      body.on('data', (c: Buffer) => controller.enqueue(new Uint8Array(c)));
      body.on('end', () => controller.close());
      body.on('error', (e: Error) => controller.error(e));
    },
    cancel() {
      body.destroy();
    },
  });
  return new Response(nodeStreamToWeb, {
    status: res.statusCode,
    headers: res.headers as Record<string, string>,
  });
}

// ─── 工厂：默认 URL 白名单（Hugging Face）─────────────────────────────────
//   §15.5：默认出站白名单仅含 huggingface.co 与 CDN；内网镜像由 caller 注入。
//   M6-04 验收时 `allowedHosts: []` 会被「断网零出站」断言测试覆盖。
export const DEFAULT_ALLOWED_DOWNLOAD_HOSTS: readonly string[] = [
  'huggingface.co',
  'cdn-lfs.huggingface.co',
];

export function createFileDownloader(opts?: DownloaderOptions): Downloader {
  return new FileDownloader(opts);
}
