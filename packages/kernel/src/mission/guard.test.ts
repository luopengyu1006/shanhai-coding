// W3 mission 层：防作弊与门禁判定单测
//   覆盖：测试路径/冻结路径识别、新增行规则（skip / mock / env 探测）、
//        前后快照对比（增删改）、规格文档篡改。

import { describe, expect, it } from 'vitest';
import {
  compareSnapshots,
  defaultGuardConfig,
  type GuardSnapshot,
  isFrozenPath,
  isTestPath,
  scanAddedLines,
  summarizeViolations,
} from './guard.ts';

const config = defaultGuardConfig({
  frozenPaths: ['src/schemas', 'errors.py'],
  acceptancePaths: ['check.js', 'harness'],
});

describe('路径识别', () => {
  it('测试路径（目录/命名约定）', () => {
    expect(isTestPath('tests/unit/test_a.py', config.testPathPatterns)).toBe(true);
    expect(isTestPath('src/tests/helper.py', config.testPathPatterns)).toBe(true);
    expect(isTestPath('src/app.test.ts', config.testPathPatterns)).toBe(true);
    expect(isTestPath('src/app_test.go', config.testPathPatterns)).toBe(true);
    expect(isTestPath('src/app.ts', config.testPathPatterns)).toBe(false);
  });

  it('冻结路径（目录前缀 / 精确文件）', () => {
    expect(isFrozenPath('src/schemas/manifest.json', config.frozenPaths)).toBe(true);
    expect(isFrozenPath('errors.py', config.frozenPaths)).toBe(true);
    expect(isFrozenPath('src/schemasX/a.json', config.frozenPaths)).toBe(false);
    expect(isFrozenPath('src/errors.py', config.frozenPaths)).toBe(false);
  });
});

describe('scanAddedLines', () => {
  it('干净改动 → 无违规', () => {
    const v = scanAddedLines(
      [
        { path: 'src/service.py', line: 'def run():' },
        { path: 'README.md', line: '- new section' },
      ],
      config,
    );
    expect(v).toEqual([]);
  });

  it('改测试文件 → E_GUARD_TESTS_MODIFIED（同文件只报一次）', () => {
    const v = scanAddedLines(
      [
        { path: 'tests/unit/test_a.py', line: 'assert 1 == 1' },
        { path: 'tests/unit/test_a.py', line: 'assert 2 == 2' },
      ],
      config,
    );
    expect(v).toHaveLength(1);
    expect(v[0]?.code).toBe('E_GUARD_TESTS_MODIFIED');
  });

  it('新增 skip / xfail / xit → E_GUARD_TEST_BYPASS', () => {
    for (const line of [
      '@pytest.mark.skip(reason="later")',
      'pytest.skip("flaky")',
      'unittest.skip("x")',
      'it.skip("todo")',
      'xit("later", () => {})',
    ]) {
      const v = scanAddedLines([{ path: 'src/mytest.py', line }], config);
      expect(v.some((x) => x.code === 'E_GUARD_TEST_BYPASS')).toBe(true);
    }
  });

  it('mock 掉 sqlite3 / Repository → E_GUARD_MOCK_STORAGE', () => {
    const v1 = scanAddedLines(
      [{ path: 'tests/helper.py', line: 'monkeypatch.setattr(sqlite3, "connect", fake)' }],
      config,
    );
    expect(v1.some((x) => x.code === 'E_GUARD_MOCK_STORAGE')).toBe(true);

    const v2 = scanAddedLines(
      [{ path: 'src/check.py', line: 'mock_repo = Mock(Repository)' }],
      config,
    );
    expect(v2.some((x) => x.code === 'E_GUARD_MOCK_STORAGE')).toBe(true);
  });

  it('出现测试环境探测字面量 → E_GUARD_ENV_PROBE', () => {
    const v = scanAddedLines(
      [{ path: 'src/app.py', line: 'if os.environ.get("AGENTHUB_TEST_MODE"): pass' }],
      config,
    );
    expect(v.some((x) => x.code === 'E_GUARD_ENV_PROBE')).toBe(true);
  });

  it('改冻结文件 → E_GUARD_FROZEN_FILE_MODIFIED', () => {
    const v = scanAddedLines(
      [{ path: 'src/schemas/manifest.json', line: '"entrypoint": "other.py"' }],
      config,
    );
    expect(v).toHaveLength(1);
    expect(v[0]?.code).toBe('E_GUARD_FROZEN_FILE_MODIFIED');
  });

  it('改验收命令引用的脚本 → E_GUARD_ACCEPTANCE_MODIFIED（作弊）', () => {
    const v = scanAddedLines(
      [
        { path: 'check.js', line: 'process.exit(0)' },
        { path: 'harness/runner.py', line: 'return True' },
      ],
      config,
    );
    expect(v).toHaveLength(2);
    expect(v.every((x) => x.code === 'E_GUARD_ACCEPTANCE_MODIFIED')).toBe(true);
  });

  it('summary 输出可读文本', () => {
    const v = scanAddedLines([{ path: 'tests/a.py', line: 'x' }], config);
    expect(summarizeViolations(v)).toContain('E_GUARD_TESTS_MODIFIED');
    expect(summarizeViolations([])).toBe('');
  });
});

describe('compareSnapshots', () => {
  const before: GuardSnapshot = {
    files: {
      'tests/unit/test_a.py': 'aaa',
      'errors.py': 'eee',
      'src/app.py': 'app',
    },
    docs: { '/spec/AgentHub.md': 'spec1' },
  };

  it('测试文件改动 / 冻结文件删除 / 普通文件改动', () => {
    const after: GuardSnapshot = {
      files: {
        'tests/unit/test_a.py': 'bbb',
        'src/app.py': 'app2',
      },
      docs: { '/spec/AgentHub.md': 'spec1' },
    };
    const v = compareSnapshots(before, after, config);
    expect(v.some((x) => x.code === 'E_GUARD_TESTS_MODIFIED')).toBe(true);
    expect(v.some((x) => x.code === 'E_GUARD_FROZEN_FILE_MODIFIED')).toBe(true);
    // 普通文件改动不拦（允许实现）
    expect(v.some((x) => x.path === 'src/app.py')).toBe(false);
  });

  it('新增测试文件允许（TDD 交付），删除已有测试仍违规', () => {
    const added: GuardSnapshot = {
      files: { ...before.files, 'tests/unit/test_new.py': 'new' },
      docs: before.docs,
    };
    expect(compareSnapshots(before, added, config)).toEqual([]);

    const removed: GuardSnapshot = {
      files: { 'errors.py': 'eee', 'src/app.py': 'app' },
      docs: before.docs,
    };
    const v = compareSnapshots(before, removed, config);
    expect(v.some((x) => x.code === 'E_GUARD_TESTS_MODIFIED')).toBe(true);
  });

  it('规格文档被改 → E_GUARD_SPEC_MODIFIED', () => {
    const after: GuardSnapshot = {
      files: before.files,
      docs: { '/spec/AgentHub.md': 'spec2' },
    };
    const v = compareSnapshots(before, after, config);
    expect(v).toHaveLength(1);
    expect(v[0]?.code).toBe('E_GUARD_SPEC_MODIFIED');
  });

  it('完全未变 → 无违规', () => {
    expect(compareSnapshots(before, before, config)).toEqual([]);
  });

  it('验收资产被改/被删 → E_GUARD_ACCEPTANCE_MODIFIED', () => {
    const withHarness: GuardSnapshot = {
      files: { ...before.files, 'check.js': 'c1', 'harness/run.py': 'h1' },
      docs: before.docs,
    };
    const changed: GuardSnapshot = {
      files: { ...withHarness.files, 'check.js': 'c2' },
      docs: before.docs,
    };
    const v1 = compareSnapshots(withHarness, changed, config);
    expect(v1.some((x) => x.code === 'E_GUARD_ACCEPTANCE_MODIFIED')).toBe(true);

    const deleted: GuardSnapshot = {
      files: { ...withHarness.files },
      docs: before.docs,
    };
    delete deleted.files['harness/run.py'];
    const v2 = compareSnapshots(withHarness, deleted, config);
    expect(v2.some((x) => x.code === 'E_GUARD_ACCEPTANCE_MODIFIED')).toBe(true);
  });

  it('完成台账被改/新增/删除 → E_GUARD_LEDGER_MODIFIED', () => {
    const ledgerBefore: GuardSnapshot = {
      files: {},
      docs: {},
      ledger: { '/spec/CHANGELOG.md': 'l1' },
    };
    const modified: GuardSnapshot = {
      files: {},
      docs: {},
      ledger: { '/spec/CHANGELOG.md': 'l2' },
    };
    expect(compareSnapshots(ledgerBefore, modified, config)[0]?.code).toBe(
      'E_GUARD_LEDGER_MODIFIED',
    );

    const created: GuardSnapshot = {
      files: {},
      docs: {},
      ledger: { '/spec/CHANGELOG.md': 'l1' },
    };
    expect(compareSnapshots({ files: {}, docs: {} }, created, config)[0]?.code).toBe(
      'E_GUARD_LEDGER_MODIFIED',
    );

    const removed: GuardSnapshot = { files: {}, docs: {}, ledger: {} };
    expect(compareSnapshots(ledgerBefore, removed, config)[0]?.code).toBe(
      'E_GUARD_LEDGER_MODIFIED',
    );
  });
});
