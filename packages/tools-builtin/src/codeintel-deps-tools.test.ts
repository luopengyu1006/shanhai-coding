import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolExecutionContext } from '@shanhai/contracts';
import { asRunId, asSessionId, asToolCallId, runTool } from '@shanhai/contracts';
import { InMemoryIndexWriter, SymbolIndexer } from '@shanhai/retrieval';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { codeintelDependenciesTool, codeintelImpactTool } from './codeintel-deps-tools.ts';

describe('codeintel deps tools (M2-12)', () => {
  let dir: string;
  let writer: InMemoryIndexWriter;
  let indexer: SymbolIndexer;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-deps-'));
    writeFileSync(join(dir, 'a.ts'), 'export function alpha() {}\nclass Beta {}\n');
    writeFileSync(
      join(dir, 'b.ts'),
      'import { alpha } from "./a.ts";\nexport function gamma() { return alpha(); }',
    );
    writeFileSync(
      join(dir, 'c.ts'),
      'import { gamma } from "./b.ts";\nexport function delta() { return gamma(); }',
    );
    writeFileSync(
      join(dir, 'cyclic-a.ts'),
      'import { y } from "./cyclic-b.ts";\nexport const x = y;',
    );
    writeFileSync(
      join(dir, 'cyclic-b.ts'),
      'import { x } from "./cyclic-a.ts";\nexport const y = x;',
    );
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
      logger: { info() {}, warn() {}, error() {}, debug: '' } as never,
      budget: { remainingTokens: 1000, remainingMs: 1000 },
      startTime: Date.now(),
    };
  }

  it('dependencies returns direct imports', async () => {
    const r = await runTool(
      codeintelDependenciesTool,
      { path: join(dir, 'b.ts'), direction: 'imports', maxDepth: 1 },
      ctx(),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      const tos = r.value.edges.map((e) => e.to);
      expect(tos.some((p) => p.endsWith('a.ts'))).toBe(true);
    }
  });

  it('dependencies transitive closure reaches grandchildren', async () => {
    const r = await runTool(
      codeintelDependenciesTool,
      { path: join(dir, 'c.ts'), direction: 'imports', maxDepth: 3 },
      ctx(),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      const tos = r.value.edges.map((e) => e.to);
      expect(tos.some((p) => p.endsWith('b.ts'))).toBe(true);
      expect(tos.some((p) => p.endsWith('a.ts'))).toBe(true);
    }
  });

  it('dependencies importers finds files importing the target', async () => {
    const r = await runTool(
      codeintelDependenciesTool,
      { path: join(dir, 'a.ts'), direction: 'importers', maxResults: 10 },
      ctx(),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      const froms = r.value.edges.map((e) => e.from);
      expect(froms.some((p) => p.endsWith('b.ts'))).toBe(true);
    }
  });

  it('dependencies cyclic A→B→A does not infinite loop', async () => {
    const r = await runTool(
      codeintelDependenciesTool,
      { path: join(dir, 'cyclic-a.ts'), direction: 'imports', maxDepth: 5 },
      ctx(),
    );
    expect(r.ok).toBe(true);
  });

  it('impact returns files that depend on the symbol', async () => {
    await indexer.indexAll();
    const r = await runTool(codeintelImpactTool, { symbolName: 'alpha' }, ctx());
    expect(r.ok).toBe(true);
    if (r.ok) {
      const paths = r.value.impactedFiles.map((f) => f.path);
      expect(paths.some((p) => p.endsWith('b.ts'))).toBe(true);
      expect(paths.some((p) => p.endsWith('c.ts'))).toBe(true);
    }
  });

  it('impact returns empty list when symbol not found', async () => {
    await indexer.indexAll();
    const r = await runTool(codeintelImpactTool, { symbolName: 'nonexistent' }, ctx());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.impactedFiles).toEqual([]);
  });

  it('impact respects maxDepth', async () => {
    await indexer.indexAll();
    const r = await runTool(codeintelImpactTool, { symbolName: 'alpha', maxDepth: 1 }, ctx());
    expect(r.ok).toBe(true);
    if (r.ok) {
      const paths = r.value.impactedFiles.map((f) => f.path);
      expect(paths.every((p) => !p.endsWith('c.ts'))).toBe(true);
    }
  });

  it('dependencies does not require a symbol indexer', async () => {
    const c = ctx();
    const noIndexer = { ...c, services: {} } as ToolExecutionContext;
    const r = await runTool(
      codeintelDependenciesTool,
      { path: join(dir, 'b.ts'), direction: 'imports', maxDepth: 1 },
      noIndexer,
    );
    expect(r.ok).toBe(true);
  });

  it('impact lazily indexes the requested path', async () => {
    // 不预先 indexAll：由工具内部 indexPath 触发建索引
    const r = await runTool(codeintelImpactTool, { symbolName: 'alpha', path: dir }, ctx());
    expect(r.ok).toBe(true);
    if (r.ok) {
      const paths = r.value.impactedFiles.map((f) => f.path);
      expect(paths.some((p) => p.endsWith('b.ts'))).toBe(true);
    }
  });

  it('unpacks __raw args before validate', () => {
    const v = codeintelImpactTool.validate({ __raw: JSON.stringify({ symbolName: 'alpha' }) });
    expect(v.ok).toBe(true);
  });
});
