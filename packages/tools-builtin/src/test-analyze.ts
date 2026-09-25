// SPEC §9.3.2 test_analyze：解析 vitest/jest/pytest/go test 输出为结构化结果
// 避免把海量原始输出塞进上下文
// 字段：{passed, failed, cases:[{name,status,error,location}]}

import { err, ok, type Result, type Tool, ToolValidationError } from '@shanhai/contracts';
import { makeManifest } from './manifest.ts';

export interface TestAnalyzeInput {
  output: string;
  framework?: 'vitest' | 'jest' | 'pytest' | 'go' | 'auto';
}

export interface TestCaseResult {
  name: string;
  status: 'passed' | 'failed' | 'skipped';
  durationMs?: number;
  error?: string;
  location?: { file: string; line: number };
}

export interface TestAnalyzeOutput {
  framework: string;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  cases: TestCaseResult[];
  summary: string;
}

interface FrameworkParser {
  matches(s: string): boolean;
  parse(s: string): TestCaseResult[];
  summary(r: { passed: number; failed: number; skipped: number }): string;
}

// vitest 默认 reporter：每个用例独占一行，行首是状态符号（✓ 通过 / ×✗✕ 失败 / ↓○ 跳过），
// 也兼容整行以 PASS / FAIL 前缀开头的输出；行尾可能带 "(12ms)" 耗时后缀。
const VITEST_SYMBOL_LINE = /^([✓√×✗✕↓○])\s+(.+)$/;
const VITEST_WORD_LINE = /^(PASS|FAIL)\s+(.+)$/;
const VITEST_DURATION = /\((\d+(?:\.\d+)?)\s*ms\)$/;
const VITEST_SYMBOL_STATUS: Record<string, TestCaseResult['status']> = {
  '✓': 'passed',
  '√': 'passed',
  '×': 'failed',
  '✗': 'failed',
  '✕': 'failed',
  '↓': 'skipped',
  '○': 'skipped',
};

function vitestStatus(
  mark: string | undefined,
  word: string | undefined,
): TestCaseResult['status'] {
  if (mark) return VITEST_SYMBOL_STATUS[mark] ?? 'failed';
  return word === 'PASS' ? 'passed' : 'failed';
}

function parseVitestLine(line: string): TestCaseResult | null {
  const sym = VITEST_SYMBOL_LINE.exec(line);
  const word = sym === null ? VITEST_WORD_LINE.exec(line) : null;
  const mark = sym?.[1];
  const rawName = (sym?.[2] ?? word?.[2] ?? '').trim();
  if ((!mark && word === null) || !rawName) return null;
  const status = vitestStatus(mark, word?.[1]);
  const dur = VITEST_DURATION.exec(rawName);
  if (dur === null) return { name: rawName, status };
  return { name: rawName.slice(0, dur.index).trim(), status, durationMs: Number(dur[1]) };
}

const VITEST: FrameworkParser = {
  matches: (s) => /vitest|Test Files|Tests\s+\d+/i.test(s),
  parse(s) {
    const out: TestCaseResult[] = [];
    for (const raw of s.split('\n')) {
      const c = parseVitestLine(raw.trim());
      if (c === null) continue;
      if (c.status !== 'failed') {
        out.push(c);
        continue;
      }
      const error = extractError(s, c.name);
      out.push(error === undefined ? c : { ...c, error });
    }
    return dedupByName(out);
  },
  summary(r) {
    return `vitest: ${r.passed} passed, ${r.failed} failed, ${r.skipped} skipped`;
  },
};

const JEST: FrameworkParser = {
  matches: (s) => /jest|Jest|Tests:\s+[0-9]+ failed/i.test(s),
  parse(s) {
    const out: TestCaseResult[] = [];
    const re = /✓\s+(.+)|✕\s+(.+)|×\s+(.+)|FAIL\s+([^\n]+)|PASS\s+([^\n]+)/g;
    for (const m of s.matchAll(re)) {
      const text = m[0];
      const name = (m[2] ?? m[3] ?? m[4] ?? m[5] ?? '').trim();
      if (text.includes('✓') || text.includes('PASS')) out.push({ name, status: 'passed' });
      else if (text.includes('✕') || text.includes('×') || text.includes('FAIL'))
        out.push({ name, status: 'failed' });
    }
    return dedupByName(out);
  },
  summary(r) {
    return `jest: ${r.passed} passed, ${r.failed} failed, ${r.skipped} skipped`;
  },
};

const PYTEST: FrameworkParser = {
  matches: (s) => /pytest|::test_|=+\s+(PASSED|FAILED|ERROR)\s+=+/i.test(s),
  parse(s) {
    const out: TestCaseResult[] = [];
    const re =
      /(\S+::[\w_]+)\s+(PASSED|FAILED|ERROR|SKIPPED)|(PASSED|FAILED|ERROR)\s+(\S+::[\w_]+)/g;
    for (const m of s.matchAll(re)) {
      const name = (m[1] ?? m[4] ?? '').trim();
      const status = (m[2] ?? m[3] ?? '').toLowerCase();
      if (!name || !status) continue;
      if (status === 'passed') out.push({ name, status: 'passed' });
      else if (status === 'skipped') out.push({ name, status: 'skipped' });
      else {
        const errMsg = extractError(s, name);
        out.push(
          errMsg !== undefined
            ? { name, status: 'failed', error: errMsg }
            : { name, status: 'failed' },
        );
      }
    }
    return dedupByName(out);
  },
  summary(r) {
    return `pytest: ${r.passed} passed, ${r.failed} failed, ${r.skipped} skipped`;
  },
};

const GOTEST: FrameworkParser = {
  matches: (s) => /go test|PASS$|FAIL$|--- PASS|--- FAIL|ok\s+github\.com/i.test(s),
  parse(s) {
    const out: TestCaseResult[] = [];
    const re = /=== RUN\s+([^\n]+)|--- (PASS|FAIL|SKIP):\s+([^\n]+)/g;
    for (const m of s.matchAll(re)) {
      const name = (m[1] ?? m[3] ?? '').trim();
      const status = m[2]?.toLowerCase();
      if (!name || !status) continue;
      if (status === 'pass') out.push({ name, status: 'passed' });
      else if (status === 'skip') out.push({ name, status: 'skipped' });
      else {
        const errMsg = extractError(s, name);
        out.push(
          errMsg !== undefined
            ? { name, status: 'failed', error: errMsg }
            : { name, status: 'failed' },
        );
      }
    }
    return dedupByName(out);
  },
  summary(r) {
    return `go test: ${r.passed} passed, ${r.failed} failed, ${r.skipped} skipped`;
  },
};

const PARSERS: FrameworkParser[] = [VITEST, JEST, PYTEST, GOTEST];

function detectFramework(s: string): FrameworkParser {
  for (const p of PARSERS) if (p.matches(s)) return p;
  return VITEST;
}

export function analyzeTestOutput(input: TestAnalyzeInput): Result<TestAnalyzeOutput> {
  if (!input || typeof input.output !== 'string') {
    return err(new ToolValidationError({ message: 'output required' }));
  }
  const explicitFramework =
    input.framework && input.framework !== 'auto' ? input.framework : undefined;
  const parser = explicitFramework
    ? (PARSERS.find((p) =>
        p.summary({ passed: 0, failed: 0, skipped: 0 }).toLowerCase().startsWith(explicitFramework),
      ) ?? detectFramework(input.output))
    : detectFramework(input.output);
  const cases = parser.parse(input.output);
  const passed = cases.filter((c) => c.status === 'passed').length;
  const failed = cases.filter((c) => c.status === 'failed').length;
  const skipped = cases.filter((c) => c.status === 'skipped').length;
  const summary = parser.summary({ passed, failed, skipped }) as string;
  const frameworkName =
    parser === VITEST ? 'vitest' : parser === JEST ? 'jest' : parser === PYTEST ? 'pytest' : 'go';
  return ok({
    framework: frameworkName,
    total: cases.length,
    passed,
    failed,
    skipped,
    cases,
    summary,
  });
}

export const testAnalyzeTool: Tool<TestAnalyzeInput, TestAnalyzeOutput> = {
  manifest: makeManifest({
    name: 'test_analyze',
    title: 'Analyze Test Output',
    description: '解析 vitest/jest/pytest/go test 输出为结构化结果，避免把海量原始输出塞进上下文。',
    whenToUse: '运行测试后需要快速提取失败用例',
    permission: 'read',
    stages: ['verify'],
    tags: ['test'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['output'],
      properties: { output: { type: 'string' }, framework: { type: 'string' } },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['output'] !== 'string')
      return err(new ToolValidationError({ message: 'output required' }));
    return ok({
      output: i['output'],
      framework: (i['framework'] as TestAnalyzeInput['framework']) ?? 'auto',
    });
  },
  async execute(input): Promise<Result<TestAnalyzeOutput>> {
    return analyzeTestOutput(input);
  },
};

function dedupByName(cases: TestCaseResult[]): TestCaseResult[] {
  const seen = new Map<string, TestCaseResult>();
  for (const c of cases) {
    if (!seen.has(c.name)) seen.set(c.name, c);
  }
  return [...seen.values()];
}

function extractError(s: string, name: string): string | undefined {
  const idx = s.indexOf(name);
  if (idx < 0) return undefined;
  const slice = s.slice(idx, idx + 1000);
  const lines = slice.split('\n').slice(0, 8);
  const errLines: string[] = [];
  for (const ln of lines) {
    if (/error|Error:|Exception:|panic:|FAIL/.test(ln)) errLines.push(ln);
    if (errLines.length >= 4) break;
  }
  return errLines.join('\n') || undefined;
}
