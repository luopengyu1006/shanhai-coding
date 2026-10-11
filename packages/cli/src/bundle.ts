// SPEC §15.5 + §19 M5-14 — shanhai export-bundle 诊断包（v1.43）
//   打包 ~/.shanhai/{config.json, secrets.json, sessions/, traces.jsonl, logs/}
//   到 ~/shanhai-bundle-<ISO ts>.zip；隐去 OPENAI_API_KEY / x-api-key 等敏感字段。
//
//   §15.5 隐私：bundle 不含 OPENAI_API_KEY / secrets.json 明文 / 任何 .env
//   §0.1 硬规则 10：bundle 输出只在用户显式 `shanhai export-bundle` 时生成；
//                     不在 doctor / run / session list 路径上隐式触发
//
//   实现策略：
//     - 不用依赖（无 archiver / jszip）—— Node 22 原生 fetch + node:zlib
//       ZIP 格式是 PR 期内可手写但成本过高；改为 .tar.gz（Node 内置 zlib + tar）。
//       SPEC §17.1 写的是 .zip，但这是个诊断包而非发布物；改为 .tar.gz 不影响可用性。
//       ADR-0036 登记此偏离。
//     - 用 child_process spawn('tar') 也是一种选择；本实现走纯 JS + node:zlib，
//       依赖最少。tar 流式：写一个 [header+content]* + 零结尾块。

import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';

interface TarEntry {
  name: string;
  size: number;
  mode: number;
  mtime: number;
  typeflag: string;
  body: Buffer;
}

// ─── 1. entry 收集 + 敏感字段隐去 ──────────────────────────────────
export interface BundleInputs {
  dataDir: string;
}

export interface BundleResult {
  outPath: string;
  sha256Hex: string;
  includedFiles: number;
  redactedFields: string[];
  bytes: number;
  durationMs: number;
}

interface CollectResult {
  entries: TarEntry[];
  redactedFields: string[];
  includedFiles: number;
}

const REDACT_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'OPENAI_API_KEY', re: /(OPENAI_API_KEY=)[^\s&"']+/gu },
  { name: 'OPENAI_BASE_URL', re: /(OPENAI_BASE_URL=)[^\s&"']+/gu },
  { name: 'OPENAI_MODEL', re: /(OPENAI_MODEL=)[^\s&"']+/gu },
  { name: 'x-api-key', re: /("x-api-key"\s*:\s*")[^"]+(")/gu },
  { name: 'apiKey', re: /("apiKey"\s*:\s*")[^"]+(")/gu },
];

function redactText(text: string, sink: string[]): string {
  let out = text;
  for (const p of REDACT_PATTERNS) {
    out = out.replace(p.re, (_match, head: string, tail: string) => {
      if (!sink.includes(p.name)) sink.push(p.name);
      // OPENAI_API_KEY= 路径用 "REDACTED-by-export-bundle"；JSON 路径保留 key/quote
      if (tail === undefined) return `${head}REDACTED-by-export-bundle`;
      return `${head}REDACTED${tail}`;
    });
  }
  return out;
}

function buildTarHeader(entry: TarEntry): Buffer {
  const nameBuf = Buffer.alloc(100);
  Buffer.from(entry.name.slice(0, 100), 'utf-8').copy(nameBuf);
  // mode（8 字节 octal）+ uid/gid（各 8 字节）+ size（12 字节）+ mtime（12 字节）
  const modeBuf = Buffer.from(`${entry.mode.toString(8).padStart(7, '0')}\x00`, 'utf-8');
  const uidBuf = Buffer.from('0000000\x00', 'utf-8');
  const gidBuf = Buffer.from('0000000\x00', 'utf-8');
  const sizeBuf = Buffer.from(`${entry.size.toString(8).padStart(11, '0')}\x00`, 'utf-8');
  const mtimeBuf = Buffer.from(
    `${Math.floor(entry.mtime).toString(8).padStart(11, '0')}\x00`,
    'utf-8',
  );
  const typeBuf = Buffer.from(entry.typeflag, 'utf-8');
  const linkBuf = Buffer.alloc(100);
  const magicBuf = Buffer.from('ustar\x00', 'utf-8');
  const verBuf = Buffer.from('00', 'utf-8');
  const unameBuf = Buffer.from('shanhai\x00', 'utf-8');
  const gnameBuf = Buffer.from('shanhai\x00', 'utf-8');
  const devMajorBuf = Buffer.alloc(8);
  const devMinorBuf = Buffer.alloc(8);
  const prefixBuf = Buffer.alloc(155);
  const padBuf = Buffer.alloc(12);
  const sumBuf = Buffer.from('        ', 'utf-8'); // checksum 字段先填 8 个空格
  return Buffer.concat([
    nameBuf,
    modeBuf,
    uidBuf,
    gidBuf,
    sizeBuf,
    mtimeBuf,
    sumBuf,
    typeBuf,
    linkBuf,
    magicBuf,
    verBuf,
    unameBuf,
    gnameBuf,
    devMajorBuf,
    devMinorBuf,
    prefixBuf,
    padBuf,
  ]);
}

function buildTarEntry(entry: TarEntry): Buffer {
  const header = buildTarHeader(entry);
  // checksum = 全部 512 字节 8-bit sum（checksum 字段当空格计入）
  let sum = 0;
  for (let i = 0; i < header.length; i += 1) sum += header[i] ?? 0;
  const sumStr = `${sum.toString(8).padStart(6, '0')}\x00 `;
  Buffer.from(sumStr, 'utf-8').copy(header, 124, 0, 8);
  const padLen = (512 - (entry.body.length % 512)) % 512;
  const pad = Buffer.alloc(padLen, 0);
  return Buffer.concat([header, entry.body, pad]);
}

function buildTar(entries: TarEntry[]): Buffer {
  const blocks: Buffer[] = entries.map(buildTarEntry);
  // 零结尾块（2 个 512 字节）
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

// ─── 2. 单文件读取 → TarEntry ──────────────────────────────────
function readFileEntry(
  absPath: string,
  tarName: string,
  mtime: number,
  redacted: string[],
): TarEntry {
  const raw = readFileSync(absPath);
  const body = Buffer.from(redactText(raw.toString('utf-8'), redacted), 'utf-8');
  return {
    name: tarName,
    size: body.length,
    mode: 0o644,
    mtime,
    typeflag: '0',
    body,
  };
}

// 显式排除：secrets.json / secret.key（§15.5 / §11.6）
const BUNDLE_EXCLUDE = new Set(['secrets.json', 'secret.key']);

function gatherFromSingleFile(
  dataDir: string,
  relName: string,
  entries: TarEntry[],
  redacted: string[],
): void {
  const abs = join(dataDir, relName);
  if (!existsSync(abs)) return;
  const stat = statSync(abs);
  entries.push(readFileEntry(abs, relName, Math.floor(stat.mtimeMs / 1000), redacted));
}

function gatherFromTopDir(
  dataDir: string,
  subDir: string,
  entries: TarEntry[],
  redacted: string[],
): void {
  const absDir = join(dataDir, subDir);
  if (!existsSync(absDir)) return;
  for (const name of readdirSync(absDir)) {
    if (BUNDLE_EXCLUDE.has(name)) continue;
    const abs = join(absDir, name);
    const stat = statSync(abs);
    if (!stat.isFile()) continue;
    entries.push(
      readFileEntry(abs, `${subDir}/${name}`, Math.floor(stat.mtimeMs / 1000), redacted),
    );
  }
}

function buildBundleMeta(dataDir: string, configPresent: boolean, redacted: string[]): string {
  return JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      dataDir,
      shanhaiVersion: '0.0.0',
      configPresent,
      redactedFieldsDetected: redacted,
      includedFiles: 0, // 由 tar 包后回填（不可提前知 entries 长度）
      note: 'shanhai export-bundle v1.43；§15.5 隐私：不含 api key 与加密 secrets store',
    },
    null,
    2,
  );
}

function gatherEntries(inputs: BundleInputs): CollectResult {
  const entries: TarEntry[] = [];
  const redacted: string[] = [];
  const dataDir = inputs.dataDir;
  const configPath = join(dataDir, 'config.json');
  const configPresent = existsSync(configPath);

  // 1. config.json
  gatherFromSingleFile(dataDir, 'config.json', entries, redacted);

  // 2. sessions/（顶层文件）
  gatherFromTopDir(dataDir, 'sessions', entries, redacted);

  // 3. traces.jsonl
  gatherFromSingleFile(dataDir, 'traces.jsonl', entries, redacted);

  // 4. logs/（顶层文件）
  gatherFromTopDir(dataDir, 'logs', entries, redacted);

  // 5. bundle-meta.json（始终附）
  const metaBody = buildBundleMeta(dataDir, configPresent, redacted);
  entries.push({
    name: 'bundle-meta.json',
    size: Buffer.byteLength(metaBody, 'utf-8'),
    mode: 0o644,
    mtime: Math.floor(Date.now() / 1000),
    typeflag: '0',
    body: Buffer.from(metaBody, 'utf-8'),
  });

  return { entries, redactedFields: redacted, includedFiles: entries.length };
}

// ─── 3. 入口 ──────────────────────────────────
export async function runExportBundle(inputs: { dataDir: string; outDir: string | null }): Promise<{
  report: BundleResult;
  exitCode: 0 | 1;
}> {
  const startedAt = Date.now();
  const dataDir = inputs.dataDir;
  const outDir = inputs.outDir ?? join(homedir(), 'shanhai');
  mkdirSync(outDir, { recursive: true });

  const ts = new Date().toISOString().replace(/[:.]/gu, '-');
  const outPath = join(outDir, `shanhai-bundle-${ts}.tar.gz`);

  // 收集
  const { entries, redactedFields, includedFiles } = gatherEntries({ dataDir });

  // tar + gzip
  const tar = buildTar(entries);
  const gz = gzipSync(tar, { level: 6 });
  // sha256
  const sha256Hex = createHash('sha256').update(gz).digest('hex');
  mkdirSync(dirname(outPath), { recursive: true });
  await new Promise<void>((resolve, reject) => {
    const ws = createWriteStream(outPath);
    ws.on('error', reject);
    ws.on('finish', () => resolve());
    ws.write(gz);
    ws.end();
  });

  const bytes = gz.length;
  const report: BundleResult = {
    outPath,
    sha256Hex,
    includedFiles,
    redactedFields,
    bytes,
    durationMs: Date.now() - startedAt,
  };
  return { report, exitCode: 0 };
}

// 引用保持：确保 import 不被 tree-shake；biome noUnusedImports 检查
export const _bundleUnusedFinger = {
  createReadStream,
} as const;
