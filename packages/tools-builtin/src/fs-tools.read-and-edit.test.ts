// §19 M5-?：read_and_edit 单测 —— 验证组合 read + search_replace 行为

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolExecutionContext } from '@shanhai/contracts';
import { asRunId, asSessionId, asToolCallId, runTool } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readAndEditTool } from './fs-tools.ts';

function ctx(workspaceRoot: string): ToolExecutionContext {
  const ac = new AbortController();
  return {
    sessionId: asSessionId('s'),
    runId: asRunId('r'),
    toolCallId: asToolCallId('tc'),
    workspaceRoot,
    signal: ac.signal,
    services: {} as never,
    emit() {},
    async requestPermission() {
      return { effect: 'allow', scope: 'once', remembered: false };
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
    budget: { remainingTokens: 1000, remainingMs: 1000 },
    startTime: Date.now(),
  };
}

let tmpDir = '';
beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'shanhai-read-and-edit-'));
});
afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('read_and_edit (M5-? shortcut)', () => {
  it('succeeds on first try without read-first precondition error', async () => {
    writeFileSync(join(tmpDir, 'a.ts'), 'function foo() { return 1; }\n');
    const r = await runTool(
      readAndEditTool,
      {
        path: join(tmpDir, 'a.ts'),
        oldString: 'function foo() {',
        newString: 'function fooV2() {',
      },
      ctx(tmpDir),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.replacements).toBe(1);
      expect(r.value.beforeContent).toContain('function foo() {');
      expect(r.value.afterContent).toContain('function fooV2() {');
      expect(r.value.contentHash).toMatch(/^[0-9a-f]{16}$/);
    }
  });

  it('reports oldString-not-found with suggestions, not precondition error', async () => {
    writeFileSync(join(tmpDir, 'b.ts'), 'function bar() { return 2; }\n');
    const r = await runTool(
      readAndEditTool,
      {
        path: join(tmpDir, 'b.ts'),
        oldString: 'definitely not in file',
        newString: 'whatever',
      },
      ctx(tmpDir),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      // §19 M5-1：toolError 在 ShanhaiError.details.toolError 里，r.error 是原始 Error。
      const te = (r.error as unknown as { details?: { toolError?: { toolErrorCode?: string } } })
        .details?.toolError;
      expect(te?.toolErrorCode).toBe('rejected');
      expect(r.error?.message).toMatch(/oldString not found/);
    }
  });

  it('refuses ambiguous match unless replaceAll=true', async () => {
    writeFileSync(join(tmpDir, 'c.ts'), 'foo\nfoo\n');
    const r = await runTool(
      readAndEditTool,
      {
        path: join(tmpDir, 'c.ts'),
        oldString: 'foo',
        newString: 'bar',
      },
      ctx(tmpDir),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const te = (r.error as unknown as { details?: { toolError?: { toolErrorCode?: string } } })
        .details?.toolError;
      expect(te?.toolErrorCode).toBe('rejected');
      expect(r.error?.message).toMatch(/matches 2 times/);
    }
  });

  it('replaceAll=true works on multiple matches', async () => {
    writeFileSync(join(tmpDir, 'd.ts'), 'foo\nfoo\nfoo\n');
    const r = await runTool(
      readAndEditTool,
      {
        path: join(tmpDir, 'd.ts'),
        oldString: 'foo',
        newString: 'bar',
        replaceAll: true,
      },
      ctx(tmpDir),
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.replacements).toBe(3);
  });

  it('returns resource_not_found for missing file', async () => {
    const r = await runTool(
      readAndEditTool,
      { path: join(tmpDir, 'no-such-file.ts'), oldString: 'x', newString: 'y' },
      ctx(tmpDir),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const te = (r.error as unknown as { details?: { toolError?: { toolErrorCode?: string } } })
        .details?.toolError;
      expect(te?.toolErrorCode).toBe('resource_not_found');
    }
  });
});
