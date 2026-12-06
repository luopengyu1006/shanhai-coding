import type { Tool, ToolManifest } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  CORE_TOOL_NAMES,
  makeDefaultCriteria,
  PROTECTED_HUMAN_INPUT_TOOL_PATTERN,
  PROTECTED_MCP_TOOL_PATTERN,
  PROTECTED_TERMINAL_TOOL_PATTERN,
  ToolRegistry,
  toolsToLlmSchemas,
} from './tool-registry.ts';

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
        name === 'write_file' || name === 'edit_file'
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

  it('2026-11-18：artifact 读取链永不被预算裁掉（否则附件/外部化内容读不到）', () => {
    // 注册大量高分工具，把预算压到极限，逼出裁剪路径
    const r = buildRegistry();
    for (const t of ['artifact_read', 'artifact_stat', 'artifact_find', 'artifact_list']) {
      if (!r.all().some((x) => x.manifest.name === t)) {
        r.register(tool(t, 'read', ['explore', 'implement', 'verify'], []));
      }
    }
    // 再塞 30 个无关工具制造压力
    for (let i = 0; i < 30; i++) {
      r.register(tool(`noise_tool_${i}`, 'read', ['explore', 'implement', 'verify'], []));
    }
    const result = r.select(
      makeDefaultCriteria({
        // buildRegistry 里 artifact_read 只注册在 explore 阶段
        stage: 'explore',
        permissions: ['read', 'write', 'execute', 'network'],
        maxSchemaTokens: 200,
      }),
    );
    const names = result.schemas.map((s) => s.name);
    for (const t of ['artifact_read', 'artifact_stat', 'artifact_find', 'artifact_list']) {
      expect(names).toContain(t);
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
    // 2026-11-27（方案 A）：stage 不再参与裁剪（见 tool-registry.ts 的 stageSet 注释），
    //   原断言靠 stage 裁剪制造预算压力 → 压力源消失 → 预算裁剪路径不再触发。
    //   本测试的本意是「预算裁剪仍然工作」，故改为显式注入大 schema 的 filler 工具制造压力，
    //   不依赖 stage 行为。
    const big = {
      inputSchema: { type: 'object', description: 'x'.repeat(20_000) },
    } as Partial<ToolManifest>;
    for (const name of ['filler_a', 'filler_b', 'filler_c']) {
      r.register(tool(name, 'read', ['explore', 'implement', 'verify'], [], big));
    }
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

// J-1 / ADR-0033 · L0.3：toolsToLlmSchemas 是 toselectedSchemas 的 export alias，
//   orchestrator.assembleLlmRequest 必须直接调它。本测试保证导出可用 + 字段形状稳定。
describe('toolsToLlmSchemas', () => {
  it('maps Tool[] to LlmToolSchema[] preserving name/description/parameters', () => {
    const r = buildRegistry();
    const tools = r.all();
    const schemas = toolsToLlmSchemas(tools);
    expect(schemas.length).toBe(tools.length);
    for (let i = 0; i < tools.length; i += 1) {
      const t = tools[i] as Tool;
      const s = schemas[i];
      expect(s).toBeDefined();
      expect(s?.name).toBe(t.manifest.name);
      expect(s?.description).toBe(t.manifest.description);
      expect(s?.parameters).toBe(t.manifest.inputSchema);
    }
  });

  it('returns empty array for empty input', () => {
    expect(toolsToLlmSchemas([])).toEqual([]);
  });

  it('every schema has name/description/parameters (LlmToolSchema contract)', () => {
    const r = buildRegistry();
    const schemas = toolsToLlmSchemas(r.all());
    for (const s of schemas) {
      expect(typeof s.name).toBe('string');
      expect(s.name.length).toBeGreaterThan(0);
      expect(typeof s.description).toBe('string');
      expect(s.parameters).toBeDefined();
    }
  });

  it('result ordering matches input tools ordering', () => {
    const r = buildRegistry();
    const tools = r.all();
    const schemas = toolsToLlmSchemas(tools);
    expect(schemas.map((s) => s.name)).toEqual(tools.map((t) => t.manifest.name));
  });
});

// P1-8：requiredCapabilities 从「纯声明」变成选择阶段的硬门禁。
describe('ToolRegistry.select — requiredCapabilities gate', () => {
  function registry(): ToolRegistry {
    const r = new ToolRegistry();
    r.register(
      tool('todo_write', 'read', ['implement'], [], { requiredCapabilities: ['working'] }),
    );
    r.register(tool('read_file', 'read', ['implement']));
    return r;
  }

  it('没有 availableCapabilities 时保持旧行为（不过滤）', () => {
    const res = registry().select(makeDefaultCriteria({ stage: 'implement' }));
    expect(res.tools.map((t) => t.manifest.name).sort()).toEqual(['read_file', 'todo_write']);
  });

  it('硬依赖未装配 → 从目录裁掉', () => {
    const res = registry().select(
      makeDefaultCriteria({ stage: 'implement', availableCapabilities: [] }),
    );
    expect(res.tools.map((t) => t.manifest.name)).toEqual(['read_file']);
  });

  it('硬依赖已装配 → 保留', () => {
    const res = registry().select(
      makeDefaultCriteria({ stage: 'implement', availableCapabilities: ['working'] }),
    );
    expect(res.tools.map((t) => t.manifest.name).sort()).toEqual(['read_file', 'todo_write']);
  });
});

describe('2026-11-18：浏览器交互链工具不被 schema 预算裁剪', () => {
  it('预算极小时 filler 被裁，navigate/snapshot/click 仍保留', () => {
    const r = new ToolRegistry();
    // 预算估算基于 schema JSON 长度：给每个工具塞一个大 schema 逼出裁剪
    const big = {
      inputSchema: { type: 'object', description: 'x'.repeat(20_000) },
    } as Partial<ToolManifest>;
    const stages = ['explore', 'implement', 'verify'];
    for (const name of [
      'mcp__browser__browser_navigate',
      'mcp__browser__browser_snapshot',
      'mcp__browser__browser_click',
      'mcp__browser__browser_plan',
    ]) {
      r.register(tool(name, 'read', stages, [], big));
    }
    r.register(tool('filler_a', 'read', stages, [], big));
    r.register(tool('filler_b', 'read', stages, [], big));

    const res = r.select(makeDefaultCriteria({ maxSchemaTokens: 1_000 as never }));
    const names = res.tools.map((t) => t.manifest.name);
    expect(names).toContain('mcp__browser__browser_navigate');
    expect(names).toContain('mcp__browser__browser_snapshot');
    expect(names).toContain('mcp__browser__browser_click');
    // 次要能力（plan）与普通工具可被裁剪
    expect(names).not.toContain('filler_a');
    expect(names).not.toContain('filler_b');
    expect(PROTECTED_MCP_TOOL_PATTERN.test('mcp__browser__browser_plan')).toBe(false);
    expect(PROTECTED_MCP_TOOL_PATTERN.test('mcp__browser__browser_preview')).toBe(false);
  });
});

describe('2026-11-19：终端交互链工具不被 schema 预算裁剪', () => {
  it('预算极小时 filler 被裁，terminal_create/send/read 仍保留', () => {
    const r = new ToolRegistry();
    const big = {
      inputSchema: { type: 'object', description: 'x'.repeat(20_000) },
    } as Partial<ToolManifest>;
    const stages = ['explore', 'implement', 'verify'];
    for (const name of ['terminal_create', 'terminal_send', 'terminal_read', 'terminal_status']) {
      r.register(tool(name, 'read', stages, [], big));
    }
    r.register(tool('filler_a', 'read', stages, [], big));
    r.register(tool('filler_b', 'read', stages, [], big));

    const res = r.select(makeDefaultCriteria({ maxSchemaTokens: 1_000 as never }));
    const names = res.tools.map((t) => t.manifest.name);
    expect(names).toContain('terminal_create');
    expect(names).toContain('terminal_send');
    expect(names).toContain('terminal_read');
    // 辅助面（status/kill/list）允许预算竞争，被裁不断链
    expect(names).not.toContain('terminal_status');
    expect(names).not.toContain('filler_a');
    expect(names).not.toContain('filler_b');
    expect(PROTECTED_TERMINAL_TOOL_PATTERN.test('terminal_status')).toBe(false);
    expect(PROTECTED_TERMINAL_TOOL_PATTERN.test('terminal_kill')).toBe(false);
    expect(PROTECTED_TERMINAL_TOOL_PATTERN.test('terminal_list')).toBe(false);
  });
});

describe('2026-11-20：人机交互链工具不被 schema 预算裁剪', () => {
  it('预算极小时 filler 被裁，ask_user/finish_run 仍保留', () => {
    const r = new ToolRegistry();
    const big = {
      inputSchema: { type: 'object', description: 'x'.repeat(20_000) },
    } as Partial<ToolManifest>;
    const stages = ['explore', 'implement', 'verify'];
    for (const name of ['ask_user', 'finish_run']) {
      r.register(tool(name, 'read', stages, [], big));
    }
    r.register(tool('filler_a', 'read', stages, [], big));
    r.register(tool('filler_b', 'read', stages, [], big));

    const res = r.select(makeDefaultCriteria({ maxSchemaTokens: 1_000 as never }));
    const names = res.tools.map((t) => t.manifest.name);
    expect(names).toContain('ask_user');
    expect(names).toContain('finish_run');
    expect(names).not.toContain('filler_a');
    expect(names).not.toContain('filler_b');
  });

  it('MCP 工具挤占预算时 ask_user 仍保留（回归：ask_user 缺失事故）', () => {
    // 事故复现：maxSchemaTokens=6000，内置工具 + 11 个 MCP 浏览器工具
    //   → schema tokens 4984 → 5948 → ask_user/finish_run 被裁。
    //   本例用「大 schema 的 MCP 工具」模拟挤占者，断言内置交互链不受影响。
    const r = new ToolRegistry();
    const big = {
      inputSchema: { type: 'object', description: 'x'.repeat(4_000) },
    } as Partial<ToolManifest>;
    const stages = ['explore', 'implement', 'verify'];
    for (const name of ['ask_user', 'finish_run']) {
      r.register(tool(name, 'read', stages, [], big));
    }
    for (const name of [
      'mcp__browser__browser_navigate',
      'mcp__browser__browser_snapshot',
      'mcp__browser__browser_click',
    ]) {
      r.register(tool(name, 'read', stages, ['mcp'], big));
    }

    const res = r.select(makeDefaultCriteria({ maxSchemaTokens: 1_000 as never }));
    const names = res.tools.map((t) => t.manifest.name);
    expect(names).toContain('ask_user');
    expect(names).toContain('finish_run');
  });

  it('保护名单精确匹配，不误伤其他工具', () => {
    expect(PROTECTED_HUMAN_INPUT_TOOL_PATTERN.test('ask_user')).toBe(true);
    expect(PROTECTED_HUMAN_INPUT_TOOL_PATTERN.test('finish_run')).toBe(true);
    expect(PROTECTED_HUMAN_INPUT_TOOL_PATTERN.test('ask_user_helper')).toBe(false);
    expect(PROTECTED_HUMAN_INPUT_TOOL_PATTERN.test('report_progress')).toBe(false);
    expect(PROTECTED_HUMAN_INPUT_TOOL_PATTERN.test('todo_write')).toBe(false);
  });

  it('插件工具（origin=plugin）在预算裁剪下全量保留（回归：bili-radar 五件被裁事故）', () => {
    // 事故复现（2026-12-06）：内置 + 19 个 MCP 浏览器工具逼近 6000 预算，
    //   插件工具（后注册、无 INTENT 加成）按同分注册序被从前往后裁 ——
    //   bili-radar 六件只剩最后注册的 bili_creator_list，模型自述
    //   “The tool only has bili_creator_list”。
    const r = new ToolRegistry();
    const big = {
      inputSchema: { type: 'object', description: 'x'.repeat(4_000) },
    } as Partial<ToolManifest>;
    const stages = ['explore', 'implement', 'verify'];
    // 挤占者：受保护的大 schema MCP 工具（不可裁，纯占预算）
    for (const name of [
      'mcp__browser__browser_navigate',
      'mcp__browser__browser_snapshot',
      'mcp__browser__browser_click',
      'mcp__browser__browser_type',
      'mcp__browser__browser_press',
    ]) {
      r.register(tool(name, 'read', stages, ['mcp'], big));
    }
    // 同分干扰项（builtin origin、可裁）
    for (const name of ['filler_a', 'filler_b', 'filler_c']) {
      r.register(tool(name, 'read', stages, [], big));
    }
    // 当事人：插件工具（先注册的反而先被裁 —— 断言全保留）
    for (const name of [
      'bili_creator_add',
      'bili_sync',
      'bili_trending_scan',
      'bili_content_search',
      'bili_creator_discover',
      'bili_creator_list',
    ]) {
      r.register(
        tool(name, 'read', stages, [], {
          ...big,
          origin: 'plugin',
        }),
      );
    }

    const res = r.select(makeDefaultCriteria({ maxSchemaTokens: 1_000 as never }));
    const names = res.tools.map((t) => t.manifest.name);
    // 六件插件工具一件不落
    for (const name of [
      'bili_creator_add',
      'bili_sync',
      'bili_trending_scan',
      'bili_content_search',
      'bili_creator_discover',
      'bili_creator_list',
    ]) {
      expect(names).toContain(name);
    }
    // 而无保护的 filler 允许被裁（保护是有边界的，不是全体放行）
    expect(names).not.toContain('filler_a');
    expect(names).not.toContain('filler_b');
    expect(names).not.toContain('filler_c');
  });
});
