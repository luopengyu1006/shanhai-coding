// SPEC §8.1 Lexical 通道（ripgrep）· §18.2 第 6 条（resources/bin/rg 分平台预置）· §19 M0-14
//   三段式真实实现：
//     ① 定位：SHANHAI_RG_PATH（env）> 平台 well-known 路径 > PATH 扫描（source='fallback'）
//     ② 版本探测：spawn `rg --version` 解析 "ripgrep 15.0.0"，再按 minSupportedVersion 做下限校验
//     ③ 检索：spawn `rg --json`，NDJSON 流式解析（begin/match/end/summary），逐条 yield RgHit
//   §0.4 不吞异常：定位失败 / spawn 失败 / rg 退出码 ≥2 一律以 ShanhaiError 显式暴露，
//     绝不返回「看起来正常的空结果」（QQ-0006(b)：占位静默返回比抛错更危险）。

import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import {
  err,
  ok,
  type Result,
  RetrievalInternalError,
  RgNotFoundError,
  RgVersionIncompatibleError,
} from '@shanhai/contracts';

export type RgPlatform =
  | 'linux-x64'
  | 'linux-arm64'
  | 'darwin-x64'
  | 'darwin-arm64'
  | 'win32-x64'
  | 'win32-arm64';

export type RgLocationSource = 'env' | 'well-known' | 'fallback';

export interface RgLocation {
  binaryPath: string;
  version: string;
  source: RgLocationSource;
}

/** 同步定位阶段无法 spawn 子进程，版本以该值标记「尚未探测」 */
export const RG_VERSION_UNKNOWN = 'unknown';

export interface RgLocatorOptions {
  envVar?: string;
  wellKnownPaths?: string[];
  minSupportedVersion?: string;
  /** PATH 扫描目录；缺省时取 env.PATH 按平台分隔符切分 */
  pathDirs?: string[];
  /** 环境变量来源；缺省 process.env（测试注入隔离环境用） */
  env?: NodeJS.ProcessEnv;
}

export function detectPlatform(): RgPlatform {
  const platform = process.platform;
  const arch = process.arch;
  if (platform === 'win32') return arch === 'arm64' ? 'win32-arm64' : 'win32-x64';
  if (platform === 'darwin') return arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64';
  return arch === 'arm64' ? 'linux-arm64' : 'linux-x64';
}

export function rgBinaryName(platform: RgPlatform): string {
  return platform.startsWith('win32') ? 'rg.exe' : 'rg';
}

export function defaultWellKnownPaths(platform: RgPlatform): string[] {
  const exe = rgBinaryName(platform);
  const candidates: Record<RgPlatform, string[]> = {
    'linux-x64': ['/usr/bin/rg', '/usr/local/bin/rg'],
    'linux-arm64': ['/usr/bin/rg', '/usr/local/bin/rg'],
    'darwin-x64': ['/opt/homebrew/bin/rg', '/usr/local/bin/rg'],
    'darwin-arm64': ['/opt/homebrew/bin/rg', '/usr/local/bin/rg'],
    'win32-x64': [
      `${process.env['LOCALAPPDATA'] ?? 'C:\\Users\\Default\\AppData\\Local'}\\shanhai\\bin\\${exe}`,
      `${process.env['ProgramFiles'] ?? 'C:\\Program Files'}\\Ripgrep\\${exe}`,
    ],
    'win32-arm64': [
      `${process.env['LOCALAPPDATA'] ?? 'C:\\Users\\Default\\AppData\\Local'}\\shanhai\\bin\\${exe}`,
      `${process.env['ProgramFiles'] ?? 'C:\\Program Files'}\\Ripgrep\\${exe}`,
    ],
  };
  return candidates[platform];
}

// Windows 的 PATH 条目可能带引号（含空格路径的老式写法），扫描前先剥掉
export function pathSearchDirs(opts: RgLocatorOptions = {}): string[] {
  if (opts.pathDirs !== undefined) return opts.pathDirs;
  const raw = (opts.env ?? process.env)['PATH'];
  if (raw === undefined || raw === '') return [];
  return raw
    .split(delimiter)
    .map((dir) => dir.trim().replace(/^"+|"+$/g, ''))
    .filter((dir) => dir !== '');
}

export function findRgInPath(binaryName: string, dirs: readonly string[]): string | null {
  for (const dir of dirs) {
    const candidate = join(dir, binaryName);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function locateRipgrep(opts: RgLocatorOptions = {}): Result<RgLocation> {
  const env = opts.env ?? process.env;
  const envVar = opts.envVar ?? 'SHANHAI_RG_PATH';
  const fromEnv = env[envVar];
  if (fromEnv !== undefined && fromEnv !== '' && existsSync(fromEnv)) {
    return ok({ binaryPath: fromEnv, version: RG_VERSION_UNKNOWN, source: 'env' });
  }
  const platform = detectPlatform();
  for (const p of opts.wellKnownPaths ?? defaultWellKnownPaths(platform)) {
    if (existsSync(p)) {
      return ok({ binaryPath: p, version: RG_VERSION_UNKNOWN, source: 'well-known' });
    }
  }
  // ③ PATH fallback：开发机 / CI 上 rg 常由包管理器或编辑器内置（如 @vscode/ripgrep）装入 PATH
  const inPath = findRgInPath(rgBinaryName(platform), pathSearchDirs(opts));
  if (inPath !== null) {
    return ok({ binaryPath: inPath, version: RG_VERSION_UNKNOWN, source: 'fallback' });
  }
  return err(
    new RgNotFoundError({
      message: `ripgrep not found: ${envVar} unset, no well-known path exists, not on PATH`,
      userMessage: '未找到 ripgrep：请安装 rg，或设置 SHANHAI_RG_PATH 指向可执行文件',
      details: { envVar, platform },
    }),
  );
}

const RG_VERSION_LINE_RE = /ripgrep\s+(\d+\.\d+\.\d+\S*)/;

export function parseRgVersionOutput(stdout: string): string | null {
  const m = RG_VERSION_LINE_RE.exec(stdout);
  return m?.[1] ?? null;
}

function versionParts(version: string): number[] {
  return version
    .split('.')
    .slice(0, 3)
    .map((part) => Number.parseInt(part, 10) || 0);
}

export function compareRgVersions(left: string, right: string): number {
  const l = versionParts(left);
  const r = versionParts(right);
  for (let i = 0; i < 3; i += 1) {
    const diff = (l[i] ?? 0) - (r[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

export type RgSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export const defaultRgSpawn: RgSpawn = (command, args, options) =>
  spawn(command, [...args], options);

export interface RgAdapterOptions extends RgLocatorOptions {
  /** 子进程工厂；缺省 node:child_process.spawn（测试注入用） */
  spawnImpl?: RgSpawn;
}

export interface RgSearchOpts {
  pattern: string;
  paths: string[];
  glob?: string[];
  caseInsensitive?: boolean;
  maxResults?: number;
  /** 子进程工作目录；缺省继承当前进程 */
  cwd?: string;
  /** 以字面量而非正则匹配（rg --fixed-strings） */
  fixedStrings?: boolean;
  /** 命中行前后附带的上下文行数（rg --context） */
  contextLines?: number;
  /** 检索超时（毫秒）：到期 kill 子进程并抛 E_RETRIEVAL_INTERNAL(reason=timeout) */
  timeoutMs?: number;
  /**
   * 检索结束时回调统计信息（有 --stats summary 时 complete=true）。
   * 在 generator 的 finally 中触发，consumer 提前 break 也会拿到 complete=false。
   */
  onStats?: (stats: RgSearchStats) => void;
}

export interface RgSearchStats {
  /** 完整扫描时的命中行总数 */
  matchedLines?: number;
  /** 完整扫描时的命中文件数 */
  matchedFiles?: number;
  /** 是否完整扫描（false = 因 maxResults 提前终止） */
  complete: boolean;
}

export interface RgHit {
  file: string;
  line: number;
  /** 1 基字符列号（已由 rg 的 UTF-8 字节偏移换算，中文行不会错位） */
  column: number;
  text: string;
  /** true = 上下文行（rg --context 产出的 context 消息，非命中行） */
  isContext?: boolean;
}

export function buildRgSearchArgs(opts: RgSearchOpts): string[] {
  // --stats：让 rg 在 summary 消息里给出真实命中总数（matched_lines / matched_files）
  const args = ['--json', '--no-config', '--stats'];
  // 注意：rg 没有 --case-insensitive 长选项（会被拒绝并退出码 2），正确写法是 -i/--ignore-case
  if (opts.caseInsensitive === true) args.push('--ignore-case');
  if (opts.fixedStrings === true) args.push('--fixed-strings');
  if (opts.contextLines !== undefined && opts.contextLines > 0) {
    args.push('--context', String(Math.min(opts.contextLines, 20)));
  }
  for (const g of opts.glob ?? []) args.push('--glob', g);
  // `--` 之后才是 pattern 与路径，避免以 '-' 开头的 pattern 被当成开关
  args.push('--', opts.pattern, ...(opts.paths.length > 0 ? opts.paths : ['.']));
  return args;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

// --json 下 path/lines 正常是 {text}；含非 UTF-8 字节时退化为 {bytes: base64}
function decodeRgTextField(field: unknown): string {
  if (!isRecord(field)) return '';
  const text = field['text'];
  if (typeof text === 'string') return text;
  const bytes = field['bytes'];
  if (typeof bytes === 'string') return Buffer.from(bytes, 'base64').toString('utf8');
  return '';
}

export function stripLineTerminator(raw: string): string {
  let text = raw;
  if (text.endsWith('\n')) text = text.slice(0, -1);
  if (text.endsWith('\r')) text = text.slice(0, -1);
  return text;
}

/** rg 的 submatch.start 是行内 UTF-8 字节偏移，需换算成编辑器口径的字符列号 */
export function byteOffsetToColumn(lineText: string, byteOffset: number): number {
  if (byteOffset <= 0) return 1;
  const prefix = Buffer.from(lineText, 'utf8').subarray(0, byteOffset).toString('utf8');
  return prefix.length + 1;
}

function firstSubmatchColumn(lineText: string, submatches: unknown): number {
  if (!Array.isArray(submatches) || submatches.length === 0) return 1;
  const first = submatches[0];
  if (!isRecord(first)) return 1;
  return byteOffsetToColumn(lineText, toNumber(first['start'], 0));
}

function tryParseJsonObject(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    // --json 的 stdout 全是机器生成的 NDJSON；无法解析的行（如被外层包装器污染）直接忽略，
    // 真实故障由退出码与 error 事件在 assertRgCompleted 中显式抛出。
    return null;
  }
}

/** 解析单行 --json 消息：match / context 产出命中，summary 产出统计，其余返回空 */
export function parseRgJsonMessage(line: string): { hits: RgHit[]; summary?: RgSearchStats } {
  const message = tryParseJsonObject(line);
  if (message === null) return { hits: [] };
  const kind = message['type'];
  if (kind === 'summary') {
    const data = message['data'];
    const stats = isRecord(data) ? data['stats'] : undefined;
    if (!isRecord(stats)) return { hits: [], summary: { complete: true } };
    const matchedLines = stats['matched_lines'];
    const matchedFiles = stats['matched_files'];
    return {
      hits: [],
      summary: {
        complete: true,
        ...(typeof matchedLines === 'number' ? { matchedLines } : {}),
        ...(typeof matchedFiles === 'number' ? { matchedFiles } : {}),
      },
    };
  }
  if (kind !== 'match' && kind !== 'context') return { hits: [] };
  const data = message['data'];
  if (!isRecord(data)) return { hits: [] };
  const lineText = decodeRgTextField(data['lines']);
  const hit: RgHit = {
    file: decodeRgTextField(data['path']),
    line: toNumber(data['line_number'], 0),
    column: firstSubmatchColumn(lineText, data['submatches']),
    text: stripLineTerminator(lineText),
  };
  // context 消息是 --context 带出的上下文行，不是命中行
  if (kind === 'context') hit.isContext = true;
  return { hits: [hit] };
}

/** 单行解析的薄包装（保持既有调用方语义：只取命中） */
export function parseRgJsonLine(line: string): RgHit[] {
  return parseRgJsonMessage(line).hits;
}

export function splitCompleteLines(buffer: string): { lines: string[]; rest: string } {
  const lines: string[] = [];
  let start = 0;
  for (;;) {
    const idx = buffer.indexOf('\n', start);
    if (idx < 0) break;
    lines.push(buffer.slice(start, idx));
    start = idx + 1;
  }
  return { lines, rest: buffer.slice(start) };
}

function chunksOf(stream: Readable): AsyncIterable<Buffer | string> {
  return stream;
}

/**
 * 按 UTF-8 增量解码 stdout 并逐条产出命中。
 * StringDecoder 保证多字节字符跨 chunk 切分时不会变成 U+FFFD。
 * onSummary 收到 rg --stats 的 summary 统计（仅完整扫描时出现）。
 */
export async function* parseRgJsonStream(
  stdout: Readable,
  onSummary?: (stats: RgSearchStats) => void,
): AsyncGenerator<RgHit, void, unknown> {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  const parse = (line: string): RgHit[] => {
    const parsed = parseRgJsonMessage(line);
    if (parsed.summary !== undefined) onSummary?.(parsed.summary);
    return parsed.hits;
  };
  for await (const chunk of chunksOf(stdout)) {
    pending += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    const split = splitCompleteLines(pending);
    pending = split.rest;
    for (const line of split.lines) yield* parse(line);
  }
  pending += decoder.end();
  yield* parse(pending);
}

const MAX_CAPTURED_BYTES = 64 * 1024;

async function collectCapped(stream: Readable | null, maxBytes: number): Promise<string> {
  if (stream === null) return '';
  const decoder = new StringDecoder('utf8');
  const parts: string[] = [];
  let total = 0;
  for await (const chunk of chunksOf(stream)) {
    if (total >= maxBytes) continue; // 超限后只排空管道不再累积，避免写端阻塞
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
    parts.push(text);
    total += text.length;
  }
  return parts.join('').slice(0, maxBytes);
}

// 管道收集自身不得抛出未处理拒绝：成败一律由退出码与 'error' 事件判定
function collectCappedSafely(stream: Readable | null, maxBytes: number): Promise<string> {
  return collectCapped(stream, maxBytes).catch(() => '');
}

interface RgChildOutcome {
  code: number | null;
  failure: Error | null;
}

function trackChildClose(child: ChildProcess): Promise<RgChildOutcome> {
  return new Promise<RgChildOutcome>((resolve) => {
    let failure: Error | null = null;
    child.once('error', (e: Error) => {
      failure = e;
      // spawn 失败（ENOENT/EACCES）时先解锁等待方，不必等 stdio EOF
      resolve({ code: null, failure: e });
    });
    child.once('close', (code: number | null) => {
      resolve({ code, failure });
    });
  });
}

function spawnFailureError(
  binaryPath: string,
  failure: Error,
): InstanceType<typeof RgNotFoundError> {
  const reason = (failure as NodeJS.ErrnoException).code;
  return new RgNotFoundError({
    message: `failed to spawn ripgrep at ${binaryPath}: ${failure.message}`,
    userMessage: '无法启动 ripgrep，请重新安装或设置 SHANHAI_RG_PATH',
    details: { binaryPath, reason: reason ?? 'spawn_failed' },
    cause: failure,
  });
}

export interface RgRunOutput {
  stdout: string;
  stderr: string;
  code: number | null;
}

/** 一次性调用（当前仅 `rg --version`）：stdout/stderr 并发收集，输出有硬上限 */
export async function runRgOnce(
  binaryPath: string,
  args: readonly string[],
  spawnImpl: RgSpawn = defaultRgSpawn,
): Promise<Result<RgRunOutput>> {
  const child = spawnImpl(binaryPath, args, {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = trackChildClose(child);
  const [stdout, stderr] = await Promise.all([
    collectCappedSafely(child.stdout, MAX_CAPTURED_BYTES),
    collectCappedSafely(child.stderr, MAX_CAPTURED_BYTES),
  ]);
  const outcome = await closed;
  if (outcome.failure !== null) return err(spawnFailureError(binaryPath, outcome.failure));
  return ok({ stdout, stderr, code: outcome.code });
}

export async function probeRgVersion(
  binaryPath: string,
  spawnImpl: RgSpawn = defaultRgSpawn,
): Promise<Result<string>> {
  const run = await runRgOnce(binaryPath, ['--version'], spawnImpl);
  if (!run.ok) return run;
  if (run.value.code !== 0) {
    return err(
      new RgNotFoundError({
        message: `rg --version exited with code ${String(run.value.code)}`,
        userMessage: 'ripgrep 版本探测失败，请重新安装 rg',
        details: {
          binaryPath,
          exitCode: run.value.code,
          stderr: run.value.stderr.slice(0, 512),
        },
      }),
    );
  }
  const version = parseRgVersionOutput(run.value.stdout);
  if (version === null) {
    return err(
      new RgNotFoundError({
        message: `not a ripgrep binary (no version line): ${binaryPath}`,
        userMessage: '该路径下的可执行文件不是 ripgrep，请检查 SHANHAI_RG_PATH',
        details: { binaryPath, stdout: run.value.stdout.slice(0, 512) },
      }),
    );
  }
  return ok(version);
}

export interface RgAdapter {
  /** 定位 + 版本探测 + 下限校验；同一实例内结果缓存 */
  locate(): Promise<Result<RgLocation>>;
  /** 流式检索；定位失败或 rg 退出码 ≥2 时 reject（ShanhaiError），不静默返回空流 */
  search(opts: RgSearchOpts): Promise<AsyncIterable<RgHit>>;
  /** `rg --version` 的真实解析结果；定位/探测失败时抛 ShanhaiError */
  version(): Promise<string>;
}

export interface RgAdapterFactory {
  create(opts?: RgAdapterOptions): RgAdapter;
}

function childSpawnOptions(opts: RgSearchOpts): SpawnOptions {
  return {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
  };
}

// rg 退出码：0=有命中，1=无命中（均属正常），null=被信号终止（我们主动 kill）；≥2 为真实错误
function assertRgCompleted(binaryPath: string, outcome: RgChildOutcome, stderr: string): void {
  if (outcome.failure !== null) throw spawnFailureError(binaryPath, outcome.failure);
  const code = outcome.code;
  if (code === null || code === 0 || code === 1) return;
  throw new RetrievalInternalError({
    message: `ripgrep exited with code ${code}`,
    userMessage: '词法检索失败：ripgrep 报错（常见原因为非法正则或路径不可读）',
    details: { binaryPath, exitCode: code, stderr: stderr.slice(0, 2048) },
  });
}

function rgTimeoutError(
  binaryPath: string,
  timeoutMs: number,
): InstanceType<typeof RetrievalInternalError> {
  return new RetrievalInternalError({
    message: `ripgrep timed out after ${timeoutMs}ms`,
    userMessage: `词法检索超时（${timeoutMs}ms）：请缩小 path / pattern 或提高 timeoutMs`,
    details: { binaryPath, reason: 'timeout', timeoutMs },
  });
}

export class RipgrepAdapter implements RgAdapter {
  private readonly opts: RgAdapterOptions;
  private readonly spawnImpl: RgSpawn;
  private located: Promise<Result<RgLocation>> | null = null;

  constructor(opts: RgAdapterOptions = {}) {
    this.opts = opts;
    this.spawnImpl = opts.spawnImpl ?? defaultRgSpawn;
  }

  locate(): Promise<Result<RgLocation>> {
    if (this.located === null) this.located = this.resolveLocation();
    return this.located;
  }

  async version(): Promise<string> {
    const located = await this.locate();
    if (!located.ok) throw located.error;
    return located.value.version;
  }

  async search(opts: RgSearchOpts): Promise<AsyncIterable<RgHit>> {
    const located = await this.locate();
    if (!located.ok) throw located.error;
    return this.streamHits(located.value.binaryPath, opts);
  }

  private async resolveLocation(): Promise<Result<RgLocation>> {
    const found = locateRipgrep(this.opts);
    if (!found.ok) return found;
    const probed = await probeRgVersion(found.value.binaryPath, this.spawnImpl);
    if (!probed.ok) return probed;
    const required = this.opts.minSupportedVersion;
    if (required !== undefined && compareRgVersions(probed.value, required) < 0) {
      return err(
        new RgVersionIncompatibleError({
          message: `ripgrep ${probed.value} is below required ${required}`,
          userMessage: `ripgrep 版本过低（${probed.value} < ${required}），请升级后重试`,
          details: {
            binaryPath: found.value.binaryPath,
            found: probed.value,
            required,
          },
        }),
      );
    }
    return ok({
      binaryPath: found.value.binaryPath,
      version: probed.value,
      source: found.value.source,
    });
  }

  private async *streamHits(
    binaryPath: string,
    opts: RgSearchOpts,
  ): AsyncGenerator<RgHit, void, unknown> {
    const child = this.spawnImpl(binaryPath, buildRgSearchArgs(opts), childSpawnOptions(opts));
    const stdout = child.stdout;
    if (stdout === null) {
      child.kill();
      throw new RetrievalInternalError({
        message: 'ripgrep child process was spawned without a stdout pipe',
        details: { binaryPath },
      });
    }
    const closed = trackChildClose(child);
    const stderrText = collectCappedSafely(child.stderr, MAX_CAPTURED_BYTES);
    // 超时兜底：rg 在超大仓 / 病态正则下可能长时间不产出，必须能主动终止
    const timeoutMs = opts.timeoutMs;
    let timedOut = false;
    const timer =
      timeoutMs !== undefined && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill();
          }, timeoutMs)
        : null;
    // 回调里赋值，TS 不跨闭包窄化 → 用 holder 承接 summary 统计
    const holder: { stats: RgSearchStats | null } = { stats: null };
    try {
      const limit = opts.maxResults;
      let matches = 0;
      for await (const hit of parseRgJsonStream(stdout, (s) => {
        holder.stats = s;
      })) {
        yield hit;
        // 上下文行不占 maxResults 配额（只有真正命中才计数）
        if (hit.isContext === true) continue;
        matches += 1;
        if (limit !== undefined && matches >= limit) {
          child.kill(); // 命中上限即刻终止子进程，不做无谓的全量扫描
          return;
        }
      }
      // 正常走完先停表，避免「刚好在超时点完成」被误判为超时
      if (timer !== null) clearTimeout(timer);
      if (timedOut) throw rgTimeoutError(binaryPath, timeoutMs ?? 0);
      assertRgCompleted(binaryPath, await closed, await stderrText);
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (!child.killed) child.kill();
      // summary 只在完整扫描时出现；提前 kill / 消费方 break 均标记 complete=false
      opts.onStats?.(holder.stats ?? { complete: false });
    }
  }
}

export const RG_ADAPTER_FACTORY: RgAdapterFactory = {
  create(opts) {
    return new RipgrepAdapter(opts ?? {});
  },
};
