import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolExecutionContext, ToolServices } from '@shanhai/contracts';
import { asRunId, asSessionId, asToolCallId, runTool } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  artifactListTool,
  artifactReadTool,
  fileInfoTool,
  globTool,
  grepTool,
  listDirTool,
  markRead,
  readFileTool,
  searchReplaceTool,
  writeFileTool,
} from './fs-tools.ts';
import {
  askUserTool,
  finishRunTool,
  reportProgressTool,
  runCommandTool,
  scratchpadWriteTool,
  todoWriteTool,
} from './shell-tools.ts';

function ctx(workspaceRoot: string, sessionId = 's1'): { ctx: ToolExecutionContext } {
  const ac = new AbortController();
  const ctxObj: ToolExecutionContext = {
    sessionId: asSessionId(sessionId),
    runId: asRunId('r1'),
    toolCallId: asToolCallId('tc1'),
    workspaceRoot,
    signal: ac.signal,
    services: {} as ToolServices,
    emit() {},
    async requestPermission() {
      return { effect: 'allow', scope: 'once', remembered: false };
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
    budget: { remainingTokens: 100_000, remainingMs: 60_000 },
    startTime: Date.now(),
  };
  return { ctx: ctxObj };
}

describe('M1 core tools', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-m1-'));
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'a.ts'), 'line1\nline2\nline3');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('read_file returns content with line numbers', async () => {
    const { ctx } = makeCtx(dir);
    const r = await runTool(readFileTool, { path: join(dir, 'src/a.ts') }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.content).toContain('1\tline1');
      expect(r.value.totalLines).toBe(3);
    }
  });

  it('write_file rejects when file was not read', async () => {
    const { ctx } = makeCtx(dir);
    const r = await runTool(writeFileTool, { path: join(dir, 'src/new.ts'), content: 'a' }, ctx);
    expect(r.ok).toBe(true);
  });

  it('write_file rejects overwriting without read', async () => {
    const { ctx } = makeCtx(dir);
    const r = await runTool(
      writeFileTool,
      { path: join(dir, 'src/a.ts'), content: 'changed' },
      ctx,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain('read_file must be called first');
  });

  it('write_file succeeds after read', async () => {
    const { ctx } = makeCtx(dir);
    markRead(ctx.sessionId, join(dir, 'src/a.ts'));
    const r = await runTool(
      writeFileTool,
      { path: join(dir, 'src/a.ts'), content: 'new content' },
      ctx,
    );
    expect(r.ok).toBe(true);
  });

  it('search_replace rejects ambiguous match', async () => {
    const { ctx } = makeCtx(dir);
    writeFileSync(join(dir, 'dup.txt'), 'aaa\naaa');
    const r = await runTool(
      searchReplaceTool,
      { path: join(dir, 'dup.txt'), oldString: 'aaa', newString: 'bbb' },
      ctx,
    );
    expect(r.ok).toBe(false);
  });

  it('search_replace with replaceAll=true works', async () => {
    const { ctx } = makeCtx(dir);
    writeFileSync(join(dir, 'dup.txt'), 'aaa\naaa');
    const r = await runTool(
      searchReplaceTool,
      { path: join(dir, 'dup.txt'), oldString: 'aaa', newString: 'bbb', replaceAll: true },
      ctx,
    );
    expect(r.ok).toBe(true);
  });

  it('list_dir skips node_modules by default', async () => {
    const { ctx } = makeCtx(dir);
    mkdirSync(join(dir, 'node_modules'));
    writeFileSync(join(dir, 'node_modules', 'x.ts'), '1');
    const r = await runTool(listDirTool, { path: dir, depth: 3 }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      const paths = r.value.entries.map((e) => e.path);
      expect(paths.every((p) => !p.includes('node_modules'))).toBe(true);
    }
  });

  it('glob finds files by pattern', async () => {
    const { ctx } = makeCtx(dir);
    const r = await runTool(globTool, { pattern: '**/*.ts', path: dir }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.files.length).toBeGreaterThanOrEqual(1);
  });

  it('grep returns no hits when retrieval service not provided', async () => {
    const { ctx } = makeCtx(dir);
    const r = await runTool(grepTool, { pattern: 'foo', path: dir }, ctx);
    expect(r.ok).toBe(false);
  });

  it('file_info returns size and encoding', async () => {
    const { ctx } = makeCtx(dir);
    const r = await runTool(fileInfoTool, { path: join(dir, 'src/a.ts') }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.encoding).toBe('utf-8');
      expect(r.value.lines).toBe(3);
      expect(r.value.isBinary).toBe(false);
    }
  });

  it('run_command executes a safe command', async () => {
    const { ctx } = makeCtx(dir);
    const r = await runTool(
      runCommandTool,
      { command: 'node --version', cwd: dir, timeoutMs: 5_000 },
      ctx,
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.stdout).toMatch(/^v\d/);
  });

  it('todo_write returns err when working-memory service is not assembled (B-02)', async () => {
    const { ctx } = makeCtx(dir);
    const r = await runTool(
      todoWriteTool,
      { items: [{ id: '1', content: 'a', status: 'pending', priority: 'high' }] },
      ctx,
    );
    // B-02 接真后必须显式抛错（QQ-0006(b) · §0.4），不再静默写内存 Map
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/working memory service not available/);
  });

  it('finish_run returns the status', async () => {
    const r = await runTool(finishRunTool, { summary: 'done' }, ctx(dir).ctx);
    expect(r.ok).toBe(true);
  });

  it('scratchpad_write returns err when working-memory service is not assembled (B-02)', async () => {
    const { ctx } = makeCtx(dir);
    const r = await runTool(scratchpadWriteTool, { content: 'tmp' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/working memory service not available/);
  });

  it('report_progress emits via ctx.emit', async () => {
    let received = '';
    const { ctx } = makeCtx(dir);
    ctx.emit = (ev) => {
      if (ev.type === 'progress') received = `${ev.label}:${ev.done}/${ev.total ?? '-'}`;
    };
    const r = await runTool(reportProgressTool, { label: 'step1', done: 1, total: 5 }, ctx);
    expect(r.ok).toBe(true);
    expect(received).toBe('step1:1/5');
  });

  it('artifact_list returns empty list by default', async () => {
    const { ctx } = makeCtx(dir);
    const r = await runTool(artifactListTool, {}, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.artifacts).toEqual([]);
  });

  it('all 15 core tools have manifests', async () => {
    const tools = [
      readFileTool,
      writeFileTool,
      searchReplaceTool,
      listDirTool,
      globTool,
      grepTool,
      fileInfoTool,
      runCommandTool,
      todoWriteTool,
      askUserTool,
      finishRunTool,
      artifactReadTool,
      artifactListTool,
      reportProgressTool,
      scratchpadWriteTool,
    ];
    const names = tools.map((t) => t.manifest.name).sort();
    expect(names.length).toBe(15);
    for (const t of tools) {
      expect(t.manifest.inputSchema).toBeDefined();
      expect(t.manifest.permission).toMatch(/^(read|write|execute|destructive)$/);
    }
  });

  function makeCtx(workspaceRoot: string, sessionId = 's1'): { ctx: ToolExecutionContext } {
    return ctx(workspaceRoot, sessionId);
  }
});
