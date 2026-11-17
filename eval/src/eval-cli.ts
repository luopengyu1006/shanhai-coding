// L6.1.b / ADR-0036 §2.2 — `@shanhai/eval` CLI entrypoint
//
// shanhai-eval exit codes (independent of SPEC §17.2 shanhai run exit codes):
//   0  all-pass + no baseline regression
//   1  Eval cases failed (runner reports passed=false)
//   2  baseline regression > threshold
//   3  config error / read error / unexpected
//
// Usage:
//   shanhai-eval run [--mode mock|recording|live] [--baseline <path>] [--baseline-regression-threshold <pct>]
//                    [--recording-dir <dir>] [--openai-api-key <k>] [--openai-base-url <u>] [--openai-model <m>]
//   shanhai-eval baseline capture [--output <path>]
//
// PR-B (L6.1.a + L6.1.c) adds --mode/--recording-dir/--openai-* flags. PR-A (L6.1.b) shipped only
// baseline compare + baseline capture.
//
// §0.1 discipline: this file is the single boundary with side effects.
// Never silent-degrade (QQ-0006 lesson).
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { aggregateBaseline, diffBaselines, pickExitCode } from './baseline.ts';
import {
  BaselineFormatError,
  readBaselineJson,
  readCommitSha,
  writeBaselineJson,
} from './baseline-io.ts';
import {
  BrowserEvalConfigError,
  type BrowserEvalReport,
  runBrowserClosureEvalWithTempDir,
} from './browser-eval.ts';
import { EvalConfigError, type EvalMode } from './mode.ts';
import { type EvalReport, runEval } from './runner.ts';

export const EVAL_CLI_DEFAULT_BASELINE_PATH = 'fixtures/baseline.json' as const;
const EVAL_CLI_DEFAULT_THRESHOLD_PCT = 5 as const;
const EVAL_CLI_DEFAULT_MODE: EvalMode = 'mock';
const EVAL_CLI_DEFAULT_RECORDING_DIR = 'fixtures/recording' as const;

interface ParsedArgs {
  readonly subcommand: 'run' | 'baseline';
  readonly baselineMode: 'capture' | 'diff';
  readonly baselinePath: string;
  readonly thresholdPct: number;
  readonly outputPath: string;
  readonly mode: EvalMode;
  readonly recordingDir: string;
  /** true = 只跑浏览器闭环场景（真实 Chrome，指标含二次任务零 LLM），跳过 baseline diff。 */
  readonly browser: boolean;
  readonly openAiConfig?: {
    readonly apiKey: string;
    readonly baseUrl: string;
    readonly model: string;
  };
}

class CliConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliConfigError';
  }
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const subcommand = detectSubcommand(argv);
  const baselineMode: 'capture' | 'diff' =
    subcommand === 'baseline' ? detectBaselineMode(argv) : 'diff';
  const baselinePath = resolveBaselinePath(argv, subcommand);
  const thresholdPct = parseThreshold(argv);
  const outputPath = parseOutputPath(argv);
  const mode = parseMode(argv);
  const recordingDir = parseRecordingDir(argv);
  const openAiConfig = parseOpenAiConfig(argv);
  const browser = argv.includes('--browser');
  assertCaptureConsistency(subcommand, baselineMode, baselinePath);
  if (browser && subcommand === 'baseline') {
    throw new CliConfigError('--browser 只能搭配 `run` 子命令');
  }
  return {
    subcommand,
    baselineMode,
    baselinePath,
    thresholdPct,
    outputPath,
    mode,
    recordingDir,
    browser,
    ...(openAiConfig ? { openAiConfig } : {}),
  };
}

function detectSubcommand(argv: readonly string[]): 'run' | 'baseline' {
  const subIdx = argv.indexOf('run');
  const capIdx = argv.indexOf('baseline');
  if (capIdx === -1) return 'run';
  if (subIdx === -1 || capIdx < subIdx) return 'baseline';
  return 'run';
}

function detectBaselineMode(argv: readonly string[]): 'capture' {
  const capIdx = argv.indexOf('baseline');
  const mode = capIdx >= 0 ? argv[capIdx + 1] : undefined;
  if (mode !== 'capture') {
    throw new CliConfigError(
      `unknown sub-subcommand: baseline ${mode ?? '<missing>'}  (expected: baseline capture)`,
    );
  }
  return 'capture';
}

function resolveBaselinePath(argv: readonly string[], subcommand: 'run' | 'baseline'): string {
  const explicit = readFlagValue(argv, '--baseline');
  if (explicit) return explicit;
  if (subcommand === 'run') return EVAL_CLI_DEFAULT_BASELINE_PATH;
  return EVAL_CLI_DEFAULT_BASELINE_PATH;
}

function parseThreshold(argv: readonly string[]): number {
  const next = readFlagValue(argv, '--baseline-regression-threshold');
  if (next === null) return EVAL_CLI_DEFAULT_THRESHOLD_PCT;
  const n = Number(next);
  if (!Number.isFinite(n) || n < 0) {
    throw new CliConfigError(
      `--baseline-regression-threshold must be a non-negative number, got: ${next}`,
    );
  }
  return n;
}

function parseOutputPath(argv: readonly string[]): string {
  const out = readFlagValue(argv, '--output') ?? readFlagValue(argv, '-o');
  return out ?? EVAL_CLI_DEFAULT_BASELINE_PATH;
}

function assertCaptureConsistency(
  subcommand: 'run' | 'baseline',
  baselineMode: 'capture' | 'diff',
  baselinePath: string,
): void {
  if (
    subcommand === 'baseline' &&
    baselineMode === 'capture' &&
    baselinePath !== EVAL_CLI_DEFAULT_BASELINE_PATH
  ) {
    throw new CliConfigError('in `baseline capture` mode use --output/-o instead of --baseline');
  }
}

function readFlagValue(argv: readonly string[], flag: string): string | null {
  const idx = argv.indexOf(flag);
  if (idx === -1) return null;
  const next = argv[idx + 1];
  if (next === undefined) {
    throw new CliConfigError(`${flag} requires a value argument`);
  }
  return next;
}

function parseMode(argv: readonly string[]): EvalMode {
  const raw = readFlagValue(argv, '--mode');
  if (raw === null) return EVAL_CLI_DEFAULT_MODE;
  if (raw === 'mock' || raw === 'recording' || raw === 'live') return raw;
  throw new CliConfigError(`--mode must be one of mock|recording|live, got: ${raw}`);
}

function parseRecordingDir(argv: readonly string[]): string {
  return readFlagValue(argv, '--recording-dir') ?? EVAL_CLI_DEFAULT_RECORDING_DIR;
}

interface ParsedOpenAiConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly model: string;
}

function parseOpenAiConfig(argv: readonly string[]): ParsedOpenAiConfig | undefined {
  const apiKey = readFlagValue(argv, '--openai-api-key') ?? process.env['OPENAI_API_KEY'];
  const baseUrl =
    readFlagValue(argv, '--openai-base-url') ??
    process.env['OPENAI_BASE_URL'] ??
    'https://api.openai.com/v1';
  const model =
    readFlagValue(argv, '--openai-model') ?? process.env['OPENAI_MODEL'] ?? 'gpt-4o-mini';
  // 仅在 user 显式提供了 key 时返回完整 config；否则让 selectProviderForCase 抛 EvalConfigError（mode='live'）
  if (!apiKey || apiKey.length === 0) return undefined;
  return { apiKey, baseUrl, model };
}

interface EvalRunResult {
  readonly reports: readonly EvalReport[];
  readonly allPassed: boolean;
}

async function collectReports(args: ParsedArgs, dataDir: string): Promise<EvalRunResult> {
  let reports: readonly EvalReport[];
  try {
    reports = await runEval({
      dataDir,
      mode: args.mode,
      recordingDir: args.recordingDir,
      ...(args.openAiConfig ? { openAiConfig: args.openAiConfig } : {}),
      onRecordingMiss: (caseId, dir) => {
        process.stderr.write(`[recording MISS] case=${caseId} dir=${dir}\n`);
      },
    });
  } catch (err) {
    if (err instanceof EvalConfigError) {
      throw new CliConfigError(err.message);
    }
    throw err;
  }
  if (reports.length === 0) {
    throw new CliConfigError('runner produced 0 reports (empty fixture set)');
  }
  const totalPassed = reports.filter((r) => r.passed).length;
  return { reports, allPassed: reports.length === totalPassed };
}

async function handleCapture(args: ParsedArgs, result: EvalRunResult): Promise<number> {
  const baseline = aggregateBaseline(result.reports, {
    capturedAt: new Date().toISOString(),
    commitSha: readCommitSha(process.cwd()),
  });
  await writeBaselineJson(args.outputPath, baseline);
  process.stdout.write(`[shanhai-eval] baseline captured: ${args.outputPath}\n`);
  return result.allPassed ? 0 : 1;
}

async function handleDiff(args: ParsedArgs, result: EvalRunResult): Promise<number> {
  const baseline = aggregateBaseline(result.reports, {
    capturedAt: new Date().toISOString(),
    commitSha: readCommitSha(process.cwd()),
  });
  let loaded: import('./baseline.ts').BaselineReport;
  try {
    loaded = await readBaselineJson(args.baselinePath);
  } catch (err) {
    if (err instanceof BaselineFormatError) {
      process.stderr.write(`[shanhai-eval] baseline error: ${err.message}\n`);
      return 3;
    }
    process.stderr.write(`[shanhai-eval] unexpected: ${(err as Error).message}\n`);
    return 3;
  }
  const diff = diffBaselines(loaded, baseline, args.thresholdPct);
  const exitCode = pickExitCode(diff);
  if (exitCode !== 0) {
    printRegressions(diff.regressions, args.thresholdPct);
    return 2;
  }
  printOk(result.reports.length, countPassed(result.reports), args.thresholdPct);
  return result.allPassed ? 0 : 1;
}

function countPassed(reports: readonly EvalReport[]): number {
  return reports.filter((r) => r.passed).length;
}

function printRegressions(
  regressions: readonly import('./baseline.ts').BaselineRegression[],
  thresholdPct: number,
): void {
  process.stderr.write(
    `[shanhai-eval] baseline regression detected (threshold ${thresholdPct}pp):\n`,
  );
  for (const r of regressions) {
    process.stderr.write(
      `  - ${r.scope}: baseline=${(r.baselineRate * 100).toFixed(2)}% current=${(r.currentRate * 100).toFixed(2)}% drop=${r.dropPct.toFixed(2)}pp\n`,
    );
  }
}

function printOk(total: number, passed: number, thresholdPct: number): void {
  process.stdout.write(
    `[shanhai-eval] baseline ok: ${passed}/${total} passed (threshold ${thresholdPct}pp)\n`,
  );
}

async function main(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args.browser) {
    return handleBrowser();
  }
  const dataDir = mkdtempSync(join(tmpdir(), 'shanhai-eval-'));
  let result: EvalRunResult;
  try {
    result = await collectReports(args, dataDir);
  } catch (err) {
    process.stderr.write(`[shanhai-eval] ${(err as Error).message}\n`);
    return 3;
  }
  if (args.subcommand === 'baseline' && args.baselineMode === 'capture') {
    return handleCapture(args, result);
  }
  return handleDiff(args, result);
}

/** --browser：真实 Chrome 上的浏览器闭环 eval，报告逐场景打印，不进 baseline。 */
async function handleBrowser(): Promise<number> {
  let run: Awaited<ReturnType<typeof runBrowserClosureEvalWithTempDir>>;
  try {
    run = await runBrowserClosureEvalWithTempDir();
  } catch (err) {
    if (err instanceof BrowserEvalConfigError) {
      process.stderr.write(`[shanhai-eval] ${err.message}\n`);
      return 3;
    }
    throw err;
  }
  try {
    for (const report of run.reports) {
      const head =
        `[browser-eval] ${report.passed ? 'PASS' : 'FAIL'} ${report.scenarioId} ${report.name}` +
        ` synthesis=${report.metrics.synthesisCalls} learn=${report.metrics.learnCalls} task=${report.metrics.taskCalls}`;
      process.stdout.write(`${head}\n`);
      for (const error of report.errors) {
        process.stderr.write(`  - ${error}\n`);
      }
    }
    const passed = run.reports.filter((r: BrowserEvalReport) => r.passed).length;
    process.stdout.write(`[browser-eval] ${passed}/${run.reports.length} scenarios passed\n`);
    return passed === run.reports.length ? 0 : 1;
  } finally {
    await run.cleanup();
  }
}

function isEntrypoint(): boolean {
  // CR-LF / drive-letter / case normalization across platforms.
  // Resolving both paths avoids '/d:/...' vs 'D:\...' comparison failure on Windows.
  if (!process.argv[1]) return false;
  const argv1 = resolve(process.argv[1]).toLowerCase();
  const thisFile = resolve(fileURLToPath(import.meta.url)).toLowerCase();
  return argv1 === thisFile;
}

if (isEntrypoint()) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`[shanhai-eval] unexpected: ${(err as Error).message}\n`);
      process.exit(3);
    },
  );
}

export { main };
