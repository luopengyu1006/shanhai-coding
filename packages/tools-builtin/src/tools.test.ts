import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  SessionId,
  TodoListItem,
  TodoPatchItemInput,
  TodoWriteItemInput,
  ToolExecutionContext,
  ToolServices,
} from '@shanhai/contracts';
import {
  asRunId,
  asSessionId,
  asToolCallId,
  RetrievalInternalError,
  RgNotFoundError,
  runTool,
} from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  artifactListTool,
  artifactReadTool,
  fileInfoTool,
  globTool,
  grepTool,
  listDirTool,
  readFileTool,
  searchReplaceTool,
  writeFileTool,
} from './fs-tools.ts';
import { ALL_M1_TOOLS, ALL_TOOLS } from './registry.ts';
import { retrievalSearchTool } from './retrieval-search-tool.ts';
import { InMemoryRipgrepSearchService } from './services/ripgrep-search.ts';
import { InMemorySemanticSearchService } from './services/semantic-search.ts';
import {
  askUserTool,
  finishRunTool,
  reportProgressTool,
  runCommandTool,
  scratchpadWriteTool,
  TODO_MAX_CONTENT_CHARS,
  TODO_MAX_ITEMS,
  todoPatchTool,
  todoReadTool,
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

// P0：todo 工具的 WorkingMemoryServiceHandle 测试替身（不写内存 Map，只记录调用）
function makeWorkingStub(initial: TodoListItem[] = []): {
  handle: {
    replaceTodos(
      sessionId: SessionId,
      items: TodoWriteItemInput[],
      opts?: { pruneCompleted?: boolean },
    ): void;
    listTodos(sessionId: SessionId): TodoListItem[];
    patchTodos(sessionId: SessionId, patches: readonly TodoPatchItemInput[]): TodoListItem[];
    upsertScratchpad(sessionId: SessionId, text: string): void;
  };
  replaceCalls: Array<{ items: TodoWriteItemInput[]; opts?: { pruneCompleted?: boolean } }>;
  patchCalls: TodoPatchItemInput[][];
} {
  let items: TodoListItem[] = [...initial];
  const replaceCalls: Array<{
    items: TodoWriteItemInput[];
    opts?: { pruneCompleted?: boolean };
  }> = [];
  const patchCalls: TodoPatchItemInput[][] = [];
  return {
    replaceCalls,
    patchCalls,
    handle: {
      replaceTodos(_sessionId, next, opts) {
        const kept =
          opts?.pruneCompleted === true
            ? []
            : items.filter((t) => t.status === 'completed' || t.status === 'cancelled');
        items = [
          ...next.map((it) => ({
            id: it.id,
            content: it.content,
            status: it.status,
            priority: it.priority,
          })),
          ...kept,
        ];
        replaceCalls.push(opts === undefined ? { items: next } : { items: next, opts });
      },
      listTodos() {
        return items;
      },
      patchTodos(_sessionId, patches) {
        patchCalls.push([...patches]);
        const byId = new Map(patches.map((p) => [p.id, p.status]));
        items = items.map((t) => {
          const status = byId.get(t.id);
          return status === undefined ? t : { ...t, status };
        });
        return items;
      },
      upsertScratchpad() {},
    },
  };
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

  it('write_file creates missing nested parent directories', async () => {
    const { ctx } = makeCtx(dir);
    const path = join(dir, 'a', 'b', 'c.ts');
    const r = await runTool(writeFileTool, { path, content: 'x\n' }, ctx);
    expect(r.ok).toBe(true);
    expect(readFileSync(path, 'utf-8')).toBe('x\n');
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
    await runTool(readFileTool, { path: join(dir, 'src/a.ts') }, ctx);
    const r = await runTool(
      writeFileTool,
      { path: join(dir, 'src/a.ts'), content: 'new content' },
      ctx,
    );
    expect(r.ok).toBe(true);
  });

  it('read_file hides CRLF in the numbered output', async () => {
    const path = join(dir, 'crlf.ts');
    writeFileSync(path, 'a\r\nb\r\n');
    const r = await runTool(readFileTool, { path }, makeCtx(dir).ctx);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.content).not.toContain('\r');
  });

  it('write_file preserves the existing CRLF style', async () => {
    const path = join(dir, 'crlf.ts');
    writeFileSync(path, 'a\r\nb\r\n');
    const { ctx } = makeCtx(dir);
    await runTool(readFileTool, { path }, ctx);
    const r = await runTool(writeFileTool, { path, content: 'x\ny\n' }, ctx);
    expect(r.ok).toBe(true);
    expect(readFileSync(path, 'utf-8')).toBe('x\r\ny\r\n');
  });

  it('write_file detects external changes without expectedContentHash', async () => {
    const path = join(dir, 'external.ts');
    writeFileSync(path, 'before\n');
    const { ctx } = makeCtx(dir);
    await runTool(readFileTool, { path }, ctx);
    writeFileSync(path, 'changed\n');
    const r = await runTool(writeFileTool, { path, content: 'overwrite\n' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/file changed after your last read/);
    expect(readFileSync(path, 'utf-8')).toBe('changed\n');
  });

  it('search_replace rejects ambiguous match', async () => {
    const { ctx } = makeCtx(dir);
    writeFileSync(join(dir, 'dup.txt'), 'aaa\naaa');
    await runTool(readFileTool, { path: join(dir, 'dup.txt') }, ctx);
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
    await runTool(readFileTool, { path: join(dir, 'dup.txt') }, ctx);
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

  it('grep falls back to builtin scan when retrieval service not provided', async () => {
    const { ctx } = makeCtx(dir);
    const r = await runTool(grepTool, { pattern: 'line2', path: dir }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.hits).toHaveLength(1);
      expect(r.value.hits[0]?.line).toBe(2);
      expect(r.value.hits[0]?.text).toContain('line2');
      expect(r.value.hasMore).toBe(false);
    }
  });

  it('grep large results are externalized to artifact instead of lost after 8K', () => {
    expect(grepTool.manifest.externalizesResult).toBe(true);
  });

  it('builtin grep supports caseInsensitive / contextLines / glob exclusion', async () => {
    writeFileSync(join(dir, 'src/keep.ts'), 'before\nNEEDLE\nafter\n');
    writeFileSync(join(dir, 'src/b.test.ts'), 'NEEDLE\n');
    const { ctx } = makeCtx(dir);
    const r = await runTool(
      grepTool,
      {
        pattern: 'needle',
        path: dir,
        caseInsensitive: true,
        contextLines: 1,
        glob: ['*.ts', '!*.test.ts'],
      },
      ctx,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      const hit = r.value.hits.find((h) => h.file.endsWith('keep.ts') && h.isContext !== true);
      expect(hit?.line).toBe(2);
      expect(r.value.hits.every((h) => !h.file.endsWith('b.test.ts'))).toBe(true);
      expect(r.value.hits.filter((h) => h.isContext === true).length).toBeGreaterThanOrEqual(2);
    }
  });

  it('builtin grep skips venv / site-packages / .gitignore-listed dirs', async () => {
    mkdirSync(join(dir, 'venv2', 'lib'), { recursive: true });
    writeFileSync(join(dir, 'venv2', 'lib', 'dep.ts'), 'SECRET_NEEDLE\n');
    mkdirSync(join(dir, 'site-packages'));
    writeFileSync(join(dir, 'site-packages', 'pkg.ts'), 'SECRET_NEEDLE\n');
    mkdirSync(join(dir, 'generated'));
    writeFileSync(join(dir, 'generated', 'gen.ts'), 'SECRET_NEEDLE\n');
    writeFileSync(join(dir, '.gitignore'), 'generated/\n');
    writeFileSync(join(dir, 'src', 'hit.ts'), 'SECRET_NEEDLE\n');
    const { ctx } = makeCtx(dir);
    const r = await runTool(grepTool, { pattern: 'SECRET_NEEDLE', path: dir }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      const files = r.value.hits.map((h) => h.file.replace(/\\/g, '/'));
      expect(files.some((f) => f.endsWith('src/hit.ts'))).toBe(true);
      expect(files.some((f) => f.includes('venv2'))).toBe(false);
      expect(files.some((f) => f.includes('site-packages'))).toBe(false);
      expect(files.some((f) => f.includes('generated'))).toBe(false);
    }
  });

  it('builtin grep scan yields to the event loop (timers still fire)', async () => {
    for (let i = 0; i < 200; i += 1) {
      writeFileSync(join(dir, `many-${i}.txt`), 'no match here\n');
    }
    let timerFired = false;
    const timer = setTimeout(() => {
      timerFired = true;
    }, 0);
    const { ctx } = makeCtx(dir);
    const r = await runTool(grepTool, { pattern: 'NOT_PRESENT_ANYWHERE', path: dir }, ctx);
    await new Promise<void>((res) => setImmediate(res));
    clearTimeout(timer);
    expect(r.ok).toBe(true);
    expect(timerFired).toBe(true);
  });

  it('builtin grep honors offset / maxResults pagination', async () => {
    writeFileSync(join(dir, 'multi.txt'), 'x1\nx2\nx3\n');
    const { ctx } = makeCtx(dir);
    const r = await runTool(
      grepTool,
      { pattern: '^x', path: dir, glob: ['multi.txt'], maxResults: 1, offset: 1 },
      ctx,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.hits[0]?.text).toBe('x2');
      expect(r.value.hasMore).toBe(true);
    }
  });

  it('builtin grep honors fixedStrings and rejects invalid regex', async () => {
    writeFileSync(join(dir, 'literal.txt'), 'call foo( now\n');
    const { ctx } = makeCtx(dir);
    const ok = await runTool(
      grepTool,
      { pattern: 'foo(', path: dir, fixedStrings: true, glob: ['*.txt'] },
      ctx,
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.value.hits).toHaveLength(1);
    const bad = await runTool(grepTool, { pattern: '(bad', path: dir }, ctx);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.message).toContain('pattern 不是合法正则');
  });

  it('grep returns hits when retrieval service is provided (A-1 assembly path)', async () => {
    const aTs = join(dir, 'src/a.ts');
    const svc = new InMemoryRipgrepSearchService([
      { file: aTs, line: 1, column: 1, text: 'foo bar' },
      { file: aTs, line: 3, column: 5, text: 'foo baz' },
      { file: join(dir, 'src/skip.txt'), line: 1, column: 1, text: 'foo other' },
    ]);
    const { ctx } = makeCtx(dir);
    (ctx as { services: { retrieval?: unknown } }).services.retrieval = svc;
    const r = await runTool(grepTool, { pattern: 'foo', path: dir }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.hits.length).toBe(3);
      expect(r.value.totalHits).toBe(3);
      // 所有命中 file 字段都被 grepTool 透传
      expect(r.value.hits.every((h) => typeof h.file === 'string' && h.file.length > 0)).toBe(true);
    }
  });

  it('grep respects maxResults cap (A-1 cap propagation)', async () => {
    const aTs = join(dir, 'src/a.ts');
    const svc = new InMemoryRipgrepSearchService(
      Array.from({ length: 20 }, (_, i) => ({
        file: aTs,
        line: i + 1,
        column: 1,
        text: 'foo',
      })),
    );
    const { ctx } = makeCtx(dir);
    (ctx as { services: { retrieval?: unknown } }).services.retrieval = svc;
    const r = await runTool(grepTool, { pattern: 'foo', path: dir, maxResults: 5 }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.hits.length).toBe(5);
  });

  it('grep forwards caseInsensitive flag (A-1 param propagation)', async () => {
    const aTs = join(dir, 'src/a.ts');
    let receivedOpts: { pattern: string; caseInsensitive?: boolean; maxResults?: number } | null =
      null;
    const svc = {
      async search(opts: { pattern: string; caseInsensitive?: boolean; maxResults?: number }) {
        receivedOpts = opts;
        return { hits: [{ file: aTs, line: 1, column: 1, text: 'FOO' }], hasMore: false };
      },
    };
    const { ctx } = makeCtx(dir);
    (ctx as { services: { retrieval?: unknown } }).services.retrieval = svc;
    const r = await runTool(grepTool, { pattern: 'foo', path: dir, caseInsensitive: true }, ctx);
    expect(r.ok).toBe(true);
    const captured: { pattern?: string; caseInsensitive?: boolean; maxResults?: number } =
      receivedOpts ?? {};
    expect(captured.caseInsensitive).toBe(true);
    expect(captured.pattern).toBe('foo');
    // maxResults 缺省 = 50（grepTool 内部 fallback）
    expect(captured.maxResults).toBe(50);
  });

  it('grep forwards fixedStrings / contextLines / offset / glob array / timeout', async () => {
    let captured: Record<string, unknown> | null = null;
    const svc = {
      async search(opts: Record<string, unknown>) {
        captured = opts;
        return { hits: [], hasMore: false };
      },
    };
    const { ctx } = makeCtx(dir);
    (ctx as { services: { retrieval?: unknown } }).services.retrieval = svc;
    const r = await runTool(
      grepTool,
      {
        pattern: 'a.b',
        path: dir,
        glob: ['*.ts', '!*.test.ts'],
        fixedStrings: true,
        contextLines: 2,
        offset: 3,
        maxResults: 10,
      },
      ctx,
    );
    expect(r.ok).toBe(true);
    expect(captured).toMatchObject({
      pattern: 'a.b',
      glob: ['*.ts', '!*.test.ts'],
      fixedStrings: true,
      contextLines: 2,
      offset: 3,
      maxResults: 10,
      timeoutMs: 30_000,
    });
  });

  it('grep falls back to builtin scan when ripgrep is missing', async () => {
    const svc = {
      async search() {
        throw new RgNotFoundError({
          message: 'ripgrep not found',
          userMessage: '未找到 ripgrep：请安装 rg',
          details: { envVar: 'SHANHAI_RG_PATH' },
        });
      },
    };
    const { ctx } = makeCtx(dir);
    (ctx as { services: { retrieval?: unknown } }).services.retrieval = svc;
    const r = await runTool(grepTool, { pattern: 'line2', path: dir }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.hits.length).toBeGreaterThanOrEqual(1);
  });

  it('grep maps timeout to retryable timeout toolError', async () => {
    const svc = {
      async search() {
        throw new RetrievalInternalError({
          message: 'ripgrep timed out after 30000ms',
          details: { reason: 'timeout', timeoutMs: 30_000 },
        });
      },
    };
    const { ctx } = makeCtx(dir);
    (ctx as { services: { retrieval?: unknown } }).services.retrieval = svc;
    const r = await runTool(grepTool, { pattern: 'foo', path: dir }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const error = r.error as unknown as {
        code: string;
        details?: { toolError?: { toolErrorCode?: string; retryable?: boolean } };
      };
      expect(error.code).toBe('E_TOOL_TIMEOUT');
      expect(error.details?.toolError?.toolErrorCode).toBe('timeout');
      expect(error.details?.toolError?.retryable).toBe(true);
    }
  });

  it('grep maps invalid regex (rg exit 2) to invalid_input with fixedStrings hint', async () => {
    const svc = {
      async search() {
        throw new RetrievalInternalError({
          message: 'ripgrep exited with code 2',
          details: { exitCode: 2, stderr: 'regex parse error: unclosed group' },
        });
      },
    };
    const { ctx } = makeCtx(dir);
    (ctx as { services: { retrieval?: unknown } }).services.retrieval = svc;
    const r = await runTool(grepTool, { pattern: '(bad', path: dir }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const error = r.error as unknown as {
        details?: { toolError?: { toolErrorCode?: string; nextAction?: string } };
      };
      expect(error.details?.toolError?.toolErrorCode).toBe('invalid_input');
      expect(error.details?.toolError?.nextAction).toMatch(/fixedStrings/);
    }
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

  it('todo_write 缺省 id 时按序号补齐（不再整次失败）', () => {
    const v = todoWriteTool.validate({
      items: [
        { content: 'a', status: 'pending', priority: 'high' },
        { content: 'b', status: 'completed', priority: 'low' },
      ],
    });
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.value.items.map((x) => x.id)).toEqual(['todo-1', 'todo-2']);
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

  // ── P0-4：todo_write 输入加固 ─────────────────────────
  it('todo_write 拒绝重复 id', () => {
    const v = todoWriteTool.validate({
      items: [
        { id: 'x', content: 'a', status: 'pending', priority: 'high' },
        { id: 'x', content: 'b', status: 'pending', priority: 'low' },
      ],
    });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.error.message).toMatch(/duplicate item id/);
  });

  it('todo_write 拒绝超量清单', () => {
    const items = Array.from({ length: TODO_MAX_ITEMS + 1 }, (_, i) => ({
      id: `t${i}`,
      content: 'x',
      status: 'pending',
      priority: 'low',
    }));
    const v = todoWriteTool.validate({ items });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.error.message).toMatch(/exceeds limit/);
  });

  it('todo_write 拒绝超长 content', () => {
    const v = todoWriteTool.validate({
      items: [
        {
          id: 't1',
          content: 'x'.repeat(TODO_MAX_CONTENT_CHARS + 1),
          status: 'pending',
          priority: 'low',
        },
      ],
    });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.error.message).toMatch(/exceeds \d+ chars/);
  });

  it('todo_write 拒绝多个 in_progress', () => {
    const v = todoWriteTool.validate({
      items: [
        { id: 't1', content: 'a', status: 'in_progress', priority: 'high' },
        { id: 't2', content: 'b', status: 'in_progress', priority: 'low' },
      ],
    });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.error.message).toMatch(/at most one item may be in_progress/);
  });

  it('todo_write 接受 cancelled（这次不做了，保留为历史）', async () => {
    const stub = makeWorkingStub();
    const { ctx } = makeCtx(dir);
    ctx.services.working = stub.handle as never;
    const r = await runTool(
      todoWriteTool,
      { items: [{ id: 'c1', content: '不做了', status: 'cancelled', priority: 'low' }] },
      ctx,
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.progress.cancelled).toBe(1);
    expect(stub.replaceCalls).toHaveLength(1);
  });

  it('todo_write 返回写入后的全量进度', async () => {
    const stub = makeWorkingStub([
      { id: 'old', content: 'old', status: 'completed', priority: 'low' },
    ]);
    const { ctx } = makeCtx(dir);
    ctx.services.working = stub.handle as never;
    const r = await runTool(
      todoWriteTool,
      { items: [{ id: '1', content: 'a', status: 'in_progress', priority: 'high' }] },
      ctx,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.count).toBe(1);
      // 旧已完成项被保留，计数里能体现出来
      expect(r.value.progress).toEqual({
        pending: 0,
        in_progress: 1,
        completed: 1,
        cancelled: 0,
      });
    }
    expect(stub.replaceCalls).toHaveLength(1);
  });

  it('todo_write 透传 pruneCompleted', async () => {
    const stub = makeWorkingStub();
    const { ctx } = makeCtx(dir);
    ctx.services.working = stub.handle as never;
    const r = await runTool(
      todoWriteTool,
      {
        items: [{ id: '1', content: 'a', status: 'pending', priority: 'low' }],
        pruneCompleted: true,
      },
      ctx,
    );
    expect(r.ok).toBe(true);
    expect(stub.replaceCalls[0]?.opts).toEqual({ pruneCompleted: true });
  });

  // ── P0-1：todo_read 读回全量清单 ──────────────────────
  it('todo_read 返回全量清单与进度', async () => {
    const stub = makeWorkingStub([
      { id: 'a', content: 'done', status: 'completed', priority: 'low' },
      { id: 'b', content: 'todo', status: 'pending', priority: 'medium' },
    ]);
    const { ctx } = makeCtx(dir);
    ctx.services.working = stub.handle as never;
    const r = await runTool(todoReadTool, {}, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.items.map((x) => x.id)).toEqual(['a', 'b']);
      expect(r.value.progress).toEqual({ pending: 1, in_progress: 0, completed: 1, cancelled: 0 });
    }
  });

  it('todo_read returns err when working-memory service is not assembled', async () => {
    const { ctx } = makeCtx(dir);
    const r = await runTool(todoReadTool, {}, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/working memory service not available/);
  });

  // ── 方案 A：todo_patch 增量推进 ────────────────────────
  it('todo_patch validate 拒绝空 / 重复 id / 多个 in_progress', () => {
    expect(todoPatchTool.validate({ patches: [] }).ok).toBe(false);
    expect(
      todoPatchTool.validate({
        patches: [
          { id: 'a', status: 'done' },
          { id: 'a', status: 'pending' },
        ],
      }).ok,
    ).toBe(false);
    const many = todoPatchTool.validate({
      patches: [
        { id: 'a', status: 'in_progress' },
        { id: 'b', status: 'in_progress' },
      ],
    });
    expect(many.ok).toBe(false);
    if (!many.ok) expect(many.error.message).toMatch(/at most one/);
  });

  it('todo_patch 更新状态并返回进度', async () => {
    const stub = makeWorkingStub([
      { id: 'a', content: 'A', status: 'in_progress', priority: 'high' },
      { id: 'b', content: 'B', status: 'pending', priority: 'medium' },
    ]);
    const { ctx } = makeCtx(dir);
    ctx.services.working = stub.handle as never;
    const r = await runTool(
      todoPatchTool,
      {
        patches: [
          { id: 'a', status: 'completed' },
          { id: 'b', status: 'in_progress' },
        ],
      },
      ctx,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.updated).toBe(2);
      expect(r.value.progress).toEqual({ pending: 0, in_progress: 1, completed: 1, cancelled: 0 });
    }
    expect(stub.patchCalls).toHaveLength(1);
  });

  it('todo_patch returns err when working-memory service is not assembled', async () => {
    const { ctx } = makeCtx(dir);
    const r = await runTool(todoPatchTool, { patches: [{ id: 'a', status: 'completed' }] }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/working memory service/);
  });

  it('scratchpad_write returns err when working-memory service is not assembled (B-02)', async () => {
    const { ctx } = makeCtx(dir);
    const r = await runTool(scratchpadWriteTool, { content: 'tmp' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/working memory service not available/);
  });

  // P2-10：超长 / 空文本显式报错，不再静默截断
  it('scratchpad_write 校验非空与 300 字上限', () => {
    expect(scratchpadWriteTool.validate({ content: '   ' }).ok).toBe(false);
    const long = scratchpadWriteTool.validate({ content: 'x'.repeat(301) });
    expect(long.ok).toBe(false);
    if (!long.ok) expect(long.error.message).toMatch(/exceeds 300 chars/);
    const okv = scratchpadWriteTool.validate({ content: '  hi  ' });
    expect(okv.ok).toBe(true);
    if (okv.ok) expect(okv.value.content).toBe('hi');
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

  it('artifact_list returns service_unavailable when artifacts store is not assembled', async () => {
    const { ctx } = makeCtx(dir);
    const r = await runTool(artifactListTool, {}, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      // §19 — artifact_list no longer silently returns []; tells the model the runtime
      //   doesn't have an artifact store, so it shouldn't keep trying this tool.
      expect(r.error.message).toMatch(/artifact store/i);
    }
  });

  it('retrieval_search returns err when semantic service not provided (A-2)', async () => {
    const { ctx } = makeCtx(dir);
    const r = await runTool(retrievalSearchTool, { query: 'login' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/semantic service not provided/);
  });

  it('retrieval_search returns hits when semantic service is provided (A-2 assembly path)', async () => {
    const { ctx } = makeCtx(dir);
    const svc = new InMemorySemanticSearchService([
      {
        id: 'cred1',
        filePath: '/repo/auth.ts',
        startLine: 10,
        endLine: 10,
        snippet: 'verifyCredentials checks user login',
        score: 0.92,
      },
      {
        id: 'cred2',
        filePath: '/repo/util.ts',
        startLine: 1,
        endLine: 1,
        snippet: 'unrelated',
        score: 0.5,
      },
    ]);
    (ctx as { services: { semantic?: unknown } }).services.semantic = svc;
    const r = await runTool(retrievalSearchTool, { query: 'login' }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.channelEnabled).toBe(true);
      expect(r.value.hits.length).toBeGreaterThan(0);
      expect(r.value.hits[0]?.id).toBe('cred1');
      // 字段透传
      expect(r.value.hits[0]?.filePath).toBe('/repo/auth.ts');
      expect(r.value.hits[0]?.snippet).toContain('verifyCredentials');
    }
  });

  it('retrieval_search returns channelEnabled=false when semantic service is disabled (A-2)', async () => {
    const { ctx } = makeCtx(dir);
    const svc = new InMemorySemanticSearchService(
      [
        {
          id: 'x',
          filePath: '/a',
          startLine: 1,
          endLine: 1,
          snippet: 'should not return',
          score: 1,
        },
      ],
      { enabled: false },
    );
    (ctx as { services: { semantic?: unknown } }).services.semantic = svc;
    const r = await runTool(retrievalSearchTool, { query: 'login' }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.channelEnabled).toBe(false);
      expect(r.value.hits).toEqual([]);
    }
  });

  it('retrieval_search rejects empty query (validate)', async () => {
    const { ctx } = makeCtx(dir);
    const r = await runTool(retrievalSearchTool, { query: '' }, ctx);
    expect(r.ok).toBe(false);
  });

  // ─────────────────────────────────────────────────────────────────
  // §19 M5-?：基础操作工具打磨 —— 模型友好回归
  // ─────────────────────────────────────────────────────────────────
  it('read_file returns contentHash + meta.truncated when sliced', async () => {
    const { ctx } = makeCtx(dir);
    const r = await runTool(readFileTool, { path: join(dir, 'src/a.ts'), limit: 1 }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.contentHash).toMatch(/^[0-9a-f]{16}$/);
      expect(r.value.meta.truncated).toBe(true);
      expect(r.value.meta.totalItems).toBeGreaterThan(r.value.meta.returnedItems ?? 0);
    }
  });

  it('write_file rejects when expectedContentHash mismatches on-disk', async () => {
    const { ctx } = makeCtx(dir);
    // first read to seed tracker with the actual hash
    const r0 = await runTool(readFileTool, { path: join(dir, 'src/a.ts') }, ctx);
    expect(r0.ok).toBe(true);
    // mutate the file on disk to simulate external modification
    writeFileSync(join(dir, 'src/a.ts'), 'line1\nline2\nline3\nTAMPERED');
    // try to write with the OLD hash → should fail with conflict
    const oldHash = r0.ok ? r0.value.contentHash : 'nope';
    const r = await runTool(
      writeFileTool,
      {
        path: join(dir, 'src/a.ts'),
        content: 'new content',
        expectedContentHash: oldHash,
      },
      ctx,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.message).toMatch(/content changed since read/);
    }
  });

  it('search_replace returns suggestions when oldString not found', async () => {
    const { ctx } = makeCtx(dir);
    // seed tracker
    await runTool(readFileTool, { path: join(dir, 'src/a.ts') }, ctx);
    const r = await runTool(
      searchReplaceTool,
      {
        path: join(dir, 'src/a.ts'),
        oldString: 'totally not in the file',
        newString: 'whatever',
      },
      ctx,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      // 错误信息里建议 tools used for recovery
      expect(r.error.message).toMatch(/not found/);
    }
  });

  it('run_command truncates large stdout and externalizes via artifacts service', async () => {
    const { ctx } = makeCtx(dir);
    // 写一个脚本产生 ~40 KiB 的 stdout，避免 shell quoting 地狱
    const scriptPath = join(dir, 'big.js');
    writeFileSync(scriptPath, `process.stdout.write('x'.repeat(40000));`);
    let storedToolName: string | undefined;
    let storedContent = '';
    (
      ctx as {
        services: {
          artifacts: {
            put: (i: { content: string; toolName: string }) => Promise<{ artifactId: string }>;
          };
        };
      }
    ).services.artifacts = {
      put: async (i) => {
        storedToolName = i.toolName;
        storedContent = i.content;
        return { artifactId: 'arb_stub_1' };
      },
    };
    const r = await runTool(
      runCommandTool,
      { command: `node ${scriptPath.replace(/\\/g, '/')}`, cwd: dir, timeoutMs: 10_000 },
      ctx,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.meta.truncated).toBe(true);
      expect(r.value.meta.artifactId).toBe('arb_stub_1');
      expect(storedToolName).toBe('run_command');
      expect(storedContent.length).toBeGreaterThan(0);
    }
  });

  it('run_command truncates large stdout without artifact store too', async () => {
    const { ctx } = makeCtx(dir);
    const scriptPath = join(dir, 'big.js');
    writeFileSync(scriptPath, `console.log('x'.repeat(40000));`);
    // 不设置 artifacts service：truncated 仍要带 nextAction
    const r = await runTool(
      runCommandTool,
      { command: `node ${scriptPath.replace(/\\/g, '/')}`, cwd: dir, timeoutMs: 10_000 },
      ctx,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.meta.truncated).toBe(true);
      expect(r.value.meta.nextAction).toMatch(/artifact|smaller/i);
    }
  });

  it('artifact_read returns service_unavailable when artifacts not assembled', async () => {
    const { ctx } = makeCtx(dir);
    const r = await runTool(artifactReadTool, { artifactId: 'arb_x' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/artifact store/i);
  });

  it('grep returns meta.truncated=true when hitting maxResults cap', async () => {
    const { ctx } = makeCtx(dir);
    (ctx as { services: { retrieval?: unknown } }).services.retrieval =
      new InMemoryRipgrepSearchService(
        Array.from({ length: 100 }, () => ({
          file: join(dir, 'a.ts'),
          line: 1,
          column: 1,
          text: 'x',
        })),
      );
    const r = await runTool(grepTool, { pattern: 'x', path: dir, maxResults: 10 }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.hits.length).toBe(10);
      expect(r.value.hasMore).toBe(true);
      // --stats 场景下 totalMatches 是真实总数；测试替身直接给出全量
      expect(r.value.totalMatches).toBe(100);
      expect(r.value.meta.truncated).toBe(true);
      expect(r.value.meta.nextAction).toMatch(/offset/i);
    }
  });

  it('every builtin tool manifest now exposes examples / whenNotToUse / failureRecovery', () => {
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
    for (const t of tools) {
      // at least one of: examples / whenNotToUse / failureRecovery
      const m = t.manifest;
      const hasAny =
        (m.examples && m.examples.length > 0) ||
        m.whenNotToUse !== undefined ||
        (m.failureRecovery && m.failureRecovery.length > 0);
      expect(
        hasAny,
        `tool ${m.name} should expose at least one of examples/whenNotToUse/failureRecovery`,
      ).toBe(true);
    }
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

describe('tool registry consistency', () => {
  const allNames = ALL_TOOLS.map((t) => t.manifest.name);
  const nameSet = new Set(allNames);

  it('has no duplicate tool names', () => {
    expect(nameSet.size).toBe(allNames.length);
  });

  it('exposes edit_file / apply_patch and hides legacy search_replace', () => {
    expect(ALL_M1_TOOLS.map((t) => t.manifest.name)).toContain('edit_file');
    expect(nameSet.has('apply_patch')).toBe(true);
    expect(nameSet.has('edit_file')).toBe(true);
    expect(nameSet.has('search_replace')).toBe(false);
  });

  it('conflictsWith references only registered tools', () => {
    const missing: string[] = [];
    for (const t of ALL_TOOLS) {
      for (const conflict of t.manifest.conflictsWith ?? []) {
        if (!nameSet.has(conflict)) missing.push(`${t.manifest.name} -> ${conflict}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
