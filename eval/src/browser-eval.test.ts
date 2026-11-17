import { findChromeExecutable } from '@shanhai/browser-agent';
import { describe, expect, it } from 'vitest';
import { runBrowserClosureEvalWithTempDir } from './browser-eval.ts';

const CHROME_PATH = (() => {
  try {
    return findChromeExecutable(null);
  } catch {
    return null;
  }
})();

describe.skipIf(CHROME_PATH === null)('browser closure eval (real Chrome)', () => {
  it('runs all closure scenarios: first-run synthesis → zero-LLM replay → cache invalidation → assertions → stuck', async () => {
    const { reports, cleanup } = await runBrowserClosureEvalWithTempDir();
    try {
      expect(reports.map((r) => r.scenarioId)).toEqual([
        'browser-closure-001',
        'browser-closure-002',
        'browser-closure-003',
        'browser-closure-004',
      ]);

      for (const report of reports) {
        expect(report.errors, `${report.scenarioId}: ${report.errors.join(';')}`).toEqual([]);
        expect(report.passed, report.scenarioId).toBe(true);
      }

      // 核心指标：首跑 1 次合成、二次零合成、全程零 crawl。
      const first = reports[0]!;
      expect(first.metrics).toEqual({ synthesisCalls: 1, learnCalls: 0, taskCalls: 2 });

      // 缓存失效 → 重新合成 1 次；断言与 STUCK 场景不消耗 LLM。
      const invalidation = reports[2]!;
      expect(invalidation.metrics.synthesisCalls).toBe(1);
      expect(reports[1]!.metrics.synthesisCalls).toBe(0);
      expect(reports[3]!.metrics.synthesisCalls).toBe(0);
    } finally {
      await cleanup();
    }
  }, 180_000);
});
