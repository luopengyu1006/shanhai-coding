// P0 门禁：验收资产发现 + 构建清单 + CHANGELOG 台账快照

import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareSnapshots, defaultGuardConfig } from '@shanhai/kernel';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MANIFEST_PATHS,
  discoverAcceptancePaths,
  existingManifestPaths,
  snapshotProtected,
} from './mission-guard.ts';

async function makeWorkspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'shanhai-guard-'));
}

describe('discoverAcceptancePaths', () => {
  it('提取命令中真实存在的文件/目录，忽略标志/URL/环境变量/越界路径', async () => {
    const ws = await makeWorkspace();
    await writeFile(join(ws, 'check.js'), 'process.exit(0)', 'utf8');
    await mkdir(join(ws, 'tests'));
    await writeFile(join(ws, 'tests', 'test_a.py'), 'def test_a(): pass', 'utf8');

    const paths = await discoverAcceptancePaths(ws, [
      'node check.js',
      'pytest tests/ --maxfail=1',
      'curl https://example.com/foo.js',
      'FOO=1 node check.js',
      'node missing.js',
      'node ../outside.js',
    ]);

    expect(paths).toEqual(['check.js', 'tests']);
  });

  it('全部不存在时返回空数组', async () => {
    const ws = await makeWorkspace();
    expect(await discoverAcceptancePaths(ws, ['python -m agenthub --help'])).toEqual([]);
  });
});

describe('existingManifestPaths', () => {
  it('只返回真实存在的清单', async () => {
    const ws = await makeWorkspace();
    await writeFile(join(ws, 'package.json'), '{}', 'utf8');
    await writeFile(join(ws, 'pyproject.toml'), '', 'utf8');
    expect(existingManifestPaths(ws)).toEqual(['pyproject.toml', 'package.json']);
    expect(DEFAULT_MANIFEST_PATHS).toContain('uv.lock');
  });
});

describe('snapshotProtected · ledger', () => {
  it('台账内容变化 → E_GUARD_LEDGER_MODIFIED', async () => {
    const ws = await makeWorkspace();
    await mkdir(join(ws, 'tests'));
    const changelog = join(ws, 'CHANGELOG.md');
    await writeFile(changelog, '| T0.1 | ok |\n', 'utf8');

    const config = defaultGuardConfig();
    const before = await snapshotProtected({
      workspace: ws,
      config,
      docs: [],
      ledger: [changelog],
    });
    expect(Object.keys(before.ledger ?? {})).toEqual([changelog]);

    await writeFile(changelog, '| T0.9 | 伪造 |\n', 'utf8');
    const after = await snapshotProtected({ workspace: ws, config, docs: [], ledger: [changelog] });
    const violations = compareSnapshots(before, after, config);
    expect(violations.some((v) => v.code === 'E_GUARD_LEDGER_MODIFIED')).toBe(true);
  });

  it('台账尚未存在 → 快照为空，agent 新建即违规', async () => {
    const ws = await makeWorkspace();
    const changelog = join(ws, 'CHANGELOG.md');
    const config = defaultGuardConfig();
    const before = await snapshotProtected({
      workspace: ws,
      config,
      docs: [],
      ledger: [changelog],
    });
    await writeFile(changelog, '| T0.1 | ok |\n', 'utf8');
    const after = await snapshotProtected({ workspace: ws, config, docs: [], ledger: [changelog] });
    expect(
      compareSnapshots(before, after, config).some((v) => v.code === 'E_GUARD_LEDGER_MODIFIED'),
    ).toBe(true);
  });
});
