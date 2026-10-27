// edit_file（原 read_and_edit）单测：自动读取 + 多处原子替换 + CRLF/冲突检测

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolExecutionContext } from '@shanhai/contracts';
import { asRunId, asSessionId, asToolCallId, runTool } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { editFileTool, readFileTool } from './fs-tools.ts';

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

describe('edit_file', () => {
  it('succeeds on first try without read-first precondition error', async () => {
    writeFileSync(join(tmpDir, 'a.ts'), 'function foo() { return 1; }\n');
    const r = await runTool(
      editFileTool,
      {
        path: join(tmpDir, 'a.ts'),
        edits: [{ oldString: 'function foo() {', newString: 'function fooV2() {' }],
      },
      ctx(tmpDir),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.replacements).toBe(1);
      expect(r.value.diff).toContain('- function foo() {');
      expect(r.value.diff).toContain('+ function fooV2() {');
      expect(r.value.contentHash).toMatch(/^[0-9a-f]{16}$/);
    }
  });

  it('empty expectedContentHash is treated as absent (no false conflict)', async () => {
    const path = join(tmpDir, 'empty-hash.ts');
    writeFileSync(path, 'before\n');
    await runTool(readFileTool, { path }, ctx(tmpDir));

    const r = await runTool(
      editFileTool,
      {
        path,
        edits: [{ oldString: 'before', newString: 'after' }],
        expectedContentHash: '',
      },
      ctx(tmpDir),
    );
    expect(r.ok).toBe(true);
    expect(readFileSync(path, 'utf-8')).toBe('after\n');
  });

  it('applies multiple edits atomically', async () => {
    const path = join(tmpDir, 'multi.ts');
    writeFileSync(path, 'const a = 1;\nconst b = 3;\n');
    const r = await runTool(
      editFileTool,
      {
        path,
        edits: [
          { oldString: 'const a = 1;', newString: 'const a = 2;' },
          { oldString: 'const b = 3;', newString: 'const b = 4;' },
        ],
      },
      ctx(tmpDir),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.replacements).toBe(2);
      expect(r.value.diff).toContain('+ const a = 2;');
      expect(r.value.diff).toContain('+ const b = 4;');
    }
    expect(readFileSync(path, 'utf-8')).toBe('const a = 2;\nconst b = 4;\n');
  });

  it('does not write when any edit fails', async () => {
    const path = join(tmpDir, 'atomic.ts');
    writeFileSync(path, 'alpha\n');
    const r = await runTool(
      editFileTool,
      {
        path,
        edits: [
          { oldString: 'alpha', newString: 'beta' },
          { oldString: 'missing', newString: 'x' },
        ],
      },
      ctx(tmpDir),
    );
    expect(r.ok).toBe(false);
    expect(readFileSync(path, 'utf-8')).toBe('alpha\n');
  });

  it('preserves CRLF while matching an LF oldString', async () => {
    const path = join(tmpDir, 'crlf.ts');
    writeFileSync(path, 'line1\r\nfoo\r\nline3\r\n');
    const r = await runTool(
      editFileTool,
      { path, edits: [{ oldString: 'foo', newString: 'bar' }] },
      ctx(tmpDir),
    );
    expect(r.ok).toBe(true);
    expect(readFileSync(path, 'utf-8')).toBe('line1\r\nbar\r\nline3\r\n');
  });

  it('detects external changes even without expectedContentHash', async () => {
    const path = join(tmpDir, 'conflict.ts');
    writeFileSync(path, 'before\n');
    await runTool(readFileTool, { path }, ctx(tmpDir));
    writeFileSync(path, 'changed externally\n');
    const r = await runTool(
      editFileTool,
      { path, edits: [{ oldString: 'changed externally', newString: 'ok' }] },
      ctx(tmpDir),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const te = (r.error as unknown as { details?: { toolError?: { toolErrorCode?: string } } })
        .details?.toolError;
      expect(te?.toolErrorCode).toBe('conflict');
    }
    expect(readFileSync(path, 'utf-8')).toBe('changed externally\n');
  });

  it('reports oldString-not-found with suggestions, not precondition error', async () => {
    writeFileSync(join(tmpDir, 'b.ts'), 'function bar() { return 2; }\n');
    const r = await runTool(
      editFileTool,
      {
        path: join(tmpDir, 'b.ts'),
        oldString: 'definitely not in file',
        newString: 'whatever',
      },
      ctx(tmpDir),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const te = (r.error as unknown as { details?: { toolError?: { toolErrorCode?: string } } })
        .details?.toolError;
      expect(te?.toolErrorCode).toBe('rejected');
      expect(r.error?.message).toMatch(/oldString not found/);
    }
  });

  it('refuses ambiguous match unless replaceAll=true', async () => {
    writeFileSync(join(tmpDir, 'c.ts'), 'foo\nfoo\n');
    const r = await runTool(
      editFileTool,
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
      editFileTool,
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

  it('rejects replaceAll with a too-short oldString', async () => {
    writeFileSync(join(tmpDir, 'e.ts'), 'a\na\n');
    const r = await runTool(
      editFileTool,
      {
        path: join(tmpDir, 'e.ts'),
        edits: [{ oldString: 'a', newString: 'b', replaceAll: true }],
      },
      ctx(tmpDir),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error?.message).toMatch(/at least 3 characters/);
  });

  it('reports normalized matches for full-width punctuation differences', async () => {
    const path = join(tmpDir, 'normalize.md');
    writeFileSync(path, '- **代码高亮**：highlight.js\n');
    const r = await runTool(
      editFileTool,
      {
        path,
        edits: [{ oldString: '- **代码高亮**: highlight.js', newString: '- x' }],
      },
      ctx(tmpDir),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const te = (
        r.error as unknown as {
          details?: {
            toolError?: {
              details?: { normalizedMatches?: Array<{ line: number }> };
            };
          };
        }
      ).details?.toolError;
      expect(te?.details?.normalizedMatches?.length).toBeGreaterThan(0);
    }
  });

  it('returns resource_not_found for missing file', async () => {
    const r = await runTool(
      editFileTool,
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
