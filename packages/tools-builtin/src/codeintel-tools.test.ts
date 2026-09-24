import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolExecutionContext } from '@shanhai/contracts';
import { asRunId, asSessionId, asToolCallId, runTool } from '@shanhai/contracts';
import type { InMemoryIndexWriter, SymbolIndexer } from '@shanhai/retrieval';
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
