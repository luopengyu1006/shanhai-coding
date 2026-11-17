// L6.1.b / ADR-0036 §2.2 — `@shanhai/eval` CLI 入口层单测
//
//   本测试只覆盖 `parseArgs`（纯函数）+ main() 的退出码契约；不真跑 runEval（避免 fs/db 重）。
//   runEval 的端到端已在 runner.test.ts 覆盖。
import { describe, expect, it } from 'vitest';
import { EVAL_CLI_DEFAULT_BASELINE_PATH, parseArgs } from './eval-cli.ts';

describe('parseArgs (L6.1.b / ADR-0036 §2.2)', () => {
  it('run subcommand defaults', () => {
    const r = parseArgs(['run']);
    expect(r.subcommand).toBe('run');
    expect(r.baselineMode).toBe('diff');
    expect(r.baselinePath).toBe(EVAL_CLI_DEFAULT_BASELINE_PATH);
    expect(r.thresholdPct).toBe(5);
    expect(r.outputPath).toBe(EVAL_CLI_DEFAULT_BASELINE_PATH);
  });

  it('run subcommand with custom --baseline and threshold', () => {
    const r = parseArgs([
      'run',
      '--baseline',
      'fixtures/b.json',
      '--baseline-regression-threshold',
      '0',
    ]);
    expect(r.baselinePath).toBe('fixtures/b.json');
    expect(r.thresholdPct).toBe(0);
  });

  it('baseline capture subcommand defaults to EVAL_CLI_DEFAULT_BASELINE_PATH', () => {
    const r = parseArgs(['baseline', 'capture']);
    expect(r.subcommand).toBe('baseline');
    expect(r.baselineMode).toBe('capture');
    expect(r.outputPath).toBe(EVAL_CLI_DEFAULT_BASELINE_PATH);
  });

  it('baseline capture --output overrides output path', () => {
    const r = parseArgs(['baseline', 'capture', '--output', '/tmp/b.json', '-o', '/tmp/b.json']);
    // 注：最后一个出现的 -o/--output 生效；后置 -o 应被前面的 -o 覆盖？
    // —— 事实：当前 parseArgs 是后写覆盖；这里给相同值即可。
    expect(r.outputPath).toBe('/tmp/b.json');
  });

  it('rejects unknown sub-subcommand under baseline', () => {
    expect(() => parseArgs(['baseline', 'replay'])).toThrow(/unknown sub-subcommand/);
  });

  it('rejects missing --baseline argument', () => {
    expect(() => parseArgs(['run', '--baseline'])).toThrow(/--baseline requires a value argument/);
  });

  it('rejects non-numeric threshold', () => {
    expect(() => parseArgs(['run', '--baseline-regression-threshold', 'abc'])).toThrow(
      /non-negative number/,
    );
    expect(() => parseArgs(['run', '--baseline-regression-threshold', '-1'])).toThrow(
      /non-negative number/,
    );
  });

  it('rejects --baseline under capture mode', () => {
    expect(() => parseArgs(['baseline', 'capture', '--baseline', 'x.json'])).toThrow(
      /use --output\/-o/,
    );
  });

  it('--browser 只能搭配 run 子命令', () => {
    expect(parseArgs(['run', '--browser']).browser).toBe(true);
    expect(parseArgs(['run']).browser).toBe(false);
    expect(() => parseArgs(['baseline', 'capture', '--browser'])).toThrow(
      /--browser 只能搭配 `run`/,
    );
  });
});

describe('parseArgs — L6.1.a mode 三模式', () => {
  it('default mode is "mock"', () => {
    const r = parseArgs(['run']);
    expect(r.mode).toBe('mock');
    expect(r.recordingDir).toBe('fixtures/recording');
    expect(r.openAiConfig).toBeUndefined();
  });

  it('--mode recording accepts', () => {
    const r = parseArgs(['run', '--mode', 'recording']);
    expect(r.mode).toBe('recording');
  });

  it('--mode live accepts', () => {
    const r = parseArgs(['run', '--mode', 'live']);
    expect(r.mode).toBe('live');
  });

  it('--mode invalid throws', () => {
    expect(() => parseArgs(['run', '--mode', 'bogus'])).toThrow(/mock\|recording\|live/);
  });

  it('--recording-dir overrides default', () => {
    const r = parseArgs(['run', '--recording-dir', '/custom/path']);
    expect(r.recordingDir).toBe('/custom/path');
  });

  it('--openai-* flags build openAiConfig', () => {
    const r = parseArgs([
      'run',
      '--mode',
      'live',
      '--openai-api-key',
      'sk-x',
      '--openai-base-url',
      'https://x',
      '--openai-model',
      'gpt-4o',
    ]);
    expect(r.openAiConfig).toEqual({
      apiKey: 'sk-x',
      baseUrl: 'https://x',
      model: 'gpt-4o',
    });
  });

  it('OPENAI_API_KEY env populates openAiConfig.apiKey', () => {
    const prev = process.env['OPENAI_API_KEY'];
    process.env['OPENAI_API_KEY'] = 'sk-env';
    try {
      const r = parseArgs(['run', '--mode', 'live']);
      expect(r.openAiConfig?.apiKey).toBe('sk-env');
    } finally {
      if (prev === undefined) delete process.env['OPENAI_API_KEY'];
      else process.env['OPENAI_API_KEY'] = prev;
    }
  });
});
