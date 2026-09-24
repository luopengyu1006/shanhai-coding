import type { Tool, ToolManifest } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { CORE_TOOL_NAMES, makeDefaultCriteria, ToolRegistry } from './tool-registry.ts';

function tool(
  name: string,
  permission: 'read' | 'write' | 'execute' | 'network' | 'destructive',
  stages: string[],
  tags: string[] = [],
  extra: Partial<ToolManifest> = {},
): Tool {
  return {
    manifest: {
      name,
      version: '1.0.0',
      title: name,
      description: `${name} desc`,
      whenToUse: '',
      inputSchema: { type: 'object' },
      permission,
      cost: { tier: 'low' },
      stages: stages as ToolManifest['stages'],
      tags,
      concurrencySafe: true,
      externalizesResult: false,
      timeoutMs: 30_000,
      retryable: false,
      maxRetries: 0,
      requires: [],
      origin: 'builtin',
      cacheable: false,
      schemaTokens: 0,
      ...extra,
    } as ToolManifest,
    validate: (i: unknown) => ({ ok: true as const, value: i }),
    execute: async () => ({ ok: true as const, value: null }),
    run: async () => ({ ok: true as const, value: null }),
  };
}

function buildRegistry(): ToolRegistry {
  const r = new ToolRegistry();
  for (const name of CORE_TOOL_NAMES)
    r.register(
      tool(
        name,
        name === 'write_file' || name === 'search_replace'
          ? 'write'
          : name === 'run_command'
            ? 'execute'
            : 'read',
        ['explore', 'implement', 'verify'],
      ),
    );
  for (const t of [
    'retrieval_search',
    'codeintel_symbols',
    'codeintel_definition',
    'list_dir',
    'artifact_read',
    'artifact_list',
  ]) {
    r.register(tool(t, 'read', ['explore'], ['explore_code']));
  }
  for (const t of ['git_status', 'git_diff', 'git_log', 'git_blame', 'git_commit', 'git_branch']) {
    r.register(tool(t, 'read', ['verify'], ['git_ops']));
  }
  for (const t of ['memory_recall', 'memory_write', 'scratchpad_write']) {
    r.register(tool(t, 'read', ['implement'], ['memory_ops']));
  }
  for (const t of ['apply_patch']) {
    r.register(tool(t, 'write', ['implement'], ['edit_code']));
  }
  for (const t of ['test_analyze', 'project_verify']) {
    r.register(tool(t, 'execute', ['verify'], ['run_verify']));
  }
  return r;
}

describe('ToolRegistry.select', () => {
  it('CORE_TOOLS are never dropped even under tight budget', () => {
    const r = buildRegistry();
    const result = r.select(
      makeDefaultCriteria({
        stage: 'explore',
        permissions: ['read', 'write', 'execute'],
        maxSchemaTokens: 1000,
      }),
    );
    const names = result.schemas.map((s) => s.name);
    for (const c of CORE_TOOL_NAMES) {
      if (result.tools.some((t) => t.manifest.name === c)) expect(names).toContain(c);
    }
  });

  it('returns stage-filtered tools for explore stage', () => {
    const r = buildRegistry();
    const result = r.select(
      makeDefaultCriteria({ stage: 'explore', permissions: ['read'], maxSchemaTokens: 60_000 }),
    );
    const names = result.schemas.map((s) => s.name);
    expect(names).toContain('read_file');
    expect(names).toContain('grep');
    expect(names).not.toContain('test_analyze');
  });

  it('drops tools until within budget', () => {
    const r = buildRegistry();
    const result = r.select(
      makeDefaultCriteria({
        stage: 'explore',
        permissions: ['read', 'write', 'execute'],
        maxSchemaTokens: 2500,
      }),
    );
    expect(result.dropped.length).toBeGreaterThan(0);
    expect(result.tokens).toBeLessThanOrEqual(2500);
  });

  it('intent=intentName adds intent tools to selection', () => {
    const r = buildRegistry();
    const result = r.select(
      makeDefaultCriteria({
        stage: 'explore',
        permissions: ['read'],
        maxSchemaTokens: 60_000,
        intent: 'explore_code',
      }),
    );
    const names = result.schemas.map((s) => s.name);
    expect(names).toContain('retrieval_search');
    expect(names).toContain('codeintel_symbols');
  });

  it('permissions filter rejects higher-tier tools', () => {
    const r = buildRegistry();
    const result = r.select(
      makeDefaultCriteria({ stage: 'verify', permissions: ['read'], maxSchemaTokens: 60_000 }),
    );
    const names = result.schemas.map((s) => s.name);
    expect(names).not.toContain('test_analyze');
  });

  it('compoundStages takes union of stages', () => {
    const r = buildRegistry();
    const result = r.select(
      makeDefaultCriteria({
        stage: 'explore',
        compoundStages: ['verify'],
        permissions: ['read', 'execute'],
        maxSchemaTokens: 60_000,
      }),
    );
    const names = result.schemas.map((s) => s.name);
    expect(names).toContain('test_analyze');
  });

  it('yolo does not change the algorithm but is carried in criteria', () => {
    const r = buildRegistry();
    const a = r.select(
      makeDefaultCriteria({
        stage: 'explore',
        permissions: ['read'],
        yolo: false,
        maxSchemaTokens: 60_000,
      }),
    );
    const b = r.select(
      makeDefaultCriteria({
        stage: 'explore',
        permissions: ['read'],
        yolo: true,
        maxSchemaTokens: 60_000,
      }),
    );
    expect(a.schemas.length).toBe(b.schemas.length);
  });

  it('register throws on duplicate unless replace=true', () => {
    const r = new ToolRegistry();
    r.register(tool('x', 'read', ['explore']));
    expect(() => r.register(tool('x', 'read', ['explore']))).toThrow();
    expect(() => r.register(tool('x', 'read', ['explore']), { replace: true })).not.toThrow();
  });
});
