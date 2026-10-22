import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { isErr, isOk, type ShanhaiError } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as rgModule from './ripgrep.ts';
import {
  buildRgSearchArgs,
  byteOffsetToColumn,
  compareRgVersions,
  defaultWellKnownPaths,
  detectPlatform,
  findRgInPath,
  locateRipgrep,
  parseRgJsonLine,
  parseRgJsonStream,
  parseRgVersionOutput,
  pathSearchDirs,
  RG_ADAPTER_FACTORY,
  type RgHit,
  type RgSpawn,
  RipgrepAdapter,
  rgBinaryName,
  splitCompleteLines,
  stripLineTerminator,
} from './ripgrep.ts';

const FAKE_VERSION_STDOUT =
  'ripgrep 15.0.0 (rev 3a612f88b8)\n\nfeatures:+pcre2\nsimd(runtime):+SSE2,+SSSE3,+AVX2\n';

// ─── 测试脚手架 ──────────────────────────────────────────────

/** 构造一行 rg --json 的 match 消息（start 为行内 UTF-8 字节偏移；'b64:' 前缀走 bytes 分支） */
function matchLine(file: string, lineNumber: number, text: string, start: number): string {
  const path = file.startsWith('b64:') ? { bytes: file.slice(4) } : { text: file };
  const lines = text.startsWith('b64:') ? { bytes: text.slice(4) } : { text: `${text}\n` };
  return `${JSON.stringify({
    type: 'match',
    data: {
      path,
      lines,
      line_number: lineNumber,
      absolute_offset: 0,
      submatches: [{ match: { text: 'm' }, start, end: start + 1 }],
    },
  })}\n`;
}

function nonMatchLine(type: 'begin' | 'end' | 'summary'): string {
  return `${JSON.stringify({ type, data: { path: { text: 'a.ts' } } })}\n`;
}

interface RgScript {
  chunks?: string[];
  stderr?: string;
  code?: number;
  spawnError?: Error;
  /** true：不自动写 stdout / 不发 close，由测试手动驱动（验证增量产出） */
  manual?: boolean;
}

interface SpawnCall {
  command: string;
  args: string[];
  options: SpawnOptions;
}

interface FakeChildHandle {
  child: ChildProcess;
  stdout: PassThrough;
  stderr: PassThrough;
  killCount: () => number;
}

interface FakeRg {
  spawnImpl: RgSpawn;
  calls: SpawnCall[];
  handles: FakeChildHandle[];
}

function makeFakeChild(script: RgScript): FakeChildHandle {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let kills = 0;
  let killed = false;
  Object.defineProperty(emitter, 'killed', { get: () => killed, configurable: true });
  const child = Object.assign(emitter, {
    stdout,
    stderr,
    pid: 4321,
    kill: () => {
      kills += 1;
      if (!killed) {
        killed = true;
        // 真实子进程被杀后 stdout/stderr 会 EOF 并触发 close；fake 同步模拟，
        //   超时路径才能从 for-await 中退出
        stdout.end();
        stderr.end();
        queueMicrotask(() => emitter.emit('close', null, null));
      }
      return true;
    },
  }) as unknown as ChildProcess;
  // 事件一律在监听器挂好之后（下一个微任务）再发，模拟真实子进程的异步性
  queueMicrotask(() => {
    if (script.manual === true) return;
    if (script.spawnError !== undefined) {
      emitter.emit('error', script.spawnError);
      stdout.end();
      stderr.end();
      emitter.emit('close', null, null);
      return;
    }
    for (const chunk of script.chunks ?? []) stdout.write(chunk);
    if (script.stderr !== undefined) stderr.write(script.stderr);
    stdout.end();
    stderr.end();
    emitter.emit('close', script.code ?? 0, null);
  });
  return { child, stdout, stderr, killCount: () => kills };
}

/** fake spawn：`--version` 走版本脚本，其余走检索脚本 */
function makeFakeRg(searchScript: RgScript, versionScript?: RgScript): FakeRg {
  const calls: SpawnCall[] = [];
  const handles: FakeChildHandle[] = [];
  const spawnImpl: RgSpawn = (command, args, options) => {
    calls.push({ command, args: [...args], options });
    const script = args.includes('--version')
      ? (versionScript ?? { chunks: [FAKE_VERSION_STDOUT], code: 0 })
      : searchScript;
    const handle = makeFakeChild(script);
    handles.push(handle);
    return handle.child;
  };
  return { spawnImpl, calls, handles };
}

/** 让 locate() 必然命中一个真实存在的文件（不真正执行它，spawn 已被替换） */
function envPointingAtNode(): NodeJS.ProcessEnv {
  return { SHANHAI_RG_PATH: process.execPath };
}

async function drain(
  stream: AsyncIterable<RgHit> | Promise<AsyncIterable<RgHit>>,
): Promise<RgHit[]> {
  const hits: RgHit[] = [];
  for await (const hit of await stream) hits.push(hit);
  return hits;
}

async function captureError(promise: Promise<unknown>): Promise<ShanhaiError | null> {
  try {
    await promise;
    return null;
  } catch (e) {
    return e as ShanhaiError;
  }
}

// ─── 1. 定位：env > well-known > PATH fallback ───────────────

describe('locateRipgrep 三层定位', () => {
  let dir: string;
  let binPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-rg-locator-'));
    binPath = join(dir, rgBinaryName(detectPlatform()));
    writeFileSync(binPath, 'not a real binary');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('env 层：SHANHAI_RG_PATH 指向存在的文件 → source=env', () => {
    const r = locateRipgrep({
      env: { SHANHAI_RG_PATH: binPath, PATH: '' },
      wellKnownPaths: [],
      pathDirs: [],
    });
    expect(isOk(r)).toBe(true);
    if (isOk(r)) {
      expect(r.value).toEqual({ binaryPath: binPath, version: 'unknown', source: 'env' });
    }
  });

  it('env 层路径不存在时继续下探，不被死路径卡住', () => {
    const r = locateRipgrep({
      env: { SHANHAI_RG_PATH: join(dir, 'missing-rg') },
      wellKnownPaths: [join(dir, 'also-missing'), binPath],
      pathDirs: [],
    });
    expect(isOk(r)).toBe(true);
    if (isOk(r)) expect(r.value.source).toBe('well-known');
  });

  it('well-known 层：按声明顺序取第一个存在的路径', () => {
    const second = join(dir, 'second-rg');
    writeFileSync(second, 'x');
    const r = locateRipgrep({ env: {}, wellKnownPaths: [join(dir, 'nope'), second], pathDirs: [] });
    if (isOk(r)) {
      expect(r.value.binaryPath).toBe(second);
      expect(r.value.source).toBe('well-known');
    } else {
      expect.unreachable('well-known 路径存在时应定位成功');
    }
  });

  it('PATH fallback 层：从 env.PATH 切分目录并定位二进制 → source=fallback', () => {
    const r = locateRipgrep({
      env: { PATH: join(dir, 'empty') + delimiter + dir },
      wellKnownPaths: [],
    });
    expect(isOk(r)).toBe(true);
    if (isOk(r)) {
      expect(r.value.binaryPath).toBe(binPath);
      expect(r.value.source).toBe('fallback');
    }
  });

  it('三层全落空 → err(E_RG_NOT_FOUND)，且从不抛异常', () => {
    const r = locateRipgrep({
      env: {},
      wellKnownPaths: [join(dir, 'nope')],
      pathDirs: [`${dir}x`],
    });
    expect(isErr(r)).toBe(true);
    if (isErr(r)) {
      expect(r.error.code).toBe('E_RG_NOT_FOUND');
      expect(r.error.userMessage).toContain('ripgrep');
      expect(r.error.details).toMatchObject({ envVar: 'SHANHAI_RG_PATH' });
    }
  });

  it('自定义 envVar 生效', () => {
    const r = locateRipgrep({
      envVar: 'MY_RG',
      env: { MY_RG: binPath },
      wellKnownPaths: [],
      pathDirs: [],
    });
    if (isOk(r)) expect(r.value.source).toBe('env');
    else expect.unreachable('自定义 envVar 应被读取');
  });

  it('defaultWellKnownPaths 对六平台都非空，且 win32 用 .exe', () => {
    const platforms = [
      'linux-x64',
      'linux-arm64',
      'darwin-x64',
      'darwin-arm64',
      'win32-x64',
      'win32-arm64',
    ] as const;
    for (const p of platforms) {
      expect(defaultWellKnownPaths(p).length).toBeGreaterThan(0);
    }
    expect(defaultWellKnownPaths('win32-x64').every((p) => p.endsWith('rg.exe'))).toBe(true);
    expect(rgBinaryName('darwin-arm64')).toBe('rg');
  });

  it('findRgInPath 在没有二进制的目录里返回 null', () => {
    const empty = join(dir, 'empty-bin-dir');
    expect(findRgInPath(rgBinaryName(detectPlatform()), [empty, `${dir}-missing`])).toBeNull();
    expect(findRgInPath(rgBinaryName(detectPlatform()), [])).toBeNull();
    expect(findRgInPath(rgBinaryName(detectPlatform()), [dir])).toBe(binPath);
  });
});

describe('pathSearchDirs', () => {
  it('按平台分隔符切分 PATH，剥引号、丢空条目', () => {
    const raw = [`"C:\\tools rg"`, '', '  ', '/usr/bin'].join(delimiter);
    expect(pathSearchDirs({ env: { PATH: raw } })).toEqual(['C:\\tools rg', '/usr/bin']);
  });

  it('PATH 缺失或为空时返回空数组', () => {
    expect(pathSearchDirs({ env: {} })).toEqual([]);
    expect(pathSearchDirs({ env: { PATH: '' } })).toEqual([]);
  });

  it('pathDirs 显式注入时优先于 env.PATH', () => {
    expect(pathSearchDirs({ env: { PATH: '/from-env' }, pathDirs: ['/injected'] })).toEqual([
      '/injected',
    ]);
  });
});

// ─── 2. 版本探测：解析与比较 ─────────────────────────────────

describe('rg 版本解析与比较', () => {
  it('parseRgVersionOutput 从 rg --version 首行取三段版本号', () => {
    expect(parseRgVersionOutput(FAKE_VERSION_STDOUT)).toBe('15.0.0');
    expect(parseRgVersionOutput('ripgrep 14.1.1\n')).toBe('14.1.1');
    expect(parseRgVersionOutput('ripgrep 13.0.0-rc2 (rev abc)\n')).toBe('13.0.0-rc2');
  });

  it('非 ripgrep 输出解析为 null（用于拒绝假二进制）', () => {
    expect(parseRgVersionOutput('node.js v22.0.0\n')).toBeNull();
    expect(parseRgVersionOutput('')).toBeNull();
    expect(parseRgVersionOutput('ripgrep\n')).toBeNull();
  });

  it('compareRgVersions 按三段数值比较', () => {
    expect(compareRgVersions('15.0.0', '14.1.1')).toBe(1);
    expect(compareRgVersions('14.1.1', '15.0.0')).toBe(-1);
    expect(compareRgVersions('14.1.1', '14.1.1')).toBe(0);
    expect(compareRgVersions('14.0.10', '14.0.9')).toBe(1);
    expect(compareRgVersions('14', '14.0.0')).toBe(0);
    expect(compareRgVersions('13.0.0-rc2', '13.0.0')).toBe(0);
  });
});

// ─── 3. argv 构造 ───────────────────────────────────────────

describe('buildRgSearchArgs', () => {
  it('固定带 --json --no-config --stats，并用 -- 分隔 pattern 与路径', () => {
    expect(buildRgSearchArgs({ pattern: 'foo', paths: ['/ws'] })).toEqual([
      '--json',
      '--no-config',
      '--stats',
      '--',
      'foo',
      '/ws',
    ]);
  });

  it('paths 为空时回落到当前目录 "."', () => {
    expect(buildRgSearchArgs({ pattern: 'foo', paths: [] })).toEqual([
      '--json',
      '--no-config',
      '--stats',
      '--',
      'foo',
      '.',
    ]);
  });

  it('开关映射：--ignore-case / --fixed-strings / --glob（可多个）', () => {
    expect(
      buildRgSearchArgs({
        pattern: 'Foo',
        paths: ['/ws', '/ws2'],
        glob: ['*.ts', '!*.test.ts'],
        caseInsensitive: true,
        fixedStrings: true,
      }),
    ).toEqual([
      '--json',
      '--no-config',
      '--stats',
      '--ignore-case',
      '--fixed-strings',
      '--glob',
      '*.ts',
      '--glob',
      '!*.test.ts',
      '--',
      'Foo',
      '/ws',
      '/ws2',
    ]);
  });

  it('contextLines 映射为 --context（上限 20）', () => {
    expect(buildRgSearchArgs({ pattern: 'a', paths: ['.'], contextLines: 3 })).toContain(
      '--context',
    );
    expect(buildRgSearchArgs({ pattern: 'a', paths: ['.'], contextLines: 3 })).toContain('3');
    expect(buildRgSearchArgs({ pattern: 'a', paths: ['.'], contextLines: 0 })).not.toContain(
      '--context',
    );
    const args = buildRgSearchArgs({ pattern: 'a', paths: ['.'], contextLines: 999 });
    expect(args[args.indexOf('--context') + 1]).toBe('20');
  });

  it('不使用 rg 不存在的 --case-insensitive（该 flag 会让 rg 退出码 2）', () => {
    expect(buildRgSearchArgs({ pattern: 'a', paths: ['.'], caseInsensitive: true })).not.toContain(
      '--case-insensitive',
    );
  });

  it('maxResults 是全局上限（不映射为 rg 的 per-file --max-count）', () => {
    expect(buildRgSearchArgs({ pattern: 'a', paths: ['.'], maxResults: 3 })).not.toContain(
      '--max-count',
    );
  });

  it('以 - 开头的 pattern 落在 -- 之后，不会被当成开关', () => {
    const args = buildRgSearchArgs({ pattern: '-weird', paths: ['.'] });
    expect(args.indexOf('--')).toBeLessThan(args.indexOf('-weird'));
  });
});

// ─── 4. --json 单行解析 ─────────────────────────────────────

describe('parseRgJsonLine', () => {
  it('match 消息 → file/line/column/text（text 去掉行尾换行）', () => {
    const hits = parseRgJsonLine(matchLine('src/a.ts', 12, 'export const foo = 1;', 13));
    expect(hits).toEqual([
      { file: 'src/a.ts', line: 12, column: 14, text: 'export const foo = 1;' },
    ]);
  });

  it('begin/end/summary 消息不产出命中', () => {
    expect(parseRgJsonLine(nonMatchLine('begin'))).toEqual([]);
    expect(parseRgJsonLine(nonMatchLine('end'))).toEqual([]);
    expect(parseRgJsonLine(nonMatchLine('summary'))).toEqual([]);
  });

  it('空行、注释行、损坏 JSON 一律忽略（真实故障由退出码抛出）', () => {
    expect(parseRgJsonLine('')).toEqual([]);
    expect(parseRgJsonLine('   ')).toEqual([]);
    expect(parseRgJsonLine('rg: some warning')).toEqual([]);
    expect(parseRgJsonLine('{"type":"match","data":')).toEqual([]);
    expect(parseRgJsonLine('{"type":"match"}')).toEqual([]);
  });

  it('path/lines 为 base64 bytes 时正确解码（非 UTF-8 文件名场景）', () => {
    const file = `b64:${Buffer.from('weird- name.ts', 'utf8').toString('base64')}`;
    const line = `b64:${Buffer.from('const x = 1;\n', 'utf8').toString('base64')}`;
    const hits = parseRgJsonLine(matchLine(file, 3, line, 6));
    expect(hits).toEqual([{ file: 'weird- name.ts', line: 3, column: 7, text: 'const x = 1;' }]);
  });

  it('submatches 缺失或为空时列号回落为 1', () => {
    const noSub = JSON.stringify({
      type: 'match',
      data: { path: { text: 'a.ts' }, lines: { text: 'abc\n' }, line_number: 1 },
    });
    expect(parseRgJsonLine(noSub)).toEqual([{ file: 'a.ts', line: 1, column: 1, text: 'abc' }]);
    const emptySub = JSON.stringify({
      type: 'match',
      data: { path: { text: 'a.ts' }, lines: { text: 'abc\n' }, line_number: 1, submatches: [] },
    });
    expect(parseRgJsonLine(emptySub)[0]?.column).toBe(1);
  });

  it('行号缺失时回落为 0，不产出 NaN', () => {
    const raw = JSON.stringify({
      type: 'match',
      data: {
        path: { text: 'a.ts' },
        lines: { text: 'abc\n' },
        submatches: [{ start: 1, end: 2 }],
      },
    });
    expect(parseRgJsonLine(raw)[0]?.line).toBe(0);
  });

  it('CRLF 行尾同时剥掉 \\r 与 \\n', () => {
    const raw = JSON.stringify({
      type: 'match',
      data: {
        path: { text: 'a.ts' },
        lines: { text: 'const a = 1;\r\n' },
        line_number: 1,
        submatches: [{ start: 0, end: 5 }],
      },
    });
    expect(parseRgJsonLine(raw)[0]?.text).toBe('const a = 1;');
  });

  it('context 消息产出 isContext=true 的上下文行', () => {
    const raw = JSON.stringify({
      type: 'context',
      data: {
        path: { text: 'a.ts' },
        lines: { text: 'ctx line\n' },
        line_number: 7,
        submatches: [],
      },
    });
    expect(parseRgJsonLine(raw)).toEqual([
      { file: 'a.ts', line: 7, column: 1, text: 'ctx line', isContext: true },
    ]);
  });
});

describe('byteOffsetToColumn / stripLineTerminator / splitCompleteLines', () => {
  it('纯 ASCII 行：字节偏移 + 1 即字符列号', () => {
    expect(byteOffsetToColumn('export function beta() {}', 16)).toBe(17);
    expect(byteOffsetToColumn('abc', 0)).toBe(1);
    expect(byteOffsetToColumn('abc', -3)).toBe(1);
  });

  it('含中文的行：字节偏移换算为字符列号（rg 实测 start=26 → 第 19 列）', () => {
    const line = 'const msg = "山海编码 start";';
    expect(byteOffsetToColumn(line, 26)).toBe(19);
    expect(byteOffsetToColumn(line, 13)).toBe(14);
  });

  it('stripLineTerminator 处理 \\n / \\r\\n / 无换行', () => {
    expect(stripLineTerminator('a\n')).toBe('a');
    expect(stripLineTerminator('a\r\n')).toBe('a');
    expect(stripLineTerminator('a')).toBe('a');
    expect(stripLineTerminator('')).toBe('');
  });

  it('splitCompleteLines 只在完整行上切分，残行留在 rest', () => {
    expect(splitCompleteLines('a\nb\nc')).toEqual({ lines: ['a', 'b'], rest: 'c' });
    expect(splitCompleteLines('a\n')).toEqual({ lines: ['a'], rest: '' });
    expect(splitCompleteLines('')).toEqual({ lines: [], rest: '' });
  });
});

describe('parseRgJsonStream（跨 chunk 增量解码）', () => {
  it('JSON 行被任意切断仍可解析', async () => {
    const full = `${matchLine('a.ts', 1, 'const alpha = 1;', 6)}${matchLine('a.ts', 2, 'alpha again', 0)}${nonMatchLine('summary')}`;
    const stdout = new PassThrough();
    const collected = drain(parseRgJsonStream(stdout));
    // 逐字节喂入，最大化 chunk 边界的破坏力
    for (const byte of Buffer.from(full, 'utf8')) stdout.write(Buffer.from([byte]));
    stdout.end();
    const hits = await collected;
    expect(hits).toEqual([
      { file: 'a.ts', line: 1, column: 7, text: 'const alpha = 1;' },
      { file: 'a.ts', line: 2, column: 1, text: 'alpha again' },
    ]);
  });

  it('多字节字符被切在中间时不会变成 U+FFFD', async () => {
    const line = matchLine('zh.ts', 2, 'const msg = "山海编码 start";', 26);
    const buf = Buffer.from(line, 'utf8');
    const cut = buf.indexOf(Buffer.from('山', 'utf8')) + 1; // 落在「山」的第二个字节后
    const stdout = new PassThrough();
    const collected = drain(parseRgJsonStream(stdout));
    stdout.write(buf.subarray(0, cut));
    stdout.write(buf.subarray(cut));
    stdout.end();
    const hits = await collected;
    expect(hits[0]?.text).toBe('const msg = "山海编码 start";');
    expect(hits[0]?.text).not.toContain('\uFFFD');
    expect(hits[0]?.column).toBe(19);
  });

  it('末行无换行也能解析', async () => {
    const stdout = new PassThrough();
    const collected = drain(parseRgJsonStream(stdout));
    stdout.write(matchLine('a.ts', 1, 'tail', 0).trimEnd());
    stdout.end();
    expect(await collected).toEqual([{ file: 'a.ts', line: 1, column: 1, text: 'tail' }]);
  });
});

// ─── 5. RipgrepAdapter（fake spawn：定位 + 探测 + 检索 + 错误路径）───

describe('RipgrepAdapter 定位与版本探测', () => {
  it('locate() 用 rg --version 的真实输出填充 version，并保留定位来源', async () => {
    const fake = makeFakeRg({ chunks: [], code: 1 });
    const adapter = new RipgrepAdapter({ env: envPointingAtNode(), spawnImpl: fake.spawnImpl });
    const r = await adapter.locate();
    expect(isOk(r)).toBe(true);
    if (isOk(r)) {
      expect(r.value.version).toBe('15.0.0');
      expect(r.value.source).toBe('env');
      expect(r.value.binaryPath).toBe(process.execPath);
    }
    expect(fake.calls[0]?.args).toEqual(['--version']);
    expect(fake.calls[0]?.options).toMatchObject({ windowsHide: true });
  });

  it('locate() 结果按实例缓存：多次调用只探测一次', async () => {
    const fake = makeFakeRg({ chunks: [], code: 1 });
    const adapter = new RipgrepAdapter({ env: envPointingAtNode(), spawnImpl: fake.spawnImpl });
    await adapter.locate();
    await adapter.locate();
    expect(await adapter.version()).toBe('15.0.0');
    expect(fake.calls).toHaveLength(1);
  });

  it('version() 返回真实版本号，不再是占位串', async () => {
    const fake = makeFakeRg({ chunks: [], code: 1 });
    const adapter = new RipgrepAdapter({ env: envPointingAtNode(), spawnImpl: fake.spawnImpl });
    const v = await adapter.version();
    expect(v).toBe('15.0.0');
    expect(v).not.toBe('0.0.0-placeholder');
    expect(v).not.toBe('unknown');
  });

  it('minSupportedVersion 高于实际版本 → err(E_RG_VERSION_INCOMPATIBLE)', async () => {
    const fake = makeFakeRg({ chunks: [], code: 1 });
    const adapter = new RipgrepAdapter({
      env: envPointingAtNode(),
      spawnImpl: fake.spawnImpl,
      minSupportedVersion: '99.0.0',
    });
    const r = await adapter.locate();
    expect(isErr(r)).toBe(true);
    if (isErr(r)) {
      expect(r.error.code).toBe('E_RG_VERSION_INCOMPATIBLE');
      expect(r.error.details).toMatchObject({ found: '15.0.0', required: '99.0.0' });
    }
    await expect(captureError(adapter.version())).resolves.toMatchObject({
      code: 'E_RG_VERSION_INCOMPATIBLE',
    });
  });

  it('minSupportedVersion 低于或等于实际版本 → ok', async () => {
    for (const min of ['14.0.0', '15.0.0']) {
      const fake = makeFakeRg({ chunks: [], code: 1 });
      const adapter = new RipgrepAdapter({
        env: envPointingAtNode(),
        spawnImpl: fake.spawnImpl,
        minSupportedVersion: min,
      });
      expect(isOk(await adapter.locate())).toBe(true);
    }
  });

  it('--version 输出不含版本行 → err(E_RG_NOT_FOUND)（拒绝把别的二进制当 rg）', async () => {
    const fake = makeFakeRg({ chunks: [], code: 1 }, { chunks: ['node.js v22.22.3\n'], code: 0 });
    const adapter = new RipgrepAdapter({ env: envPointingAtNode(), spawnImpl: fake.spawnImpl });
    const r = await adapter.locate();
    expect(isErr(r)).toBe(true);
    if (isErr(r)) {
      expect(r.error.code).toBe('E_RG_NOT_FOUND');
      expect(r.error.details).toMatchObject({ stdout: 'node.js v22.22.3\n' });
    }
  });

  it('--version 非零退出 → err(E_RG_NOT_FOUND)，带 exitCode 与 stderr', async () => {
    const fake = makeFakeRg(
      { chunks: [], code: 1 },
      { chunks: [''], stderr: 'broken binary\n', code: 3 },
    );
    const adapter = new RipgrepAdapter({ env: envPointingAtNode(), spawnImpl: fake.spawnImpl });
    const r = await adapter.locate();
    expect(isErr(r)).toBe(true);
    if (isErr(r)) {
      expect(r.error.code).toBe('E_RG_NOT_FOUND');
      expect(r.error.details).toMatchObject({ exitCode: 3, stderr: 'broken binary\n' });
    }
  });

  it('spawn 失败（ENOENT）→ err(E_RG_NOT_FOUND)，details.reason 带回 errno', async () => {
    const enoent = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    const fake = makeFakeRg({ chunks: [], code: 1 }, { spawnError: enoent });
    const adapter = new RipgrepAdapter({ env: envPointingAtNode(), spawnImpl: fake.spawnImpl });
    const r = await adapter.locate();
    expect(isErr(r)).toBe(true);
    if (isErr(r)) {
      expect(r.error.code).toBe('E_RG_NOT_FOUND');
      expect(r.error.details).toMatchObject({ reason: 'ENOENT' });
      expect(r.error.cause).toBe(enoent);
    }
  });

  it('定位失败时 version()/search() 直接抛 ShanhaiError，不静默降级', async () => {
    const fake = makeFakeRg({ chunks: [], code: 1 });
    const adapter = new RipgrepAdapter({
      env: {},
      wellKnownPaths: [],
      pathDirs: [],
      spawnImpl: fake.spawnImpl,
    });
    await expect(captureError(adapter.version())).resolves.toMatchObject({
      code: 'E_RG_NOT_FOUND',
    });
    const searchError = await captureError(adapter.search({ pattern: 'x', paths: ['.'] }));
    expect(searchError?.code).toBe('E_RG_NOT_FOUND');
    expect(fake.calls).toHaveLength(0);
  });
});

describe('RipgrepAdapter 检索（--json 流式）', () => {
  const twoHits =
    matchLine('src/a.ts', 1, 'const alpha = 1;', 6) + matchLine('src/b.ts', 7, 'alpha.beta()', 0);

  it('产出解析后的 RgHit，并把 argv/cwd 原样交给 spawn', async () => {
    const fake = makeFakeRg({ chunks: [twoHits], code: 0 });
    const adapter = new RipgrepAdapter({ env: envPointingAtNode(), spawnImpl: fake.spawnImpl });
    const hits = await drain(
      await adapter.search({ pattern: 'alpha', paths: ['/ws/src'], glob: ['*.ts'], cwd: '/ws' }),
    );
    expect(hits).toEqual([
      { file: 'src/a.ts', line: 1, column: 7, text: 'const alpha = 1;' },
      { file: 'src/b.ts', line: 7, column: 1, text: 'alpha.beta()' },
    ]);
    const searchCall = fake.calls.at(-1);
    expect(searchCall?.command).toBe(process.execPath);
    expect(searchCall?.args).toEqual([
      '--json',
      '--no-config',
      '--stats',
      '--glob',
      '*.ts',
      '--',
      'alpha',
      '/ws/src',
    ]);
    expect(searchCall?.options).toMatchObject({ cwd: '/ws', windowsHide: true });
  });

  it('退出码 1（无命中）→ 空结果且不抛错', async () => {
    const fake = makeFakeRg({ chunks: [nonMatchLine('summary')], code: 1 });
    const adapter = new RipgrepAdapter({ env: envPointingAtNode(), spawnImpl: fake.spawnImpl });
    await expect(drain(await adapter.search({ pattern: 'nope', paths: ['.'] }))).resolves.toEqual(
      [],
    );
  });

  it('退出码 ≥2 → 抛 E_RETRIEVAL_INTERNAL，details 带 exitCode 与 stderr', async () => {
    const fake = makeFakeRg({ chunks: [''], stderr: 'rg: regex parse error\n', code: 2 });
    const adapter = new RipgrepAdapter({ env: envPointingAtNode(), spawnImpl: fake.spawnImpl });
    const error = await captureError(
      drain(await adapter.search({ pattern: '(bad', paths: ['.'] })),
    );
    expect(error?.code).toBe('E_RETRIEVAL_INTERNAL');
    expect(error?.details).toMatchObject({ exitCode: 2 });
    expect(String(error?.details?.['stderr'])).toContain('regex parse error');
  });

  it('检索阶段 spawn 失败 → 抛 E_RG_NOT_FOUND（不返回空流）', async () => {
    const fake = makeFakeRg({
      spawnError: Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }),
    });
    const adapter = new RipgrepAdapter({ env: envPointingAtNode(), spawnImpl: fake.spawnImpl });
    const error = await captureError(drain(await adapter.search({ pattern: 'x', paths: ['.'] })));
    expect(error?.code).toBe('E_RG_NOT_FOUND');
    expect(error?.details).toMatchObject({ reason: 'EACCES' });
  });

  it('maxResults 是全局上限：命中即截断并 kill 子进程', async () => {
    const five = Array.from({ length: 5 }, (_, i) =>
      matchLine('a.ts', i + 1, `alpha ${i}`, 0),
    ).join('');
    const fake = makeFakeRg({ chunks: [five], code: 0 });
    const adapter = new RipgrepAdapter({ env: envPointingAtNode(), spawnImpl: fake.spawnImpl });
    let stats: { complete: boolean } | undefined;
    const hits = await drain(
      await adapter.search({
        pattern: 'alpha',
        paths: ['.'],
        maxResults: 2,
        onStats: (s) => {
          stats = s;
        },
      }),
    );
    expect(hits).toHaveLength(2);
    expect(hits.map((h) => h.line)).toEqual([1, 2]);
    // 恰好一次 kill：来自命中上限（finally 因 killed=true 不再重复 kill）
    expect(fake.handles.at(-1)?.killCount()).toBe(1);
    // 提前 kill 时没有 summary → complete=false
    expect(stats).toEqual({ complete: false });
  });

  it('summary 里的 --stats 通过 onStats 回调带回真实总数', async () => {
    const summary = `${JSON.stringify({
      type: 'summary',
      data: { stats: { matched_lines: 9, matched_files: 3 } },
    })}\n`;
    const fake = makeFakeRg({ chunks: [`${matchLine('a.ts', 1, 'alpha', 0)}${summary}`], code: 0 });
    const adapter = new RipgrepAdapter({ env: envPointingAtNode(), spawnImpl: fake.spawnImpl });
    let stats: unknown;
    const hits = await drain(
      await adapter.search({
        pattern: 'alpha',
        paths: ['.'],
        onStats: (s) => {
          stats = s;
        },
      }),
    );
    expect(hits).toHaveLength(1);
    expect(stats).toEqual({ complete: true, matchedLines: 9, matchedFiles: 3 });
  });

  it('context 消息进入流且标记 isContext，不占 maxResults 配额', async () => {
    const contextLine = `${JSON.stringify({
      type: 'context',
      data: {
        path: { text: 'a.ts' },
        lines: { text: 'before\n' },
        line_number: 1,
        submatches: [],
      },
    })}\n`;
    const fake = makeFakeRg({
      chunks: [`${contextLine}${matchLine('a.ts', 2, 'alpha', 0)}`],
      code: 0,
    });
    const adapter = new RipgrepAdapter({ env: envPointingAtNode(), spawnImpl: fake.spawnImpl });
    const hits = await drain(
      await adapter.search({ pattern: 'alpha', paths: ['.'], maxResults: 1, contextLines: 1 }),
    );
    expect(hits).toEqual([
      { file: 'a.ts', line: 1, column: 1, text: 'before', isContext: true },
      { file: 'a.ts', line: 2, column: 1, text: 'alpha' },
    ]);
  });

  it('timeoutMs 到期 kill 子进程并抛 E_RETRIEVAL_INTERNAL(reason=timeout)', async () => {
    const fake = makeFakeRg({ manual: true });
    const adapter = new RipgrepAdapter({ env: envPointingAtNode(), spawnImpl: fake.spawnImpl });
    const error = await captureError(
      drain(await adapter.search({ pattern: 'x', paths: ['.'], timeoutMs: 20 })),
    );
    expect(error?.code).toBe('E_RETRIEVAL_INTERNAL');
    expect(error?.details).toMatchObject({ reason: 'timeout', timeoutMs: 20 });
    expect(fake.handles.at(-1)?.killCount()).toBe(1);
  });

  it('消费者提前 break 时子进程被回收（finally kill）', async () => {
    const fake = makeFakeRg({ chunks: [twoHits], code: 0 });
    const adapter = new RipgrepAdapter({ env: envPointingAtNode(), spawnImpl: fake.spawnImpl });
    const stream = await adapter.search({ pattern: 'alpha', paths: ['.'] });
    let seen = 0;
    for await (const _hit of stream) {
      seen += 1;
      break;
    }
    expect(seen).toBe(1);
    expect(fake.handles.at(-1)?.killCount()).toBeGreaterThan(0);
  });

  it('stdout 分多块到达时保持增量产出（不是一次性缓冲）', async () => {
    const fake = makeFakeRg({ manual: true });
    const adapter = new RipgrepAdapter({ env: envPointingAtNode(), spawnImpl: fake.spawnImpl });
    const stream = await adapter.search({ pattern: 'alpha', paths: ['.'] });
    const iterator = stream[Symbol.asyncIterator]();
    // 首个 next() 才会真正 spawn 检索子进程（generator 惰性启动）
    let pending = iterator.next();
    const child = fake.handles.at(-1);
    expect(child).toBeDefined();
    expect(fake.calls.at(-1)?.args[0]).toBe('--json');
    const received: RgHit[] = [];
    for (const line of twoHits.split('\n').filter((l) => l !== '')) {
      child?.stdout.write(`${line}\n`);
      const next = await pending;
      expect(next.done).toBe(false);
      if (next.done !== true) received.push(next.value);
      pending = iterator.next();
    }
    expect(received).toHaveLength(2);
    // 真实进程退出时 stdout/stderr 都会 EOF，这里同样收口两条管道
    child?.stdout.end();
    child?.stderr.end();
    child?.child.emit('close', 0, null);
    expect((await pending).done).toBe(true);
  });

  it('RG_ADAPTER_FACTORY.create() 产出可用的真实适配器（默认 spawn）', () => {
    const adapter = RG_ADAPTER_FACTORY.create({ env: {}, wellKnownPaths: [], pathDirs: [] });
    expect(adapter).toBeInstanceOf(RipgrepAdapter);
    expect(typeof adapter.search).toBe('function');
    expect(typeof adapter.version).toBe('function');
  });
});

// ─── 6. 负向断言：占位实现不得回归（QQ-0006(c)）─────────────────

describe('占位实现回归防线', () => {
  it('模块不再导出任何 NOOP / 占位适配器工厂', () => {
    expect(Object.keys(rgModule).filter((k) => k.toUpperCase().includes('NOOP'))).toEqual([]);
    expect(Object.keys(rgModule)).toContain('RG_ADAPTER_FACTORY');
  });

  it('RG_ADAPTER_FACTORY 的 version() 不再是占位串', async () => {
    const fake = makeFakeRg({ chunks: [], code: 1 });
    const adapter = RG_ADAPTER_FACTORY.create({
      env: envPointingAtNode(),
      spawnImpl: fake.spawnImpl,
    });
    expect(await adapter.version()).not.toBe('0.0.0-placeholder');
  });

  it('有命中数据时 search() 必然产出（杜绝空 generator 静默返回）', async () => {
    const fake = makeFakeRg({ chunks: [matchLine('a.ts', 1, 'alpha', 0)], code: 0 });
    const adapter = RG_ADAPTER_FACTORY.create({
      env: envPointingAtNode(),
      spawnImpl: fake.spawnImpl,
    });
    const hits = await drain(await adapter.search({ pattern: 'alpha', paths: ['.'] }));
    expect(hits.length).toBeGreaterThan(0);
  });
});
