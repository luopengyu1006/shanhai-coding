import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolExecutionContext } from '@shanhai/contracts';
import { asRunId, asSessionId, asToolCallId, runTool } from '@shanhai/contracts';
import { InMemoryIndexWriter, SymbolIndexer } from '@shanhai/retrieval';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  codeintelDefinitionTool,
  codeintelReferencesTool,
  codeintelSymbolsTool,
} from './codeintel-tools.ts';

describe('codeintel tools (M2-11)', () => {
  let dir: string;
  let writer: InMemoryIndexWriter;
  let indexer: SymbolIndexer;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-ci-'));
    writeFileSync(join(dir, 'a.ts'), 'export function alpha() {}\nclass Beta { method m1() {} }');
    writeFileSync(join(dir, 'b.ts'), 'import { alpha } from "./a.ts";\nexport function gamma() {}');
    writer = new InMemoryIndexWriter();
    indexer = new SymbolIndexer({ projectKey: 'p', workspaceRoot: dir, writer });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function ctx(): ToolExecutionContext {
    const ac = new AbortController();
    return {
      sessionId: asSessionId('s'),
      runId: asRunId('r'),
      toolCallId: asToolCallId('tc'),
      workspaceRoot: dir,
      signal: ac.signal,
      services: { indexer } as ToolExecutionContext['services'],
      emit() {},
      async requestPermission() {
        return { effect: 'allow', scope: 'once', remembered: false };
      },
      logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
      budget: { remainingTokens: 1000, remainingMs: 1000 },
      startTime: Date.now(),
    };
  }

  it('codeintel_symbols lists symbols for path prefix', async () => {
    await indexer.indexAll();
    const r = await runTool(codeintelSymbolsTool, { path: dir }, ctx());
    expect(r.ok).toBe(true);
    if (r.ok) {
      const names = r.value.symbols.map((s) => s.name);
      expect(names).toContain('alpha');
      expect(names).toContain('Beta');
    }
  });

  it('codeintel_symbols lazily indexes the requested path', async () => {
    // 不预先调用 indexAll：工具内部 indexPath 会按需建索引
    const r = await runTool(codeintelSymbolsTool, { path: dir }, ctx());
    expect(r.ok).toBe(true);
    if (r.ok) {
      const names = r.value.symbols.map((s) => s.name);
      expect(names).toContain('alpha');
      expect(r.value.meta?.indexedFiles).toBeGreaterThan(0);
      expect(r.value.meta?.truncated).toBe(false);
    }
  });

  it('codeintel_symbols resolves a relative path against workspaceRoot', async () => {
    const r = await runTool(codeintelSymbolsTool, { path: '.' }, ctx());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.symbols.map((s) => s.name)).toContain('gamma');
  });

  it('codeintel_symbols unpacks __raw args before validate', () => {
    const v = codeintelSymbolsTool.validate({ __raw: JSON.stringify({ path: dir }) });
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.value.path).toBe(dir);
  });

  it('codeintel_symbols reports a structured not-found error', async () => {
    const r = await runTool(codeintelSymbolsTool, { path: join(dir, 'missing.ts') }, ctx());
    expect(r.ok).toBe(false);
    if (!r.ok) expect((r.error as { code?: string }).code).toBe('E_TOOL_NOT_FOUND');
  });

  it('codeintel_definition lazily indexes the workspace when path is omitted', async () => {
    // 不预先 indexAll：ensureWorkspaceIndexed 会在无 path 时建一次工作区索引
    const r = await runTool(codeintelDefinitionTool, { symbolName: 'alpha' }, ctx());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.definitions.some((d) => d.name === 'alpha')).toBe(true);
  });

  it('codeintel_symbols filters by kind', async () => {
    await indexer.indexAll();
    const r = await runTool(codeintelSymbolsTool, { path: dir, kind: 'class' }, ctx());
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.symbols.every((s) => s.kind === 'class')).toBe(true);
    }
  });

  it('codeintel_definition finds symbol definitions', async () => {
    await indexer.indexAll();
    const r = await runTool(codeintelDefinitionTool, { symbolName: 'alpha' }, ctx());
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.definitions.length).toBeGreaterThanOrEqual(1);
      expect(r.value.definitions[0]?.path).toContain('a.ts');
    }
  });

  it('codeintel_references scans source for symbol name', async () => {
    await indexer.indexAll();
    const r = await runTool(codeintelReferencesTool, { symbolName: 'alpha', path: dir }, ctx());
    expect(r.ok).toBe(true);
    if (r.ok) {
      const refs = r.value.references;
      const hasImport = refs.some((r) => r.text.includes('import'));
      const hasCall = refs.some((r) => r.text.includes('alpha'));
      expect(hasImport || hasCall).toBe(true);
    }
  });

  it('codeintel_references respects maxResults', async () => {
    await indexer.indexAll();
    const r = await runTool(
      codeintelReferencesTool,
      { symbolName: 'alpha', path: dir, maxResults: 1 },
      ctx(),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.references.length).toBeLessThanOrEqual(1);
    }
  });

  it('returns error when services.indexer missing', async () => {
    const ac = new AbortController();
    const noSvc: ToolExecutionContext = {
      sessionId: asSessionId('s'),
      runId: asRunId('r'),
      toolCallId: asToolCallId('tc'),
      workspaceRoot: dir,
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
    const r = await runTool(codeintelSymbolsTool, { path: dir }, noSvc);
    expect(r.ok).toBe(false);
  });
});
