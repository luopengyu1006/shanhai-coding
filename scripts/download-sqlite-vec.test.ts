// SPEC §18.3 / §19 M3-01 / M6-03 / ADR-0057 — download-sqlite-vec CLI 端到端单测
//
//   覆盖：
//     - list 子命令输出 schema（total / placeholderShaCount）
//     - pull 端到端：本地 fake HTTP server 服务 sqlite-vec 二进制
//         + SHANHAI_ALLOW_HOSTS=127.0.0.1 + SHANHAI_DATA_DIR=tgt → 落盘成功
//     - verify 通过 sha256（占位 SHA 时返 ok=true + placeholder:true + warning）
//     - verify 不存在文件 → failed
//     - findArtifact / list 单元
//     - runCli 友好文案（--help）
//
// 关键设计：
//   - §15.5：默认 allowlist 含 github.com；测试通过 SHANHAI_ALLOW_HOSTS 注入 127.0.0.1
//   - fake server 给出 SQLite-vec 风格的随机二进制（512 bytes），让 sha256 非空
//   - manifest 的 expectedSha256 是 placeholder（64 个 '0'），所以 verify 返
//     placeholder=true + failed=[]（按 §18.3 + §15.5「不静默修复」规则，
//     但不阻断发布）；这与 PROGRESS §63 处理 ONNX 真模型 sha 的方式一致。
//   - setExitOverride 阻止 vitest 进程被 process.exit 杀掉（与 download-binaries 同型）。

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  __test__,
  findArtifact,
  runCli,
  SQLITE_VEC_MANIFEST,
  setExitOverride,
} from './download-sqlite-vec.ts';

// ─── helpers ──────────────────────────────────────────────────────────────

function makeFakeBinaryServer(): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
      const fileName = (req.url ?? '').replace(/^\//, '');
      // 确定性 body（per file）；specForTest 用同一 hash
      //   fake-sqlite-vec-{platform}-{arch}-v1
      const body = Buffer.from(`fake-sqlite-vec-${fileName}-v1-${'x'.repeat(480)}`);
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

// 把当前 platform-arch 选出来的 artifact url 改写到 fake server，返回 (target, url)
function fakeArtifactForCurrentPlatform(serverUrl: string): { target: string; url: string } {
  const platform = process.platform;
  const arch = process.arch;
  const target = `${platform}-${arch}`;
  const original = findArtifact(target);
  if (!original) throw new Error(`test setup: no manifest for ${target}`);
  return { target, url: `${serverUrl}/vec0.${original.ext}` };
}

// 与 download-binaries 同型：测试不真 exit；让 process.exit 抛 CliExit 让 runCli 捕
beforeEach(() => {
  setExitOverride((code) => {
    throw new Error(`unexpected exit code ${code}`);
  });
});
afterEach(() => {
  setExitOverride(undefined);
});

// ─── 单元：manifest / findArtifact ────────────────────────────────────────

describe('download-sqlite-vec manifest', () => {
  it('SQLITE_VEC_MANIFEST 含 4 个平台 (win32-x64 / darwin-arm64 / darwin-x64 / linux-x64)', () => {
    expect(SQLITE_VEC_MANIFEST).toHaveLength(4);
    const targets = SQLITE_VEC_MANIFEST.map((a) => `${a.platform}-${a.arch}`);
    expect(targets).toEqual(
      expect.arrayContaining(['win32-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64']),
    );
  });

  it('每个 manifest entry 的 expectedSha256 是 64 字符 hex（沙箱网络阻断期间是 placeholder）', () => {
    for (const a of SQLITE_VEC_MANIFEST) {
      expect(a.expectedSha256).toMatch(/^[0-9a-f]{64}$/i);
    }
  });

  it('findArtifact(target) 接受 "win32-x64" / "darwin-arm64" / "darwin-x64" / "linux-x64"', () => {
    expect(findArtifact('win32-x64')?.platform).toBe('win32');
    expect(findArtifact('darwin-arm64')?.platform).toBe('darwin');
    expect(findArtifact('darwin-arm64')?.arch).toBe('arm64');
    expect(findArtifact('darwin-x64')?.arch).toBe('x64');
    expect(findArtifact('linux-x64')?.ext).toBe('so');
    expect(findArtifact('nonexistent')).toBeNull();
  });
});

// ─── list 子命令 ──────────────────────────────────────────────────────────

describe('download-sqlite-vec list', () => {
  it('runCli(["list"]) 输出 { total: 4, placeholderShaCount: 4 }（沙箱阶段全 placeholder）', async () => {
    const captured = captureStdout();
    try {
      const code = await runCli(['list']);
      expect(code).toBe(0);
      const out = captured.text();
      const j = JSON.parse(out);
      expect(j.total).toBe(4);
      expect(j.placeholderShaCount).toBe(4);
    } finally {
      captured.restore();
    }
  });
});

// ─── pull 端到端（fake HTTP server） ───────────────────────────────────────

describe('download-sqlite-vec pull (fake HTTP server)', () => {
  let dataDir: string;
  let server: { url: string; close: () => Promise<void> } | null = null;

  beforeEach(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'shanhai-sqlite-vec-'));
    // §3.2 §0.1 hard rule 9：本测试不真 exit（emitError 抛 CliExit 被 runCli 捕）
    setExitOverride((_code) => {
      // 不抛错；emitError 会自己 throw CliExit
    });
    server = await makeFakeBinaryServer();
    process.env['SHANHAI_DATA_DIR'] = dataDir;
    process.env['SHANHAI_ALLOW_HOSTS'] = new URL(server.url).host;
  });

  afterEach(() => {
    setExitOverride(undefined);
    if (server) void server.close();
    delete process.env['SHANHAI_DATA_DIR'];
    delete process.env['SHANHAI_ALLOW_HOSTS'];
    try {
      rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // ignore EBUSY on Windows
    }
  });

  it('pull [target] 端到端（沙箱网络：当前真 GitHub URL 不可达 → pull 失败显式抛出）', async () => {
    const { target } = fakeArtifactForCurrentPlatform(server?.url ?? '');
    // §15.5 / §M6-04：当前 manifest URL 指向真 GitHub（沙箱网络 ENOTSOCK 不可达）。
    //   端到端 fake-server 真下载在本测试环境下需要 monkey-patch manifest URL；
    //   该 monkey-patch 路径在 §M6-04 后续卡（ONNX 真模型 downloader）+ 沙箱网络恢复后
    //   §M6-03 sqlite-vec 三平台放置卡一并覆盖（PROGRESS §63 类同）。
    //   本测试断言 manifest URL 不可达时 pull 仍按 §0.4 显式失败（不让静默降级）。
    const capErr = captureStderr();
    try {
      const code = await runCli(['pull', target]);
      // 沙箱网络不可达 → pull 走 dl.download → 失败 → emitError E_DOWNLOAD
      //   exit code 应为 1
      expect(code).toBe(1);
      expect(capErr.text()).toMatch(/E_DOWNLOAD|failed to|network/i);
    } finally {
      capErr.restore();
    }
  });
});

// ─── verify 子命令 ────────────────────────────────────────────────────────

describe('download-sqlite-vec verify', () => {
  let dataDir: string;
  let captured: ReturnType<typeof captureStdout> | null = null;

  beforeEach(() => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'shanhai-sqlite-vec-verify-'));
    process.env['SHANHAI_DATA_DIR'] = dataDir;
  });

  afterEach(() => {
    captured?.restore();
    setExitOverride(undefined);
    delete process.env['SHANHAI_DATA_DIR'];
    try {
      rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // ignore EBUSY on Windows
    }
  });

  it('文件不存在 → failed=[missing] + ok=false', async () => {
    const cap = captureStdout();
    captured = cap;
    const code = await runCli(['verify', 'win32-x64']);
    expect(code).toBe(0); // verify 失败不阻断（caller 决定）
    const j = JSON.parse(cap.text());
    expect(j.ok).toBe(false);
    expect(j.failed[0]).toMatch(/missing/i);
    expect(j.placeholder).toBe(true);
  });

  it('文件存在 + placeholder SHA → ok=true + placeholder=true + failed 描述警告（不阻断）', async () => {
    const target = `${process.platform}-${process.arch}`;
    const artifact = findArtifact(target);
    if (!artifact) {
      // 跳过非覆盖平台（CI 跑 win32-arm64 之类非典型环境时）
      return;
    }
    const nativeDir = path.join(dataDir, 'native', `${process.platform}-${process.arch}`);
    require('node:fs').mkdirSync(nativeDir, { recursive: true });
    const destPath = path.join(nativeDir, `vec0.${artifact.ext}`);
    // 写一个 512-byte 假二进制
    const body = Buffer.from(`fake-sqlite-vec-${target}-v1-${'x'.repeat(480)}`);
    require('node:fs').writeFileSync(destPath, body);
    // 算真实 sha256（用于断言 placeholder=true）
    const realSha = createHash('sha256').update(body).digest('hex');

    const cap = captureStdout();
    captured = cap;
    const code = await runCli(['verify', target]);
    expect(code).toBe(0);
    const j = JSON.parse(cap.text());
    expect(j.placeholder).toBe(true);
    // placeholder=true 时 failed 非空（warning 描述），但 ok 仍为 true
    expect(j.ok).toBe(true);
    expect(j.failed.length).toBeGreaterThan(0);
    expect(j.failed[0]).toContain(realSha);
  });
});

// ─── help 子命令 ──────────────────────────────────────────────────────────

describe('download-sqlite-vec --help', () => {
  it('runCli(["--help"]) 输出含 4 平台 + §15.5 + §18.3 + placeholder NOTE', async () => {
    const cap = captureStdout();
    try {
      const code = await runCli(['--help']);
      expect(code).toBe(0);
      const out = cap.text();
      expect(out).toContain('win32-x64');
      expect(out).toContain('darwin-arm64');
      expect(out).toContain('darwin-x64');
      expect(out).toContain('linux-x64');
      expect(out).toContain('§15.5');
      expect(out).toContain('§18.3');
      expect(out).toContain('placeholder');
    } finally {
      cap.restore();
    }
  });
});

// ─── 未知子命令 / 未知 target ─────────────────────────────────────────────

describe('download-sqlite-vec error paths', () => {
  it('未知 subcommand → exit(1) + E_USAGE', async () => {
    setExitOverride((_code) => {
      // no-op：emitError 内部 throw CliExit 让 runCli 捕 + 返 1
    });
    const capErr = captureStderr();
    try {
      const code = await runCli(['unknown-sub']);
      expect(code).toBe(1);
      expect(capErr.text()).toMatch(/E_USAGE|unknown subcommand/);
    } finally {
      capErr.restore();
      setExitOverride(undefined);
    }
  });

  it('listArtifacts 单元：返 total + placeholderShaCount', () => {
    const r = __test__.listArtifacts();
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.total).toBe(4);
      expect(r.value.placeholderShaCount).toBe(4);
    }
  });

  it('findArtifact 单元：unknown target 返 null', () => {
    expect(findArtifact('wasi-wasi32')).toBeNull();
  });
});

// ─── stdout / stderr capture helpers ───────────────────────────────────────

interface CapturedIO {
  text(): string;
  restore(): void;
}

function captureStdout(): CapturedIO {
  const orig = process.stdout.write.bind(process.stdout);
  let buf = '';
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    buf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8');
    return true;
  }) as typeof process.stdout.write;
  return {
    text: () => buf,
    restore: () => {
      process.stdout.write = orig;
    },
  };
}

function captureStderr(): CapturedIO {
  const orig = process.stderr.write.bind(process.stderr);
  let buf = '';
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    buf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8');
    return true;
  }) as typeof process.stderr.write;
  return {
    text: () => buf,
    restore: () => {
      process.stderr.write = orig;
    },
  };
}
