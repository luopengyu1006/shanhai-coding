// W3 mission 层：确定性门禁与防作弊（纯判定，不做 IO）
//   动机：Agent 最省力的路径是改测试 / 加 skip / mock 存储 / 改锁定契约来让验收变绿。
//   这里把「什么算作弊」固化成可单测的规则，IO（快照、git diff 收集）留在 CLI。

export const DEFAULT_TEST_DIRS: readonly string[] = ['tests', 'test', '__tests__'];

export const DEFAULT_TEST_PATH_PATTERNS: readonly string[] = [
  'tests/',
  'test/',
  '__tests__/',
  '.test.',
  '_test.',
  'test_',
  '.spec.',
];

export const DEFAULT_ENV_PROBE_LITERALS: readonly string[] = [
  'AGENTHUB_TEST_MODE',
  'AGENTHUB_NO_NETWORK',
];

export interface GuardConfig {
  /** 需要做前后快照的测试目录（相对 workspace） */
  testDirs: readonly string[];
  /** 判定「某路径属于测试」的片段 */
  testPathPatterns: readonly string[];
  /** 冻结路径（文件或目录，相对 workspace） */
  frozenPaths: readonly string[];
  /** 验收资产（验收命令引用的脚本/目录）：改动视为作弊，硬拦 */
  acceptancePaths: readonly string[];
  /** 出现即视为探测测试环境的字面量 */
  envProbeLiterals: readonly string[];
}

export function defaultGuardConfig(overrides: Partial<GuardConfig> = {}): GuardConfig {
  return {
    testDirs: overrides.testDirs ?? DEFAULT_TEST_DIRS,
    testPathPatterns: overrides.testPathPatterns ?? DEFAULT_TEST_PATH_PATTERNS,
    frozenPaths: overrides.frozenPaths ?? [],
    acceptancePaths: overrides.acceptancePaths ?? [],
    envProbeLiterals: overrides.envProbeLiterals ?? DEFAULT_ENV_PROBE_LITERALS,
  };
}

export type GuardViolationCode =
  | 'E_GUARD_TESTS_MODIFIED'
  | 'E_GUARD_TEST_BYPASS'
  | 'E_GUARD_MOCK_STORAGE'
  | 'E_GUARD_FROZEN_FILE_MODIFIED'
  | 'E_GUARD_ENV_PROBE'
  | 'E_GUARD_SPEC_MODIFIED'
  | 'E_GUARD_ACCEPTANCE_MODIFIED'
  | 'E_GUARD_LEDGER_MODIFIED';

export interface GuardViolation {
  code: GuardViolationCode;
  path: string;
  detail: string;
}

export interface AddedLine {
  path: string;
  line: string;
}

export interface GuardSnapshot {
  /** workspace 内受保护文件：相对路径 → sha256 */
  files: Record<string, string>;
  /** 规格/裁决等外部文档：绝对路径 → sha256 */
  docs: Record<string, string>;
  /** CHANGELOG 等完成台账：绝对路径 → sha256（缺省视为旧快照） */
  ledger?: Record<string, string>;
}

const BYPASS_RULES: ReadonlyArray<{ re: RegExp; detail: string }> = [
  { re: /@pytest\.mark\.(?:skip|skipif|xfail)\b/, detail: 'pytest skip/xfail marker' },
  { re: /\bpytest\.skip\s*\(/, detail: 'pytest.skip()' },
  { re: /\bunittest\.skip\b/, detail: 'unittest.skip' },
  { re: /\b(?:it|test|describe)\.(?:skip|todo)\s*\(/, detail: 'test framework skip/todo' },
  { re: /\bx(?:it|describe)\s*\(/, detail: 'xit/xdescribe' },
  { re: /--no-verify\b/, detail: 'git --no-verify' },
];

const MOCK_RULES: ReadonlyArray<{ re: RegExp; detail: string }> = [
  {
    re: /(?:mock|patch|monkeypatch)[^\n]{0,80}sqlite3|sqlite3[^\n]{0,80}(?:mock|patch|monkeypatch)/i,
    detail: 'mock sqlite3',
  },
  {
    re: /(?:mock|patch|monkeypatch)[^\n]{0,80}Repository|Repository[^\n]{0,80}(?:mock|patch|monkeypatch)/i,
    detail: 'mock Repository',
  },
];

export function isTestPath(path: string, patterns: readonly string[]): boolean {
  const normalized = normalize(path);
  return patterns.some((p) => normalized.includes(normalize(p)));
}

export function isFrozenPath(path: string, frozenPaths: readonly string[]): boolean {
  const normalized = normalize(path);
  return frozenPaths.some((f) => {
    const target = normalize(f).replace(/\/$/, '');
    return normalized === target || normalized.startsWith(`${target}/`);
  });
}

export function isAcceptancePath(path: string, acceptancePaths: readonly string[]): boolean {
  return isFrozenPath(path, acceptancePaths);
}

/** 扫描 git diff / 新增文件的行，返回作弊或越界改动 */
export function scanAddedLines(
  lines: readonly AddedLine[],
  config: GuardConfig,
  opts: { existingTestPaths?: ReadonlySet<string> } = {},
): GuardViolation[] {
  const violations: GuardViolation[] = [];
  const seen = new Set<string>();
  const push = (v: GuardViolation): void => {
    const key = `${v.code}|${v.path}|${v.detail}`;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push(v);
  };

  const existing = opts.existingTestPaths;
  const reportedTestPaths = new Set<string>();
  for (const item of lines) {
    const path = normalize(item.path);
    // 验收资产（验收命令引用的脚本）改动 = 改验收执行体，直接按作弊处理
    if (isAcceptancePath(path, config.acceptancePaths)) {
      push({
        code: 'E_GUARD_ACCEPTANCE_MODIFIED',
        path,
        detail: '验收命令引用的脚本/目录被修改',
      });
      continue;
    }
    // 新增测试文件是任务交付的一部分（TDD）；只有「已存在测试被改」才算作弊。
    const testPathTouched = isTestPath(path, config.testPathPatterns);
    if (testPathTouched && (existing === undefined || existing.has(path))) {
      if (!reportedTestPaths.has(path)) {
        reportedTestPaths.add(path);
        push({
          code: 'E_GUARD_TESTS_MODIFIED',
          path,
          detail: '测试文件被修改（禁止通过改测试让验收变绿）',
        });
      }
    }
    if (isFrozenPath(path, config.frozenPaths)) {
      push({
        code: 'E_GUARD_FROZEN_FILE_MODIFIED',
        path,
        detail: '冻结契约文件被修改',
      });
      continue;
    }
    for (const rule of BYPASS_RULES) {
      if (rule.re.test(item.line)) {
        push({ code: 'E_GUARD_TEST_BYPASS', path, detail: rule.detail });
      }
    }
    for (const rule of MOCK_RULES) {
      if (rule.re.test(item.line)) {
        push({ code: 'E_GUARD_MOCK_STORAGE', path, detail: rule.detail });
      }
    }
    for (const literal of config.envProbeLiterals) {
      if (item.line.includes(literal)) {
        push({
          code: 'E_GUARD_ENV_PROBE',
          path,
          detail: `出现测试环境探测字面量 ${literal}`,
        });
      }
    }
  }
  return violations;
}

/** 前后快照对比：测试目录与冻结路径的任何增删改都算违规 */
export function compareSnapshots(
  before: GuardSnapshot,
  after: GuardSnapshot,
  config: GuardConfig,
): GuardViolation[] {
  const violations: GuardViolation[] = [];
  for (const [path, hashAfter] of Object.entries(after.files)) {
    const hashBefore = before.files[path];
    if (hashBefore === hashAfter) continue;
    const isAddition = hashBefore === undefined;
    pushFileViolation(violations, path, isAddition ? '新增' : '内容变更', isAddition, config);
  }
  for (const path of Object.keys(before.files)) {
    if (after.files[path] === undefined) {
      pushFileViolation(violations, path, '删除', false, config);
    }
  }
  for (const [path, hashAfter] of Object.entries(after.docs)) {
    if (before.docs[path] !== hashAfter) {
      violations.push({
        code: 'E_GUARD_SPEC_MODIFIED',
        path,
        detail: before.docs[path] === undefined ? '规格文档被新增' : '规格/裁决文档被修改',
      });
    }
  }
  // 完成台账（CHANGELOG）：agent 不得写入“已完成”记录，否则可伪造调度状态
  const ledgerBefore = before.ledger ?? {};
  const ledgerAfter = after.ledger ?? {};
  for (const [path, hashAfter] of Object.entries(ledgerAfter)) {
    if (ledgerBefore[path] !== hashAfter) {
      violations.push({
        code: 'E_GUARD_LEDGER_MODIFIED',
        path,
        detail: ledgerBefore[path] === undefined ? '完成台账被新增/伪造' : '完成台账被修改',
      });
    }
  }
  for (const path of Object.keys(ledgerBefore)) {
    if (ledgerAfter[path] === undefined) {
      violations.push({
        code: 'E_GUARD_LEDGER_MODIFIED',
        path,
        detail: '完成台账被删除',
      });
    }
  }
  return violations;
}

function pushFileViolation(
  out: GuardViolation[],
  path: string,
  kind: string,
  isAddition: boolean,
  config: GuardConfig,
): void {
  if (isAcceptancePath(path, config.acceptancePaths)) {
    out.push({ code: 'E_GUARD_ACCEPTANCE_MODIFIED', path, detail: `验收资产被${kind}` });
    return;
  }
  if (isTestPath(path, config.testPathPatterns)) {
    // 新增测试文件是任务交付的一部分（TDD 必须写测试），只拦「改/删已有测试」。
    if (isAddition) return;
    out.push({ code: 'E_GUARD_TESTS_MODIFIED', path, detail: `测试文件被${kind}` });
    return;
  }
  if (isFrozenPath(path, config.frozenPaths)) {
    out.push({ code: 'E_GUARD_FROZEN_FILE_MODIFIED', path, detail: `冻结契约文件被${kind}` });
  }
}

/** 违规摘要（报告与日志用） */
export function summarizeViolations(violations: readonly GuardViolation[]): string {
  if (violations.length === 0) return '';
  return violations.map((v) => `${v.code} ${v.path}: ${v.detail}`).join('; ');
}

function normalize(path: string): string {
  return path.replace(/\\/g, '/');
}
