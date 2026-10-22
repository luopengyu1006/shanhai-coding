// SPEC §8.1 Lexical 通道 · §19 M0-14 验收「三平台可执行」——ripgrep 适配器集成测试
//
// 两组互补：
//   A 组「真实子进程 + 假 rg 脚本」：用 process.execPath 承载一个严格遵循 rg --json 契约的
//     Node 脚本，覆盖真实 OS 管道 / 7 字节切片流式 / 退出码 / kill 语义，跨平台确定性执行。
//     之所以不直接 spawn 假脚本：Windows 无法 CreateProcess 一个 .mjs，而 .cmd/.bat 又被
//     Node ≥20.12（CVE-2024-27980）禁止无 shell spawn；用 node 承载可保持 argv 与真 rg 完全一致。
//   B 组「真实 ripgrep 端到端」：本机可定位到 rg 时执行，断言官方 --json 语义（含中文行字节偏移、
//     glob/-i/--fixed-strings、退出码 1/2、400KB 级输出的多 chunk 流式）与我们的解析完全一致。
//     无 rg 的环境显式 skip（vitest 输出可见），不做假绿。
//
// 夹具按 ADR-0008 在运行时生成于系统临时目录，不提交静态文件。

import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { isOk, type ShanhaiError } from '@shanhai/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  locateRipgrep,
  probeRgVersion,
  type RgHit,
  type RgLocatorOptions,
  type RgSpawn,
  RipgrepAdapter,
} from './ripgrep.ts';

const FAKE_RG_SOURCE = `// 测试夹具：遵循 ripgrep --json 契约的最小实现（运行时生成）
import { once } from 'node:events';

const args = process.argv.slice(2);
const mode = process.env.FAKE_RG_MODE ?? 'ok';
const matches = Number(process.env.FAKE_RG_MATCHES ?? '3');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

process.stdout.on('error', () => {
  // 父进程命中上限后会 kill 我们，管道随即 EPIPE：直接结束即可
  process.exit(0);
});

function finish(code) {
  process.exitCode = code;
  process.stdout.end();
}

function message(value) {
  return JSON.stringify(value) + '\\n';
}

function emitVersion() {
  if (mode === 'nonrg') {
    process.stdout.write('node.js v22.0.0\\n');
    finish(0);
    return;
  }
  if (mode === 'versionfail') {
    process.stderr.write('fake-rg: broken binary\\n');
    finish(3);
    return;
  }
  process.stdout.write('ripgrep 99.1.2 (rev fake-integration)\\n\\nfeatures:+pcre2\\n');
  finish(0);
}

function matchMessages() {
  const out = [message({ type: 'begin', data: { path: { text: 'fake/a.ts' } } })];
  for (let i = 0; i < matches; i += 1) {
    // i=1 是含中文的行：字节偏移与字符列号不同，用来验证父进程的偏移换算
    const text = i === 1 ? 'const 山海 = "编码 alpha";\\n' : 'const alpha' + i + ' = ' + i + ';\\n';
    const start = Buffer.byteLength(text.slice(0, text.indexOf('alpha')), 'utf8');
    out.push(
      message({
        type: 'match',
        data: {
          path: { text: 'fake/a.ts' },
          lines: { text },
          line_number: i + 1,
          absolute_offset: i * 20,
          submatches: [{ match: { text: 'alpha' }, start, end: start + 5 }],
        },
      }),
    );
  }
  out.push(message({ type: 'end', data: { path: { text: 'fake/a.ts' }, binary_offset: null } }));
  out.push(message({ type: 'summary', data: { stats: { matches } } }));
  return out;
}

async function runSearch() {
  const sep = args.indexOf('--');
  const pattern = sep >= 0 ? args[sep + 1] : undefined;
  const contractOk =
    args.includes('--json') && sep >= 0 && typeof pattern === 'string' && pattern.length > 0;
  if (mode === 'badargs' && !contractOk) {
    process.stderr.write('fake-rg: argv contract violated: ' + JSON.stringify(args) + '\\n');
    finish(64);
    return;
  }
  if (mode === 'error') {
    process.stderr.write('rg: regex parse error:\\n    (unclosed\\nerror: unclosed group\\n');
    finish(2);
    return;
  }
  if (mode === 'nomatch') {
    process.stdout.write(message({ type: 'summary', data: { stats: { matches: 0 } } }));
    finish(1);
    return;
  }
  const buffer = Buffer.from(matchMessages().join(''), 'utf8');
  const slow = mode === 'slow';
  // 7 字节切片：刻意把 JSON 行与多字节字符切碎，压测父进程的增量解码与行拼接
  for (let i = 0; i < buffer.length; i += 7) {
    const slice = buffer.subarray(i, i + 7);
    if (!process.stdout.write(slice)) await once(process.stdout, 'drain');
    if (slow && i % 70 === 0) await sleep(2);
  }
  finish(0);
}

if (args.includes('--version')) emitVersion();
else await runSearch();
`;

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

async function waitTerminated(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve_) => {
    child.once('exit', () => resolve_());
    child.once('close', () => resolve_());
  });
}

// ─── A 组：真实子进程 + 假 rg 脚本 ───────────────────────────

describe('集成 A：真实 spawn 假 rg 脚本（跨平台确定性）', () => {
  let dir: string;
  let script: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-rg-fake-'));
    script = join(dir, 'fake-rg.mjs');
    writeFileSync(script, FAKE_RG_SOURCE, 'utf8');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  interface Harness {
    adapter: RipgrepAdapter;
    children: ChildProcess[];
    argvLog: string[][];
  }

  function harness(
    mode: string,
    extraEnv: Record<string, string> = {},
    locator: RgLocatorOptions = {},
  ): Harness {
    const children: ChildProcess[] = [];
    const argvLog: string[][] = [];
    const spawnImpl: RgSpawn = (_command, args, options) => {
      argvLog.push([...args]);
      const child = spawn(process.execPath, [script, ...args], {
        ...options,
        env: { ...process.env, FAKE_RG_MODE: mode, ...extraEnv },
      });
      children.push(child);
      return child;
    };
    // 定位层用真实 existsSync 校验假脚本存在，source='env'
    const adapter = new RipgrepAdapter({ env: { SHANHAI_RG_PATH: script }, ...locator, spawnImpl });
    return { adapter, children, argvLog };
  }

  it('locate()/version() 经真实子进程探测出版本号', async () => {
    const { adapter, argvLog } = harness('ok');
    const located = await adapter.locate();
    expect(isOk(located)).toBe(true);
    if (isOk(located)) {
      expect(located.value.binaryPath).toBe(script);
      expect(located.value.source).toBe('env');
      expect(located.value.version).toBe('99.1.2');
    }
    expect(await adapter.version()).toBe('99.1.2');
    expect(argvLog[0]).toEqual(['--version']);
  });

  it('非 ripgrep 二进制（--version 无版本行）→ E_RG_NOT_FOUND', async () => {
    const { adapter } = harness('nonrg');
    const located = await adapter.locate();
    expect(isOk(located)).toBe(false);
    if (!located.ok) {
      expect(located.error.code).toBe('E_RG_NOT_FOUND');
      expect(String(located.error.details?.['stdout'])).toContain('node.js v22.0.0');
    }
  });

  it('--version 非零退出 → E_RG_NOT_FOUND，details 带 exitCode 与 stderr', async () => {
    const { adapter } = harness('versionfail');
    const located = await adapter.locate();
    expect(isOk(located)).toBe(false);
    if (!located.ok) {
      expect(located.error.code).toBe('E_RG_NOT_FOUND');
      expect(located.error.details).toMatchObject({ exitCode: 3 });
      expect(String(located.error.details?.['stderr'])).toContain('broken binary');
    }
  });

  it('minSupportedVersion 由真实探测出的版本裁决', async () => {
    const tooHigh = harness('ok', {}, { minSupportedVersion: '99.1.3' });
    const located = await tooHigh.adapter.locate();
    expect(isOk(located)).toBe(false);
    if (!located.ok) {
      expect(located.error.code).toBe('E_RG_VERSION_INCOMPATIBLE');
      expect(located.error.details).toMatchObject({ found: '99.1.2', required: '99.1.3' });
    }
    const error = await captureError(
      drain(tooHigh.adapter.search({ pattern: 'alpha', paths: ['.'] })),
    );
    expect(error?.code).toBe('E_RG_VERSION_INCOMPATIBLE');

    const exact = harness('ok', {}, { minSupportedVersion: '99.1.2' });
    expect(isOk(await exact.adapter.locate())).toBe(true);
    expect(await drain(exact.adapter.search({ pattern: 'alpha', paths: ['.'] }))).toHaveLength(3);
  });

  it('search() 跨真实管道 7 字节切片解析出全部命中（含中文行的列号换算）', async () => {
    const { adapter, argvLog } = harness('ok');
    const hits = await drain(
      await adapter.search({ pattern: 'alpha', paths: [dir], glob: ['*.ts'] }),
    );
    expect(hits).toEqual([
      { file: 'fake/a.ts', line: 1, column: 7, text: 'const alpha0 = 0;' },
      { file: 'fake/a.ts', line: 2, column: 16, text: 'const 山海 = "编码 alpha";' },
      { file: 'fake/a.ts', line: 3, column: 7, text: 'const alpha2 = 2;' },
    ]);
    expect(hits[1]?.text).not.toContain('\uFFFD');
    const searchArgv = argvLog.at(-1);
    expect(searchArgv).toEqual([
      '--json',
      '--no-config',
      '--stats',
      '--glob',
      '*.ts',
      '--',
      'alpha',
      dir,
    ]);
  });

  it('以 - 开头的 pattern 经 -- 屏蔽后仍被当作字面 pattern（真实进程未报 argv 违约）', async () => {
    const { adapter } = harness('badargs');
    const hits = await drain(await adapter.search({ pattern: '-weird', paths: ['.'] }));
    expect(hits).toHaveLength(3);
  });

  it('argv 契约被破坏时以 E_RETRIEVAL_INTERNAL 暴露（退出码 64）', async () => {
    const { adapter } = harness('badargs');
    // 直接构造一个不合法调用：pattern 为空 → 假 rg 判定违约并退出 64
    const error = await captureError(drain(await adapter.search({ pattern: '', paths: ['.'] })));
    expect(error?.code).toBe('E_RETRIEVAL_INTERNAL');
    expect(error?.details).toMatchObject({ exitCode: 64 });
    expect(String(error?.details?.['stderr'])).toContain('argv contract violated');
  });

  it('无命中（退出码 1）→ 空数组，不抛错', async () => {
    const { adapter } = harness('nomatch');
    const hits = await drain(await adapter.search({ pattern: 'nothing', paths: ['.'] }));
    expect(hits).toEqual([]);
  });

  it('rg 报错（退出码 2）→ E_RETRIEVAL_INTERNAL，stderr 进 details', async () => {
    const { adapter } = harness('error');
    const error = await captureError(
      drain(await adapter.search({ pattern: '(bad', paths: ['.'] })),
    );
    expect(error?.code).toBe('E_RETRIEVAL_INTERNAL');
    expect(error?.details).toMatchObject({ exitCode: 2 });
    expect(String(error?.details?.['stderr'])).toContain('unclosed group');
  });

  it('maxResults 命中上限后立刻 kill 真实子进程，只返回上限条数', async () => {
    const { adapter, children } = harness('slow', { FAKE_RG_MATCHES: '200' });
    const hits = await drain(
      await adapter.search({ pattern: 'alpha', paths: ['.'], maxResults: 5 }),
    );
    expect(hits).toHaveLength(5);
    expect(hits.map((h) => h.line)).toEqual([1, 2, 3, 4, 5]);
    const child = children.at(-1);
    expect(child).toBeDefined();
    await waitTerminated(child as ChildProcess);
    expect(child?.exitCode !== null || child?.signalCode !== null).toBe(true);
  });

  it('消费者提前 break → finally kill 掉真实子进程（不留僵尸）', async () => {
    const { adapter, children } = harness('slow', { FAKE_RG_MATCHES: '200' });
    const stream = await adapter.search({ pattern: 'alpha', paths: ['.'] });
    let seen = 0;
    for await (const _hit of stream) {
      seen += 1;
      if (seen === 2) break;
    }
    expect(seen).toBe(2);
    const child = children.at(-1) as ChildProcess;
    await waitTerminated(child);
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  });
});

// ─── B 组：真实 ripgrep 端到端 ───────────────────────────────

const locatedRealRg = locateRipgrep();
const realRgPath = isOk(locatedRealRg) ? locatedRealRg.value.binaryPath : null;

describe.skipIf(realRgPath === null)('集成 B：真实 ripgrep 端到端', () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-rg-real-'));
    mkdirSync(join(dir, 'src', 'nested'), { recursive: true });
    writeFileSync(
      join(dir, 'src', 'alpha.ts'),
      [
        "export const shanhaiToken = 'a';",
        'export function findToken() { return shanhaiToken; }',
        'const msg = "山海编码 start";',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(join(dir, 'src', 'beta.txt'), 'shanhaiToken in a text file\n', 'utf8');
    const many = Array.from({ length: 2000 }, (_, i) => `const tokenLine${i} = ${i};`);
    writeFileSync(join(dir, 'src', 'nested', 'gamma.ts'), `${many.join('\n')}\n`, 'utf8');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function realAdapter(minSupportedVersion?: string): RipgrepAdapter {
    return new RipgrepAdapter({
      env: { SHANHAI_RG_PATH: realRgPath as string },
      ...(minSupportedVersion !== undefined ? { minSupportedVersion } : {}),
    });
  }

  it('locateRipgrep 定位到的二进制可被 probeRgVersion 探测出语义化版本', async () => {
    const probed = await probeRgVersion(realRgPath as string);
    expect(isOk(probed)).toBe(true);
    if (isOk(probed)) expect(probed.value).toMatch(/^\d+\.\d+\.\d+/);
    const adapter = realAdapter();
    expect(await adapter.version()).toBe(isOk(probed) ? probed.value : '');
  });

  it('search() 命中真实文件：file/line/column/text 全部对齐', async () => {
    const hits = await drain(realAdapter().search({ pattern: 'shanhaiToken', paths: [dir] }));
    const seen = hits.map((h) => `${relative(dir, resolve(h.file))}:${h.line}:${h.column}`).sort();
    expect(seen).toEqual(
      [
        `${join('src', 'alpha.ts')}:1:14`,
        `${join('src', 'alpha.ts')}:2:38`,
        `${join('src', 'beta.txt')}:1:1`,
      ].sort(),
    );
    expect(hits.every((h) => h.text.includes('shanhaiToken'))).toBe(true);
    expect(hits.find((h) => h.line === 1 && h.file.endsWith('alpha.ts'))?.text).toBe(
      "export const shanhaiToken = 'a';",
    );
  });

  it('中文行的列号来自字节偏移换算（实测 start=26 → 第 19 列）', async () => {
    const hits = await drain(realAdapter().search({ pattern: 'start', paths: [dir] }));
    expect(hits).toHaveLength(1);
    expect(hits[0]?.line).toBe(3);
    expect(hits[0]?.column).toBe(19);
    expect(hits[0]?.text).toBe('const msg = "山海编码 start";');
  });

  it('caseInsensitive 开关改变命中集合', async () => {
    const sensitive = await drain(realAdapter().search({ pattern: 'SHANHAITOKEN', paths: [dir] }));
    expect(sensitive).toEqual([]);
    const insensitive = await drain(
      realAdapter().search({ pattern: 'SHANHAITOKEN', paths: [dir], caseInsensitive: true }),
    );
    expect(insensitive).toHaveLength(3);
    expect(insensitive.every((h) => h.text.toLowerCase().includes('shanhaitoken'))).toBe(true);
  });

  it('glob 过滤生效（排除 .txt）', async () => {
    const hits = await drain(
      realAdapter().search({ pattern: 'shanhaiToken', paths: [dir], glob: ['*.ts'] }),
    );
    expect(hits.length).toBe(2);
    expect(hits.every((h) => h.file.endsWith('.ts'))).toBe(true);
    const negated = await drain(
      realAdapter().search({ pattern: 'shanhaiToken', paths: [dir], glob: ['!**/*.txt'] }),
    );
    expect(negated.length).toBe(2);
  });

  it('fixedStrings 把 pattern 当字面量（字符类不再是正则）', async () => {
    const asRegex = await drain(realAdapter().search({ pattern: 'shanhai[Tt]oken', paths: [dir] }));
    expect(asRegex.length).toBe(3);
    const asLiteral = await drain(
      realAdapter().search({ pattern: 'shanhai[Tt]oken', paths: [dir], fixedStrings: true }),
    );
    expect(asLiteral).toEqual([]);
  });

  it('400KB 级 --json 输出跨多 chunk 流式读完（2000 命中，行号递增）', async () => {
    const hits = await drain(
      realAdapter().search({ pattern: 'tokenLine', paths: [join(dir, 'src', 'nested')] }),
    );
    expect(hits).toHaveLength(2000);
    expect(hits[0]?.line).toBe(1);
    expect(hits.at(-1)?.line).toBe(2000);
    const ascending = hits.every((h, i) => i === 0 || h.line === (hits[i - 1]?.line ?? 0) + 1);
    expect(ascending).toBe(true);
    expect(hits[0]?.text).toBe('const tokenLine0 = 0;');
    expect(hits[0]?.column).toBe(7);
  });

  it('maxResults 是全局上限（真实 rg 被提前 kill）', async () => {
    const hits = await drain(
      realAdapter().search({
        pattern: 'tokenLine',
        paths: [join(dir, 'src', 'nested')],
        maxResults: 5,
      }),
    );
    expect(hits).toHaveLength(5);
    expect(hits.map((h) => h.line)).toEqual([1, 2, 3, 4, 5]);
  });

  it('cwd 生效：相对路径以 cwd 为基准回传', async () => {
    const hits = await drain(
      realAdapter().search({ pattern: 'shanhaiToken', paths: ['src'], cwd: dir }),
    );
    expect(hits.length).toBe(3);
    expect(hits.every((h) => h.file.startsWith('src'))).toBe(true);
  });

  it('无命中（rg 退出码 1）→ 空数组不抛错', async () => {
    const hits = await drain(
      realAdapter().search({ pattern: 'zzz-definitely-no-match', paths: [dir] }),
    );
    expect(hits).toEqual([]);
  });

  it('非法正则（rg 退出码 2）→ E_RETRIEVAL_INTERNAL 带 stderr', async () => {
    const error = await captureError(
      drain(realAdapter().search({ pattern: '(unclosed', paths: [dir] })),
    );
    expect(error?.code).toBe('E_RETRIEVAL_INTERNAL');
    expect(error?.details).toMatchObject({ exitCode: 2 });
    expect(String(error?.details?.['stderr'])).toContain('regex parse error');
  });

  it('搜索路径不存在（rg 退出码 2）→ E_RETRIEVAL_INTERNAL', async () => {
    const error = await captureError(
      drain(realAdapter().search({ pattern: 'x', paths: [join(dir, 'nope')] })),
    );
    expect(error?.code).toBe('E_RETRIEVAL_INTERNAL');
    expect(error?.details).toMatchObject({ exitCode: 2 });
  });

  it('minSupportedVersion：过高 → E_RG_VERSION_INCOMPATIBLE；合理下限 → ok', async () => {
    const tooHigh = realAdapter('999.0.0');
    const located = await tooHigh.locate();
    expect(isOk(located)).toBe(false);
    if (!located.ok) {
      expect(located.error.code).toBe('E_RG_VERSION_INCOMPATIBLE');
      expect(located.error.details).toMatchObject({ required: '999.0.0' });
    }
    const error = await captureError(
      drain(tooHigh.search({ pattern: 'shanhaiToken', paths: [dir] })),
    );
    expect(error?.code).toBe('E_RG_VERSION_INCOMPATIBLE');

    const fine = realAdapter('0.1.0');
    expect(isOk(await fine.locate())).toBe(true);
    expect(await drain(fine.search({ pattern: 'shanhaiToken', paths: [dir] }))).toHaveLength(3);
  });

  it('PATH fallback 定位到的 rg 真的可用（source=fallback → 端到端检索成功）', async () => {
    const viaPath = locateRipgrep({
      envVar: 'SHANHAI_RG_PATH_NOT_SET_FOR_TEST',
      wellKnownPaths: [],
      env: { PATH: dirname(realRgPath as string) },
    });
    expect(isOk(viaPath)).toBe(true);
    if (!isOk(viaPath)) return;
    expect(viaPath.value.source).toBe('fallback');
    expect(resolve(viaPath.value.binaryPath)).toBe(resolve(realRgPath as string));

    const adapter = new RipgrepAdapter({
      envVar: 'SHANHAI_RG_PATH_NOT_SET_FOR_TEST',
      wellKnownPaths: [],
      env: { PATH: dirname(realRgPath as string) },
    });
    const hits = await drain(adapter.search({ pattern: 'shanhaiToken', paths: [dir] }));
    expect(hits).toHaveLength(3);
    expect(await adapter.version()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('SHANHAI_RG_PATH 优先于 PATH（source=env）', async () => {
    const adapter = new RipgrepAdapter({
      env: { SHANHAI_RG_PATH: realRgPath as string, PATH: dirname(realRgPath as string) },
      wellKnownPaths: [],
    });
    const located = await adapter.locate();
    expect(isOk(located)).toBe(true);
    if (isOk(located)) expect(located.value.source).toBe('env');
  });
});
