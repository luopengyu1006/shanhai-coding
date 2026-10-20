import { readFileSync } from 'node:fs';
import { appendToolArgsFragment, parseToolArgsText, unpackRawArgs } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { tryExtractOutermostJsonObject } from './orchestrator.ts';

interface ReplaySample {
  vendor: string;
  raw: string;
  expectedCommand: string;
}

function loadSamples(): ReplaySample[] {
  const file = new URL('./fixtures/tool-args-cumulative.jsonl', import.meta.url);
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as ReplaySample);
}

function replayCumulativeSnapshots(json: string): unknown {
  // 模拟非规范网关：每片都重发「截至当前的完整快照」。
  const cuts = [0.25, 0.5, 0.75, 1].map((ratio) => Math.max(1, Math.floor(json.length * ratio)));
  let buffer = '';
  for (const cut of cuts) {
    buffer = appendToolArgsFragment(buffer, json.slice(0, cut)).next;
  }
  const parsed = parseToolArgsText(buffer);
  return parsed.ok ? parsed.value : null;
}

function replayIncrementalFragments(json: string): unknown {
  const size = 7;
  let buffer = '';
  for (let i = 0; i < json.length; i += size) {
    buffer = appendToolArgsFragment(buffer, json.slice(i, i + size)).next;
  }
  const parsed = parseToolArgsText(buffer);
  return parsed.ok ? parsed.value : null;
}

describe('tool args replay: real MiniMax cumulative snapshots', () => {
  const samples = loadSamples();

  it('fixture contains representative failures', () => {
    expect(samples.length).toBeGreaterThanOrEqual(6);
  });

  it.each(samples.map((s) => [s.vendor, s] as const))(
    '%s: __raw envelope restores the original command',
    (_vendor, sample) => {
      const args = unpackRawArgs({ __raw: sample.raw }) as { command?: unknown };
      expect(args.command).toBe(sample.expectedCommand);
    },
  );

  it.each(samples.map((s) => [s.vendor, s] as const))(
    '%s: cumulative stream merge restores the original command',
    (_vendor, sample) => {
      const json = JSON.stringify({ command: sample.expectedCommand });
      expect(replayCumulativeSnapshots(json)).toEqual({ command: sample.expectedCommand });
    },
  );

  it.each(samples.map((s) => [s.vendor, s] as const))(
    '%s: standard incremental stream still works',
    (_vendor, sample) => {
      const json = JSON.stringify({ command: sample.expectedCommand });
      expect(replayIncrementalFragments(json)).toEqual({ command: sample.expectedCommand });
    },
  );

  it('legacy extraction entrypoint delegates to the new parser', () => {
    const sample = samples[0];
    if (!sample) throw new Error('fixture is empty');
    expect(tryExtractOutermostJsonObject(sample.raw)).toMatchObject({
      command: sample.expectedCommand,
    });
  });
});
