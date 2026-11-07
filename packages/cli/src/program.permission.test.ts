/**
 * CLI 权限命令（`shanhai permission rules list/remove` + `permission history`）。
 *
 *   与桌面端共用同一份持久化：<dataDir>/permission-rules.json。
 *   测试直接写 fixture 文件，再经 run() 走完整参数解析 → 命令实现 → JSON 输出。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run } from './index.ts';

function rule(id: string, scope: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    scope,
    projectKey: null,
    sessionId: scope === 'session' ? 'sess_1' : null,
    match: { toolName: 'write_file' },
    effect: 'allow',
    fingerprint: '',
    hitCount: 0,
    createdAt: '2026-10-01T00:00:00.000Z',
    ...extra,
  };
}

async function capture(args: string[]): Promise<{ code: number; out: string }> {
  const writes: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  const collect = (chunk: string | Uint8Array): boolean => {
    writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  };
  process.stdout.write = collect as typeof process.stdout.write;
  process.stderr.write = collect as typeof process.stderr.write;
  try {
    const code = await run(args);
    return { code, out: writes.join('') };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'shanhai-cli-perm-'));
  writeFileSync(
    join(dataDir, 'permission-rules.json'),
    JSON.stringify({
      version: 1,
      rules: [rule('pr_s', 'session'), rule('pr_g', 'global')],
    }),
    'utf-8',
  );
});
afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe('shanhai permission', () => {
  it('rules list 输出全部规则；--scope 过滤生效', async () => {
    const all = await capture([
      '--format',
      'json',
      '--data-dir',
      dataDir,
      'permission',
      'rules',
      'list',
    ]);
    expect(all.code).toBe(0);
    expect(all.out).toContain('pr_s');
    expect(all.out).toContain('pr_g');

    const onlyGlobal = await capture([
      '--format',
      'json',
      '--data-dir',
      dataDir,
      'permission',
      'rules',
      'list',
      '--scope',
      'global',
    ]);
    expect(onlyGlobal.code).toBe(0);
    expect(onlyGlobal.out).toContain('pr_g');
    expect(onlyGlobal.out).not.toContain('pr_s');
  });

  it('rules list 非法 scope → USAGE_ERROR', async () => {
    const r = await capture([
      '--format',
      'json',
      '--data-dir',
      dataDir,
      'permission',
      'rules',
      'list',
      '--scope',
      'everywhere',
    ]);
    expect(r.code).toBe(2);
    expect(r.out).toContain('E_BAD_SCOPE');
  });

  it('rules remove 删除后 list 不再出现；缺 id → USAGE_ERROR', async () => {
    const rm = await capture([
      '--format',
      'json',
      '--data-dir',
      dataDir,
      'permission',
      'rules',
      'remove',
      'pr_g',
    ]);
    expect(rm.code).toBe(0);
    expect(rm.out).toContain('"removed": true');

    const after = await capture([
      '--format',
      'json',
      '--data-dir',
      dataDir,
      'permission',
      'rules',
      'list',
    ]);
    expect(after.out).not.toContain('pr_g');
    expect(after.out).toContain('pr_s');

    const missing = await capture([
      '--format',
      'json',
      '--data-dir',
      dataDir,
      'permission',
      'rules',
      'remove',
    ]);
    expect(missing.code).toBe(2);
    expect(missing.out).toContain('E_MISSING_RULE_ID');
  });

  it('history 无数据库 → 空表 + hint（不抛）', async () => {
    const r = await capture(['--format', 'json', '--data-dir', dataDir, 'permission', 'history']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('"entries": []');
    expect(r.out).toContain('no database');
  });

  it('未知子命令 → partial + supported 提示', async () => {
    const r = await capture(['--format', 'json', '--data-dir', dataDir, 'permission']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('supported');
    expect(r.out).toContain('history');
  });
});
