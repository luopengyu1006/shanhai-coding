#!/usr/bin/env tsx

// SPEC §M0-14 / §M5-14 / §M6-04 — 三平台二进制定位 + 模型下载
//
// 子命令：
//   download-binaries list                          列出本机已知 manifest
//   download-binaries models pull                  拉取 ONNX 模型到 <dataDir>/models/<specId>/
//   download-binaries models verify [--spec <id>]  校验 <dataDir>/models/<specId>/ 全部文件 sha256
//
// 历史：M0-14 阶段（M5-13 之前）只放出 download-binaries 的接口与 manifest 解析骨架。
//   M6-04（ADR-0027）真正实装"分文件断点续传 + sha256 校验"——经第 §15.5 隐私断言白名单
//   后对内网镜像可覆盖（retrieval.localEmbeddingModelUrl）。
//
// §18.3 §M6-04 不打包模型（避免 +120 MB 安装包），用户首次启用本地通道时按需下载。
// §15.5：默认 downloader 拒绝所有出站；隐式加入 huggingface.co（§15.5 测试已登记）。

import { existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  ConfigInvalidError,
  DEFAULT_LOCAL_EMBEDDING_SPEC,
  err,
  ok,
  type Result,
} from '@shanhai/contracts';
import {
  createFileDownloader,
  DEFAULT_ALLOWED_DOWNLOAD_HOSTS,
  type Downloader,
  type DownloadResult,
  EmbeddingDownloader,
} from '@shanhai/providers';
import { isMainModule } from './is-main-module.ts';

// ─── 复用契约 ────────────────────────────────────────────────────────────

export interface DownloadRequest {
  url: string;
  destPath: string;
  expectedSha256: string;
  signal?: AbortSignal;
}

export interface DownloaderShape {
  download(req: DownloadRequest): Promise<Result<{ bytes: number; sha256: string }>>;
}

// ─── CLI 入口 ────────────────────────────────────────────────────────────

function resolveManifestDir(): string {
  // 默认 <dataDir>/models；dataDir 由 SHANHAI_DATA_DIR 或 ~/.shanhai
  const envData = process.env['SHANHAI_DATA_DIR'];
  if (envData && envData.length > 0) return join(envData, 'models');
  return join(process.env['HOME'] ?? process.env['USERPROFILE'] ?? '.', '.shanhai', 'models');
}

// 默认下载器：限白名单 huggingface.co（§15.5 已登记）
//   可由环境变量 SHANHAI_ALLOW_HOSTS 覆盖（逗号分隔）以便内网镜像 / CI 测试。
function buildDefaultDownloader(): Downloader {
  const envHosts = process.env['SHANHAI_ALLOW_HOSTS'];
  const allowedHosts = envHosts
    ? envHosts
        .split(',')
        .map((h) => h.trim())
        .filter((h) => h.length > 0)
    : DEFAULT_ALLOWED_DOWNLOAD_HOSTS;
  return createFileDownloader({
    allowedHosts,
    retry: { maxAttempts: 4, baseDelayMs: 500, maxDelayMs: 20_000, jitter: 'full' },
    onProgress: (e) => {
      if (e.phase === 'downloading' && e.bytesTotal !== null && e.bytesTotal > 0) {
        const pct = ((e.bytesDownloaded / e.bytesTotal) * 100).toFixed(1);
        process.stderr.write(`\r[download] ${pct}% (${e.bytesDownloaded}/${e.bytesTotal}B)   `);
      }
    },
  });
}

async function pullModel(specId: string): Promise<Result<DownloadResult[]>> {
  const spec = specId === DEFAULT_LOCAL_EMBEDDING_SPEC.id ? DEFAULT_LOCAL_EMBEDDING_SPEC : null;
  if (!spec) {
    return err(
      new ConfigInvalidError({
        message: `download-binaries models pull: unknown model '${specId}'`,
        details: { available: [DEFAULT_LOCAL_EMBEDDING_SPEC.id] },
      }),
    );
  }
  const modelDir = join(resolveManifestDir(), spec.id);
  mkdirSync(modelDir, { recursive: true });
  const ed = new EmbeddingDownloader({
    modelDir,
    downloader: buildDefaultDownloader(),
  });
  const r = await ed.downloadModel(spec);
  if (!r.ok) return r;
  process.stderr.write(`\n[download] ${spec.id} done: ${r.value.files.length} files\n`);
  return ok(r.value.files);
}

async function verifyModel(specId: string): Promise<Result<{ ok: boolean; failed: string[] }>> {
  const spec = specId === DEFAULT_LOCAL_EMBEDDING_SPEC.id ? DEFAULT_LOCAL_EMBEDDING_SPEC : null;
  if (!spec) {
    return err(
      new ConfigInvalidError({
        message: `download-binaries models verify: unknown model '${specId}'`,
      }),
    );
  }
  const modelDir = join(resolveManifestDir(), spec.id);
  if (!existsSync(modelDir)) {
    return ok({ ok: false, failed: [`${modelDir} missing`] });
  }
  // reuse createFileDownloader 仅做本地校验：把 dest 切到本地路径 + 不出站：
  //   简化为：直接 sha256-of-file 校验各 artifact。
  const failed: string[] = [];
  for (const a of spec.artifacts) {
    const dest = join(modelDir, a.file);
    if (!existsSync(dest)) {
      failed.push(`${a.file}: missing`);
      continue;
    }
    const { createReadStream } = await import('node:fs');
    const hash = (await import('node:crypto')).createHash('sha256');
    await new Promise<void>((resolve2, reject) => {
      const rs = createReadStream(dest);
      rs.on('data', (chunk) => hash.update(chunk));
      rs.on('end', () => resolve2());
      rs.on('error', reject);
    });
    const actual = hash.digest('hex').toLowerCase();
    if (actual !== a.sha256.toLowerCase()) {
      failed.push(`${a.file}: sha256 mismatch (expected ${a.sha256}, got ${actual})`);
      // §5.6.4 + §15.5：失败即标记，无静默修复
    }
  }
  return ok({ ok: failed.length === 0, failed });
}

async function listModels(): Promise<Result<{ id: string; dim: number; files: number }[]>> {
  // 当前只内置 multilingual-e5-small；以后多模型此处扩 switch 即可
  return ok([
    {
      id: DEFAULT_LOCAL_EMBEDDING_SPEC.id,
      dim: DEFAULT_LOCAL_EMBEDDING_SPEC.dimensions,
      files: DEFAULT_LOCAL_EMBEDDING_SPEC.artifacts.length,
    },
  ]);
}

function emitError(payload: { code: string; message: string; hint?: string }): never {
  process.stderr.write(`${JSON.stringify({ level: 'error', ...payload }, null, 2)}\n`);
  const override = getExitOverride();
  if (override !== undefined) {
    override(1);
    throw new CliExit(1);
  }
  process.exit(1);
}

// 测试钩子：vitest 调用 runCli 时不应真退出；生产走 process.exit。
//   测试通过 setExitOverride 注入 fake 函数；生产留为 undefined（走真实 process.exit）。
let exitOverrideImpl: ((code: number) => void) | undefined;
export function getExitOverride(): ((code: number) => void) | undefined {
  return exitOverrideImpl;
}
export function setExitOverride(fn: ((code: number) => void) | undefined): void {
  exitOverrideImpl = fn;
}

// 测试友好：emitError 抛此异常以在测试环境里「假装」exit(1)；caller 端捕获后取 .code。
class CliExit extends Error {
  override readonly name = 'CliExit';
  readonly code: number;
  constructor(code: number) {
    super(`cli exit ${code}`);
    this.code = code;
  }
}

async function runCli(argv: readonly string[]): Promise<number> {
  const sub = argv[0];
  try {
    if (!sub || sub === '--help' || sub === '-h') return printHelp();
    if (sub === 'list') return handleList();
    if (sub === 'models') return handleModels(argv);
    emitError({ code: 'E_USAGE', message: `unknown subcommand: ${sub}`, hint: 'try --help' });
  } catch (e) {
    if (e instanceof CliExit) return e.code;
    throw e;
  }
  // TypeScript narrows：emitError 是 never；return 0 让函数有终止路径
  return 0;
}

function printHelp(): number {
  process.stdout.write(
    `download-binaries\n\nSubcommands:\n` +
      `  list                                list known model manifests\n` +
      `  models pull [specId]                download model artifacts (default: ${DEFAULT_LOCAL_EMBEDDING_SPEC.id})\n` +
      `  models verify [specId]              verify sha256 of downloaded files\n\n` +
      `Env:\n` +
      `  SHANHAI_DATA_DIR       override data dir (default: ~/.shanhai)\n` +
      `  SHANHAI_MODEL_DIR     override model dir (under SHANHAI_DATA_DIR/models/)\n\n` +
      `§15.5: default allowlist is huggingface.co; set SHANHAI_ALLOW_HOSTS for internal mirror.\n`,
  );
  return 0;
}

async function handleList(): Promise<number> {
  const r = await listModels();
  if (!r.ok) emitError({ code: 'E_LIST', message: r.error.message });
  process.stdout.write(`${JSON.stringify(r.value, null, 2)}\n`);
  return 0;
}

async function handleModels(argv: readonly string[]): Promise<number> {
  const op = argv[1];
  const specId = argv[2] ?? DEFAULT_LOCAL_EMBEDDING_SPEC.id;
  if (op === 'pull') return handleModelsPull(specId);
  if (op === 'verify') return handleModelsVerify(specId);
  emitError({
    code: 'E_USAGE',
    message: `unknown models subcommand: ${op}`,
    hint: 'try models pull | verify',
  });
}

async function handleModelsPull(specId: string): Promise<number> {
  const r = await pullModel(specId);
  if (!r.ok) {
    cleanupPartial(specId);
    emitError({ code: 'E_DOWNLOAD', message: r.error.message });
  }
  process.stdout.write(
    `${JSON.stringify(r.value.map((f) => ({ bytes: f.bytes, sha256: f.sha256 })))}\n`,
  );
  return 0;
}

async function handleModelsVerify(specId: string): Promise<number> {
  const r = await verifyModel(specId);
  if (!r.ok) emitError({ code: 'E_VERIFY', message: r.error.message });
  process.stdout.write(`${JSON.stringify({ ok: r.value.ok, failed: r.value.failed }, null, 2)}\n`);
  return r.value.ok ? 0 : 1;
}

// 半成品清理：spec 列表里 size=0 的文件删除；保留完整文件
function cleanupPartial(specId: string): void {
  try {
    const dir = resolveManifestDir(specId);
    if (!existsSync(dir)) return;
    for (const a of DEFAULT_LOCAL_EMBEDDING_SPEC.artifacts) {
      const f = join(dir, a.file);
      if (!existsSync(f)) continue;
      if (statSync(f).size === 0) unlinkSync(f);
    }
  } catch {
    // ignore
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  runCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(
        `[download-binaries] uncaught: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(1);
    },
  );
}

export { runCli };
// 暴露给单测
export const __test__ = { pullModel, verifyModel, listModels };
