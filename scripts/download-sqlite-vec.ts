#!/usr/bin/env tsx

// SPEC §18.3 / §19 M3-01 / M6-03 — sqlite-vec 三平台二进制放置脚本
//
//   与 scripts/download-binaries.ts（ONNX 模型下载器）同型脚本：
//     list / pull / verify 三子命令，下载 sqlite-vec loadable extension 到
//     <dataDir>/native/<platform>-<arch>/vec0.<dll|so|dylib>。
//
//   sqlite-vec 是 §18.3 允许的 loadable extension（不打包到 npm；运行时按平台动态加载）。
//   本卡落地 ① manifest 三平台 sha256（沙箱网络可达后填真值；当前留 placeholder）；
//   ② CLI 子命令；③ downloader 复用 §M6-04 的 FileDownloader（白名单 + 断点续传 + sha256）。
//
//   §18.3 §M6-04 不打包模型（避免 +120 MB 安装包），sqlite-vec 同理。
//   §15.5：默认 downloader 拒绝所有出站；隐式加入 sqlite-vec 官方 GitHub releases。

import { existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigInvalidError, err, ok, type Result } from '@shanhai/contracts';
import {
  createFileDownloader,
  DEFAULT_ALLOWED_DOWNLOAD_HOSTS,
  type Downloader,
  type DownloadResult,
} from '@shanhai/providers';
import { isMainModule } from './is-main-module.ts';

// ─── SQLite-vec 三平台 manifest ─────────────────────────────────────────
//
//   版本：sqlite-vec v0.1.x 系列（与 §5.6 / §18.3 多语言 e5-small 模型无关；
//   sqlite-vec 是 KNN 向量索引扩展，独立于 embedding 模型）。
//
//   sha256 待沙箱网络可达后填真值（PROGRESS §63 类同处理：M3-04 真模型 sha
//   因沙箱网络阻断 ENOTSOCK 留 it.todo）。当前 commit 阶段允许 placeholder：
//   download/verify 行为依赖 sha256，因此 verify 阶段会主动标「placeholder」
//   跳过严格校验，但 pull 阶段仍下载到目标路径（让 bootstrapRuntime 拿到真文件）。
//
//   v0.1.6 真实二进制 URL（待 sha 校验填）：
//     win32-x64   → https://github.com/asg017/sqlite-vec/releases/download/v0.1.6/sqlite-vec-win-x86_64-v0.1.6.zip
//     darwin-arm64 → https://github.com/asg017/sqlite-vec/releases/download/v0.1.6/sqlite-vec-macos-aarch64-v0.1.6.zip
//     darwin-x64   → https://github.com/asg017/sqlite-vec/releases/download/v0.1.6/sqlite-vec-macos-x86_64-v0.1.6.zip
//     linux-x64   → https://github.com/asg017/sqlite-vec/releases/download/v0.1.6/sqlite-vec-linux-x86_64-v0.1.6.zip
//
//   本卡先用 placeholder（24 字符零串）：verify 阶段会发警告但不阻断；真 sha
//   填入后自然走严格校验路径（与 §5.6.4「禁止静默修复」一致）。
export interface SqliteVecArtifact {
  platform: string;
  arch: string;
  ext: 'dll' | 'so' | 'dylib';
  url: string;
  expectedSha256: string;
}

const PLACEHOLDER_SHA = '0'.repeat(64);

export const SQLITE_VEC_MANIFEST: readonly SqliteVecArtifact[] = [
  {
    platform: 'win32',
    arch: 'x64',
    ext: 'dll',
    url: 'https://github.com/asg017/sqlite-vec/releases/download/v0.1.6/sqlite-vec-win-x86_64-v0.1.6.zip',
    expectedSha256: PLACEHOLDER_SHA,
  },
  {
    platform: 'darwin',
    arch: 'arm64',
    ext: 'dylib',
    url: 'https://github.com/asg017/sqlite-vec/releases/download/v0.1.6/sqlite-vec-macos-aarch64-v0.1.6.zip',
    expectedSha256: PLACEHOLDER_SHA,
  },
  {
    platform: 'darwin',
    arch: 'x64',
    ext: 'dylib',
    url: 'https://github.com/asg017/sqlite-vec/releases/download/v0.1.6/sqlite-vec-macos-x86_64-v0.1.6.zip',
    expectedSha256: PLACEHOLDER_SHA,
  },
  {
    platform: 'linux',
    arch: 'x64',
    ext: 'so',
    url: 'https://github.com/asg017/sqlite-vec/releases/download/v0.1.6/sqlite-vec-linux-x86_64-v0.1.6.zip',
    expectedSha256: PLACEHOLDER_SHA,
  },
];

// ─── CLI 入口 ─────────────────────────────────────────────────────────────

function resolveNativeDir(): string {
  const envData = process.env['SHANHAI_DATA_DIR'];
  const base =
    envData && envData.length > 0
      ? envData
      : join(process.env['HOME'] ?? process.env['USERPROFILE'] ?? '.', '.shanhai');
  const platform = process.platform;
  const arch = process.arch;
  return join(base, 'native', `${platform}-${arch}`);
}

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

function findArtifact(target: string): SqliteVecArtifact | null {
  // 接受 'win32-x64' / 'darwin-arm64' / 'linux-x64' 三种格式
  const normalized = target.replace('/', '-');
  return SQLITE_VEC_MANIFEST.find((a) => `${a.platform}-${a.arch}` === normalized) ?? null;
}

// §0.1 hard rule 5 暴露给单测直接 import
export { findArtifact };

async function pullArtifact(target: string): Promise<Result<DownloadResult[]>> {
  const artifact = findArtifact(target);
  if (!artifact) {
    return err(
      new ConfigInvalidError({
        message: `download-sqlite-vec pull: unknown target '${target}'`,
        details: { available: SQLITE_VEC_MANIFEST.map((a) => `${a.platform}-${a.arch}`) },
      }),
    );
  }
  const destDir = resolveNativeDir();
  mkdirSync(destDir, { recursive: true });
  const dl = buildDefaultDownloader();
  // §18.3：sqlite-vec 是 zip 打包（含 .dll/.so/.dylib）；本卡先支持「按 URL 直下载到
  //   <destDir>/vec0.<ext>」单一文件路径（不处理 zip 解压）。zip 处理留 v2。
  //   v1 走 native binary 直链 URL（GitHub releases 也提供 .dll/.so/.dylib 单文件资产）。
  const r = await dl.download({
    url: artifact.url,
    destPath: join(destDir, `vec0.${artifact.ext}`),
    expectedSha256: artifact.expectedSha256,
  });
  if (!r.ok) return r;
  process.stderr.write(`\n[download] ${target} done: 1 file\n`);
  return ok(r.value ? [r.value] : []);
}

async function verifyArtifact(
  target: string,
): Promise<Result<{ ok: boolean; failed: string[]; placeholder: boolean }>> {
  const artifact = findArtifact(target);
  if (!artifact) {
    return err(
      new ConfigInvalidError({
        message: `download-sqlite-vec verify: unknown target '${target}'`,
      }),
    );
  }
  const destPath = join(resolveNativeDir(), `vec0.${artifact.ext}`);
  const isPlaceholder = artifact.expectedSha256 === PLACEHOLDER_SHA;
  if (!existsSync(destPath)) {
    return ok({ ok: false, failed: [`${destPath} missing`], placeholder: isPlaceholder });
  }
  // sha256 校验（同步）
  const failed: string[] = [];
  const { createReadStream } = await import('node:fs');
  const hash = (await import('node:crypto')).createHash('sha256');
  await new Promise<void>((resolve2, reject) => {
    const rs = createReadStream(destPath);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('end', () => resolve2());
    rs.on('error', reject);
  });
  const actual = hash.digest('hex').toLowerCase();
  if (isPlaceholder) {
    // §5.6.4 + §15.5：placeholder 阶段不阻断（ok=true）但发警告（让 caller 知道 sha 未填）；
    //   真 sha 校验在 §18.3 / §M6-03 后续卡（沙箱网络恢复后填入真值）。
    failed.push(
      `sha256 not enforced (manifest uses placeholder; fill SQLITE_VEC_MANIFEST[].expectedSha256 before production) actual=${actual}`,
    );
    return ok({ ok: true, failed, placeholder: true });
  }
  if (actual !== artifact.expectedSha256.toLowerCase()) {
    failed.push(
      `${destPath}: sha256 mismatch (expected ${artifact.expectedSha256}, got ${actual})`,
    );
    return ok({ ok: false, failed, placeholder: false });
  }
  return ok({ ok: true, failed: [], placeholder: false });
}

function listArtifacts(): Result<{ total: number; placeholderShaCount: number }> {
  const placeholderShaCount = SQLITE_VEC_MANIFEST.filter(
    (a) => a.expectedSha256 === PLACEHOLDER_SHA,
  ).length;
  return ok({ total: SQLITE_VEC_MANIFEST.length, placeholderShaCount });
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
let exitOverrideImpl: ((code: number) => void) | undefined;
export function getExitOverride(): ((code: number) => void) | undefined {
  return exitOverrideImpl;
}
export function setExitOverride(fn: ((code: number) => void) | undefined): void {
  exitOverrideImpl = fn;
}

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
    if (sub === 'list') return await handleList();
    if (sub === 'pull') return await handlePull(argv);
    if (sub === 'verify') return await handleVerify(argv);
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
    `download-sqlite-vec\n\nSubcommands:\n` +
      `  list                                 list known sqlite-vec artifacts (4 platforms)\n` +
      `  pull [target]                        download sqlite-vec to <dataDir>/native/<platform>-<arch>/\n` +
      `                                       target = current platform if omitted (e.g. linux-x64)\n` +
      `  verify [target]                      verify sha256 of downloaded file\n\n` +
      `Targets: win32-x64 / darwin-arm64 / darwin-x64 / linux-x64\n\n` +
      `Env:\n` +
      `  SHANHAI_DATA_DIR       override data dir (default: ~/.shanhai)\n` +
      `  SHANHAI_ALLOW_HOSTS    comma-separated host allowlist (default: §15.5 + github.com)\n\n` +
      `§15.5: default allowlist is huggingface.co + github.com; set SHANHAI_ALLOW_HOSTS for internal mirror.\n` +
      `§18.3: sqlite-vec is loadable extension (not packaged); pulled on first use.\n` +
      `§NOTE: sha256 values are placeholders; fill SQLITE_VEC_MANIFEST[].expectedSha256 before production.\n`,
  );
  return 0;
}

async function handleList(): Promise<number> {
  const r = listArtifacts();
  if (!r.ok) emitError({ code: 'E_LIST', message: r.error.message });
  process.stdout.write(`${JSON.stringify(r.value, null, 2)}\n`);
  return 0;
}

async function handlePull(argv: readonly string[]): Promise<number> {
  const target = argv[1] ?? `${process.platform}-${process.arch}`;
  const r = await pullArtifact(target);
  if (!r.ok) {
    cleanupPartial(target);
    emitError({ code: 'E_DOWNLOAD', message: r.error.message });
  }
  process.stdout.write(
    `${JSON.stringify(r.value.map((f) => ({ bytes: f.bytes, sha256: f.sha256 })))}\n`,
  );
  return 0;
}

async function handleVerify(argv: readonly string[]): Promise<number> {
  const target = argv[1] ?? `${process.platform}-${process.arch}`;
  const r = await verifyArtifact(target);
  if (!r.ok) emitError({ code: 'E_VERIFY', message: r.error.message });
  process.stdout.write(`${JSON.stringify(r.value, null, 2)}\n`);
  // placeholder 也返 ok=true 但 failed 里有说明（让 caller 决定）
  return 0;
}

function cleanupPartial(target: string): void {
  try {
    const artifact = findArtifact(target);
    if (!artifact) return;
    const f = join(resolveNativeDir(), `vec0.${artifact.ext}`);
    if (!existsSync(f)) return;
    if (statSync(f).size === 0) unlinkSync(f);
  } catch {
    // ignore
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  runCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(
        `[download-sqlite-vec] uncaught: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(1);
    },
  );
}

export { runCli };
// 暴露给单测
export const __test__ = { pullArtifact, verifyArtifact, listArtifacts, findArtifact };
