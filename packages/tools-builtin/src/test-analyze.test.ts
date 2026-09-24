import { isOk, runTool } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { analyzeTestOutput, testAnalyzeTool } from './test-analyze.ts';

describe('test_analyze (M2-16)', () => {
  it('parses vitest output with mixed pass/fail', () => {
    const sample = `
✓ src/foo.test.ts > foo (12ms)
✗ src/foo.test.ts > bar fails
  Error: expected true to be false
✓ src/foo.test.ts > baz (5ms)
`.trim();
    const r = analyzeTestOutput({ output: sample });
    expect(isOk(r)).toBe(true);
    if (r.ok) {
      expect(r.value.framework).toBe('vitest');
      expect(r.value.passed).toBe(2);
      expect(r.value.failed).toBe(1);
    }
  });

  it('parses pytest output', () => {
    const sample = `test_x.py::test_a PASSED
test_x.py::test_b FAILED
test_x.py::test_c SKIPPED`;
    const r = analyzeTestOutput({ output: sample });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.framework).toBe('pytest');
      expect(r.value.passed).toBe(1);
      expect(r.value.failed).toBe(1);
      expect(r.value.skipped).toBe(1);
    }
  });

  it('parses go test output', () => {
    const sample = `
=== RUN   TestAdd
--- PASS: TestAdd (0.00s)
=== RUN   TestMul
--- FAIL: TestMul (0.00s)
    Error: mismatch
`;
    const r = analyzeTestOutput({ output: sample });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.framework).toBe('go');
      expect(r.value.passed).toBe(1);
      expect(r.value.failed).toBe(1);
    }
  });

  it('parses jest output with PASS/FAIL markers', () => {
    const sample = `
PASS src/jest.test.ts
FAIL src/jest.test.ts > nope
✕ should work
✓ should pass
`;
    const r = analyzeTestOutput({ output: sample });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.framework).toBe('jest');
      expect(r.value.passed).toBeGreaterThanOrEqual(1);
      expect(r.value.failed).toBeGreaterThanOrEqual(1);
    }
  });

  it('respects explicit framework', () => {
    const r = analyzeTestOutput({ output: 'test_x.py::test_a PASSED', framework: 'pytest' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.framework).toBe('pytest');
  });

  it('extracts error snippet for failed cases', () => {
    const sample = `test_x.py::test_b FAILED
Error: something went wrong
assertion failed`;
    const r = analyzeTestOutput({ output: sample });
    expect(r.ok).toBe(true);
    if (r.ok) {
      const failed = r.value.cases.find((c) => c.name === 'test_x.py::test_b');
      expect(failed?.error).toBeDefined();
    }
  });

  it('dedups case names', () => {
    const sample = '✓ foo\n✗ foo';
    const r = analyzeTestOutput({ output: sample });
    expect(r.ok).toBe(true);
    if (r.ok) {
      const foos = r.value.cases.filter((c) => c.name === 'foo');
      expect(foos.length).toBeLessThanOrEqual(1);
    }
  });

  it('tool returns ok with summary string', async () => {
    const r = await runTool(testAnalyzeTool, { output: 'test_x.py::test_a PASSED' }, {} as never);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.summary).toContain('passed');
  });

  it('tool rejects missing output', async () => {
    const r = await runTool(testAnalyzeTool, {} as never, {} as never);
    expect(r.ok).toBe(false);
  });

  it('handles empty output gracefully', () => {
    const r = analyzeTestOutput({ output: '' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.total).toBe(0);
    }
  });
});
