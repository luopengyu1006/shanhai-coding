// plugins 包首份测试（§0.1 硬规则 5：每包必须自带 Vitest 测试；审计快照 §4 登记的最大缺口）。
// 覆盖面：HookRegistry（§9.7 执行语义）、SlashCommandRegistry（M4-11 部分实现）、
// SkillsLoader（§9.8 front-matter / 触发匹配 / 激活）、PluginLoader（§9.6 信任流程 /
// 异常隔离 / 版本兼容）、DefaultPluginHost（注册面）。
// 注：McpBridge 为占位实现（M4-01~03 未完成），不在本文件断言其行为，防止把 stub 钉成契约。

import { asSessionId, type PluginServices, type SlashCommand } from '@shanhai/contracts';
import { describe, expect, it, vi } from 'vitest';
import { BUILTIN_HOOKS, createHookRegistry, type HookRegistry } from './hook-registry.ts';
import { createPluginHost } from './plugin-host.ts';
import {
  createPluginLoader,
  InMemoryTrustStore,
  type PluginFileSystem,
  type PluginLoader,
} from './plugin-loader.ts';
import {
  createSkillsLoader,
  createSlashCommandRegistry,
  DEFAULT_SLASH_COMMANDS,
  type SkillsFileSystem,
} from './skills-loader.ts';

const startPayload = (ws = '/ws') => ({ sessionId: asSessionId('s1'), workspaceRoot: ws });

function makeRegistry(opts?: {
  defaultTimeoutMs?: number;
  onTimeout?: (info: { id: string; point: string; elapsedMs: number }) => void;
}): HookRegistry {
  return createHookRegistry(opts as never);
}

describe('HookRegistry（§9.7 执行语义）', () => {
  it('空链返回原 payload 且不 blocked', async () => {
    const reg = makeRegistry();
    const p = startPayload();
    const out = await reg.run('session.start', p);
    expect(out.blocked).toBe(false);
    if (!out.blocked) expect(out.payload).toBe(p);
  });

  it('同点 hook 按 priority 降序串行执行', async () => {
    const reg = makeRegistry();
    const order: string[] = [];
    const reg3 = (id: string, priority: number) =>
      reg.register(
        'session.start',
        () => {
          order.push(id);
          return { action: 'continue' } as const;
        },
        { id, source: 'test', priority },
      );
    reg3('p5', 5);
    reg3('p100', 100);
    reg3('p50', 50);
    await reg.run('session.start', startPayload());
    expect(order).toEqual(['p100', 'p50', 'p5']);
  });

  it('同 priority 保持注册顺序（稳定排序）', async () => {
    const reg = makeRegistry();
    const order: string[] = [];
    for (const id of ['first', 'second', 'third']) {
      reg.register(
        'session.start',
        () => {
          order.push(id);
          return { action: 'continue' } as const;
        },
        { id, source: 'test', priority: 10 },
      );
    }
    await reg.run('session.start', startPayload());
    expect(order).toEqual(['first', 'second', 'third']);
  });

  it('block 立即短路：后续 hook 不执行，reason/userMessage 透传', async () => {
    const reg = makeRegistry();
    const later = vi.fn();
    reg.register(
      'session.start',
      () => ({ action: 'block', reason: 'denied-by-policy', userMessage: '策略禁止' }) as const,
      { id: 'blocker', source: 'test', priority: 100 },
    );
    reg.register('session.start', later, { id: 'later', source: 'test', priority: 1 });
    const out = await reg.run('session.start', startPayload());
    expect(out.blocked).toBe(true);
    if (out.blocked) {
      expect(out.reason).toBe('denied-by-policy');
      expect(out.userMessage).toBe('策略禁止');
    }
    expect(later).not.toHaveBeenCalled();
  });

  it('continue 携带 payload 时改写并传给下一个 hook', async () => {
    const reg = makeRegistry();
    const seen: string[] = [];
    reg.register(
      'session.start',
      () => ({ action: 'continue', payload: startPayload('/rewritten') }) as const,
      { id: 'rewriter', source: 'test', priority: 10 },
    );
    reg.register(
      'session.start',
      (payload) => {
        seen.push(payload.workspaceRoot);
        return { action: 'continue' } as const;
      },
      { id: 'observer', source: 'test', priority: 1 },
    );
    const out = await reg.run('session.start', startPayload('/original'));
    expect(seen).toEqual(['/rewritten']);
    if (!out.blocked) expect(out.payload.workspaceRoot).toBe('/rewritten');
  });

  it('replace 仅在 tool.call.before 生效并携带 replaced', async () => {
    const reg = makeRegistry();
    reg.register('tool.call.before', () => ({ action: 'replace', result: { mocked: true } }), {
      id: 'mock',
      source: 'test',
    });
    const out = await reg.run('tool.call.before', {
      sessionId: asSessionId('s1'),
      toolName: 'read_file',
      args: {},
      toolCallId: 'tc1',
    });
    expect(out.blocked).toBe(false);
    if (!out.blocked) expect(out.replaced).toEqual({ mocked: true });
  });

  it('replace 在其他 hook 点不生效（按 continue 处理）', async () => {
    const reg = makeRegistry();
    reg.register('session.start', () => ({ action: 'replace', result: { mocked: true } }), {
      id: 'bad-replace',
      source: 'test',
    });
    const out = await reg.run('session.start', startPayload());
    expect(out.blocked).toBe(false);
    if (!out.blocked) {
      expect(out.replaced).toBeUndefined();
      expect(out.payload.workspaceRoot).toBe('/ws');
    }
  });

  it('handler 抛错视为 continue，不冒泡到主循环', async () => {
    const records: Array<{ id: string; point: string }> = [];
    const reg = makeRegistry({
      onTimeout: (info) => records.push({ id: info.id, point: info.point }),
    });
    const next = vi.fn(() => ({ action: 'continue' }) as const);
    reg.register(
      'session.start',
      () => {
        throw new Error('boom');
      },
      { id: 'thrower', source: 'test', priority: 10 },
    );
    reg.register('session.start', next, { id: 'next', source: 'test', priority: 1 });
    const out = await reg.run('session.start', startPayload());
    expect(out.blocked).toBe(false);
    expect(next).toHaveBeenCalledOnce();
    expect(records).toEqual([{ id: 'thrower', point: 'session.start' }]);
  });

  it('handler 超时（defaultTimeoutMs）视为 continue 并记录', async () => {
    const records: Array<{ id: string; elapsedMs: number }> = [];
    const reg = makeRegistry({
      defaultTimeoutMs: 20,
      onTimeout: (info) => records.push({ id: info.id, elapsedMs: info.elapsedMs }),
    });
    reg.register('session.start', () => new Promise<never>(() => {}), {
      id: 'slow',
      source: 'test',
      priority: 10,
    });
    const after = vi.fn(() => ({ action: 'continue' }) as const);
    reg.register('session.start', after, { id: 'after', source: 'test', priority: 1 });
    const out = await reg.run('session.start', startPayload());
    expect(out.blocked).toBe(false);
    expect(after).toHaveBeenCalledOnce();
    expect(records.length).toBe(1);
    expect(records[0]?.id).toBe('slow');
    expect(records[0]?.elapsedMs).toBeGreaterThanOrEqual(15);
  });

  it('ctrl.abort 视为 block，reason 携带 abort 信息', async () => {
    const reg = makeRegistry();
    reg.register('session.start', (_payload, ctrl) => ctrl.abort('danger-detected'), {
      id: 'aborter',
      source: 'test',
    });
    const out = await reg.run('session.start', startPayload());
    expect(out.blocked).toBe(true);
    if (out.blocked) expect(out.reason).toContain('danger-detected');
  });

  it('register 缺少 id/source 时抛错', () => {
    const reg = makeRegistry();
    expect(() =>
      reg.register('session.start', () => ({ action: 'continue' }) as const, {
        id: '',
        source: 'x',
      }),
    ).toThrow(/id and source are required/);
  });

  it('unregister / unregisterBySource / listFor / clear', async () => {
    const reg = makeRegistry();
    const h = () => ({ action: 'continue' }) as const;
    reg.register('session.start', h, { id: 'a1', source: 'p1' });
    reg.register('session.start', h, { id: 'a2', source: 'p1' });
    reg.register('run.end', h, { id: 'b1', source: 'p2' });
    expect(reg.list().length).toBe(3);
    expect(reg.listFor('session.start').length).toBe(2);
    expect(reg.unregister('a1')).toBe(true);
    expect(reg.unregister('no-such')).toBe(false);
    expect(reg.unregisterBySource('p1')).toBe(1);
    expect(reg.list().length).toBe(1);
    reg.clear();
    expect(reg.list().length).toBe(0);
  });

  it('BUILTIN_HOOKS：22 条覆盖全部 22 个 HookPoint，id 唯一，priority 均为 1000（§9.7 不可禁用）', () => {
    // §19 M4-07：22 条（每个 HookPoint 至少一条内置 hook 占位）；ALL_HOOK_POINTS 共 22 项。
    expect(BUILTIN_HOOKS.length).toBe(22);
    expect(new Set(BUILTIN_HOOKS.map((h) => h.id)).size).toBe(22);
    for (const h of BUILTIN_HOOKS) expect(h.priority).toBe(1000);
    // 22 个 HookPoint 都有对应内置 hook（§19 M4-07「全部 21 个 HookPoint」）
    const { ALL_HOOK_POINTS } = require('@shanhai/contracts');
    const covered = new Set(BUILTIN_HOOKS.map((h) => h.point));
    for (const point of ALL_HOOK_POINTS) {
      expect(covered.has(point)).toBe(true);
    }
  });

  // §19 M4-07：每个 HookPoint 至少一个执行测试（payload 类型 / handler 返回类型 / run 不抛错）。
  // 22 个 HookPoint 逐一覆盖 = 「全部 21 个 HookPoint」+「error」（§9.7 第 22 个）。
  it.each([
    ['session.start', { sessionId: asSessionId('s1'), workspaceRoot: '/ws' }],
    ['session.end', { sessionId: asSessionId('s1') }],
    ['run.start', { sessionId: asSessionId('s1'), runId: 'r1' as never, trigger: 'user' }],
    ['run.end', { sessionId: asSessionId('s1'), runId: 'r1' as never, status: 'completed' }],
    ['prompt.build.before', { sessionId: asSessionId('s1'), messages: [] }],
    ['prompt.build.after', { sessionId: asSessionId('s1'), messages: [], tokens: 100 }],
    ['llm.request.before', { sessionId: asSessionId('s1'), request: {} as never }],
    ['llm.response.after', { sessionId: asSessionId('s1'), chunks: [] }],
    [
      'tool.call.before',
      { sessionId: asSessionId('s1'), toolName: 'read_file', args: {}, toolCallId: 'tc1' },
    ],
    [
      'tool.call.after',
      {
        sessionId: asSessionId('s1'),
        toolName: 'read_file',
        toolCallId: 'tc1',
        result: null,
        durationMs: 10,
      },
    ],
    [
      'tool.call.error',
      {
        sessionId: asSessionId('s1'),
        toolName: 'read_file',
        toolCallId: 'tc1',
        error: new Error('x'),
      },
    ],
    ['context.compact.before', { sessionId: asSessionId('s1'), fromLevel: 1, toLevel: 2 }],
    ['context.compact.after', { sessionId: asSessionId('s1'), tokensSaved: 100 }],
    [
      'permission.request',
      { sessionId: asSessionId('s1'), toolName: 'read_file', tier: 'read' as never },
    ],
    [
      'permission.decide',
      { sessionId: asSessionId('s1'), toolName: 'read_file', decision: 'allow' as const },
    ],
    ['memory.write', { sessionId: asSessionId('s1'), entryId: 'm1', content: 'hello' }],
    ['memory.recall', { sessionId: asSessionId('s1'), query: 'auth', resultIds: [] }],
    ['file.write.before', { path: '/tmp/a.ts', content: 'x' }],
    ['file.write.after', { path: '/tmp/a.ts', bytes: 100 }],
    ['command.exec.before', { command: 'ls' }],
    ['command.exec.after', { command: 'ls', exitCode: 0, durationMs: 10 }],
    ['error', { error: new Error('x') }],
  ] as const)('HookPoint %s 可注册 + run 不抛错', async (point, payload) => {
    const reg = makeRegistry();
    let called = false;
    reg.register(
      point,
      () => {
        called = true;
        return { action: 'continue' } as never;
      },
      { id: `test:${point}`, source: 'test', priority: 0 },
    );
    const out = await reg.run(point, payload as never);
    expect(called).toBe(true);
    expect(out.blocked).toBe(false);
  });

  it('HookControl.skip() 标记后，registry 不立即 block（§9.7 继续后续 hook）', async () => {
    const reg = makeRegistry();
    const order: string[] = [];
    reg.register(
      'session.start',
      (_payload, ctrl) => {
        ctrl.skip();
        order.push('skipper');
        return { action: 'continue' } as const;
      },
      { id: 'skipper', source: 'test', priority: 10 },
    );
    reg.register(
      'session.start',
      () => {
        order.push('observer');
        return { action: 'continue' } as const;
      },
      { id: 'observer', source: 'test', priority: 1 },
    );
    const out = await reg.run('session.start', startPayload());
    expect(order).toEqual(['skipper', 'observer']);
    expect(out.blocked).toBe(false);
  });

  it('HookControl.log(level,msg) error/warn 不抛（§9.7 标准 logger 入口）', async () => {
    const reg = makeRegistry();
    const seen: string[][] = [];
    reg.register(
      'session.start',
      (_payload, ctrl) => {
        ctrl.log('error', 'test-error-msg');
        ctrl.log('warn', 'test-warn-msg');
        return { action: 'continue' } as const;
      },
      { id: 'logger', source: 'test', priority: 0 },
    );
    // 静默 console error/warn（测试副作用）—— log 调 console.error(prefix, msg)
    // 即两个参数都传给 console.*，spy 收集多参数
    const errSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      seen.push(args.map(String));
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      seen.push(args.map(String));
    });
    try {
      const out = await reg.run('session.start', startPayload());
      expect(out.blocked).toBe(false);
      const flat = seen.flat();
      expect(flat.some((s) => s.includes('test-error-msg'))).toBe(true);
      expect(flat.some((s) => s.includes('test-warn-msg'))).toBe(true);
    } finally {
      errSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('handler 返回 undefined 视为 continue（§9.7：handler 可省略 action）', async () => {
    const reg = makeRegistry();
    reg.register('session.start', () => undefined as never, {
      id: 'noop',
      source: 'test',
      priority: 0,
    });
    const out = await reg.run('session.start', startPayload());
    expect(out.blocked).toBe(false);
  });
});

describe('SlashCommandRegistry（M4-11 部分实现）', () => {
  it('DEFAULT_SLASH_COMMANDS 共 16 个且名字唯一', () => {
    expect(DEFAULT_SLASH_COMMANDS.length).toBe(16);
    expect(new Set(DEFAULT_SLASH_COMMANDS.map((c) => c.name)).size).toBe(16);
    for (const name of ['clear', 'compact', 'model', 'help', 'skill', 'yolo']) {
      expect(DEFAULT_SLASH_COMMANDS.some((c) => c.name === name)).toBe(true);
    }
  });

  it('invoke 空输入返回提示', async () => {
    const reg = createSlashCommandRegistry();
    const r = await reg.invoke('   ');
    expect(r.text).toContain('empty command');
  });

  it('未知命令返回提示', async () => {
    const reg = createSlashCommandRegistry();
    const r = await reg.invoke('/no-such-cmd');
    expect(r.text).toContain('unknown command: /no-such-cmd');
  });

  it('builtinAction 无 handler 时如实提示', async () => {
    const reg = createSlashCommandRegistry();
    expect(reg.hasHandler('clear')).toBe(false);
    const r = await reg.invoke('/clear');
    expect(r.text).toContain('no handler registered');
  });

  it('registerHandler 后正确路由并透传 args', async () => {
    const reg = createSlashCommandRegistry();
    const handler = vi.fn(async (_cmd: SlashCommand, _args: readonly string[]) => ({
      text: 'model switched',
    }));
    reg.registerHandler('model', handler);
    expect(reg.hasHandler('model')).toBe(true);
    const r = await reg.invoke('/model gpt-4o');
    expect(r.text).toBe('model switched');
    expect(handler).toHaveBeenCalledOnce();
    const call = handler.mock.calls[0];
    expect(call?.[0]?.name).toBe('model');
    expect(call?.[1]).toEqual(['gpt-4o']);
  });

  it('缺少必填参数返回 usage 提示', async () => {
    const reg = createSlashCommandRegistry();
    reg.registerHandler('model', async () => ({ text: 'ok' }));
    const r = await reg.invoke('/model');
    expect(r.text).toContain('missing required arg: name');
    expect(r.text).toContain('<name>');
  });

  it('register 重名抛错；unregister/get/list 正常', () => {
    const reg = createSlashCommandRegistry();
    const cmd = {
      name: 'my-cmd',
      description: 'd',
      args: [],
      kind: 'builtin' as const,
      builtinAction: 'status' as const,
    };
    reg.register(cmd);
    expect(() => reg.register(cmd)).toThrow(/already registered/);
    expect(reg.get('my-cmd')?.description).toBe('d');
    expect(reg.list().length).toBe(DEFAULT_SLASH_COMMANDS.length + 1);
    reg.unregister('my-cmd');
    expect(reg.get('my-cmd')).toBeUndefined();
  });

  it('registerFromMcpPrompt：kind=prompt，invoke 返回模板（§9.8 MCP prompts 映射）', async () => {
    const reg = createSlashCommandRegistry();
    reg.registerFromMcpPrompt('review', 'code review prompt', []);
    expect(reg.get('review')?.kind).toBe('prompt');
    const r = await reg.invoke('/review anything');
    expect(r.text).toBe('/review');
  });
});

function memSkillsFs(files: Record<string, string>): SkillsFileSystem {
  return {
    async exists(p) {
      if (p in files) return true;
      const prefix = `${p}/`;
      return Object.keys(files).some((k) => k.startsWith(prefix));
    },
    async readFile(p) {
      const content = files[p];
      if (content === undefined) throw new Error(`ENOENT: ${p}`);
      return content;
    },
    async listDir(d) {
      const prefix = `${d}/`;
      const names = new Set<string>();
      for (const k of Object.keys(files)) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length).split('/')[0];
        if (rest) names.add(rest);
      }
      return [...names];
    },
  };
}

const REACT_SKILL = `---
name: react-comp
displayName: React Component
description: 生成符合项目规范的 React 组件
triggers: [react, component]
---
正文：组件生成步骤说明。
`;

describe('SkillsLoader（§9.8）', () => {
  const fs = memSkillsFs({
    '/b/react/SKILL.md': REACT_SKILL,
    '/u/notes/SKILL.md': '---\nname: notes\ndisplayName: Notes\ndescription: 记笔记\n---\nbody',
    '/b/broken/SKILL.md': '没有 front-matter 的普通文件',
    '/b/noname/SKILL.md': '---\ndisplayName: X\ndescription: Y\n---\nbody',
  });

  it('scan 解析合法 SKILL.md，跳过无效文件；origin 按目录序推断', async () => {
    const loader = createSkillsLoader({ searchDirs: ['/b', '/u'], fs });
    const scanned = await loader.scan();
    expect(scanned.length).toBe(2);
    expect(loader.get('react-comp')?.origin).toBe('builtin');
    expect(loader.get('notes')?.origin).toBe('user');
    expect(loader.get('broken')).toBeUndefined();
    expect(loader.get('noname')).toBeUndefined();
  });

  it('front-matter 解析：triggers 数组与 instructions 正文', async () => {
    const loader = createSkillsLoader({ searchDirs: ['/b', '/u'], fs });
    await loader.scan();
    const skill = loader.get('react-comp');
    expect(skill?.triggers).toEqual(['react', 'component']);
    expect(skill?.instructions).toContain('组件生成步骤');
    expect(skill?.source).toBe('/b/react/SKILL.md');
  });

  it('catalogForInjection 只含轻量元数据，不含正文（未激活不占上下文）', async () => {
    const loader = createSkillsLoader({ searchDirs: ['/b', '/u'], fs });
    await loader.scan();
    const catalog = loader.catalogForInjection();
    expect(catalog.length).toBe(2);
    for (const c of catalog) {
      expect(c.name).toBeTruthy();
      expect(c.description).toBeTruthy();
      expect('instructions' in c).toBe(false);
    }
  });

  it('matchTrigger：jaccard 达阈值命中，无关查询空结果', async () => {
    const loader = createSkillsLoader({ searchDirs: ['/b', '/u'], fs });
    await loader.scan();
    const hits = loader.matchTrigger('react component now');
    expect(hits.length).toBe(1);
    expect(hits[0]?.name).toBe('react-comp');
    expect(hits[0]?.score).toBeGreaterThanOrEqual(0.3);
    expect(loader.matchTrigger('python asyncio socks')).toEqual([]);
    expect(loader.matchTrigger('')).toEqual([]);
  });

  it('activate / isActivated / deactivate；未知名返回 null', async () => {
    const loader = createSkillsLoader({ searchDirs: ['/b', '/u'], fs });
    await loader.scan();
    expect(loader.activate('no-such')).toBeNull();
    expect(loader.activate('notes')?.name).toBe('notes');
    expect(loader.isActivated('notes')).toBe(true);
    loader.deactivate('notes');
    expect(loader.isActivated('notes')).toBe(false);
  });
});

const DEMO_MANIFEST = JSON.stringify({
  name: 'demo',
  version: '1.0.0',
  displayName: 'Demo',
  description: 'd',
  entry: 'index.js',
  permissions: ['read'],
  capabilities: [],
  minHostVersion: '0.0.0',
});

function memPluginFs(files: Record<string, string>): PluginFileSystem {
  return {
    async exists(p) {
      if (p in files) return true;
      const prefix = `${p}/`;
      return Object.keys(files).some((k) => k.startsWith(prefix));
    },
    async readFile(p) {
      const content = files[p];
      if (content === undefined) throw new Error(`ENOENT: ${p}`);
      return content;
    },
    async listDir(d) {
      const prefix = `${d}/`;
      const names = new Set<string>();
      for (const k of Object.keys(files)) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length).split('/')[0];
        if (rest) names.add(rest);
      }
      return [...names];
    },
    async getMtime() {
      return 0;
    },
  };
}

function makeLoader(opts: {
  manifest?: string;
  strictTrust?: boolean;
  hostVersion?: string;
  mod?: unknown;
  onImport?: (url: string) => void;
}): { loader: PluginLoader; trustStore: InMemoryTrustStore; host: unknown } {
  const fs = memPluginFs({ '/plugins/demo/plugin.json': opts.manifest ?? DEMO_MANIFEST });
  const trustStore = new InMemoryTrustStore();
  const host = {};
  const loader = createPluginLoader({
    pluginDirs: ['/plugins'],
    fs,
    trustStore,
    host: host as never,
    hostVersion: opts.hostVersion ?? '1.0.0',
    ...(opts.strictTrust !== undefined ? { strictTrust: opts.strictTrust } : {}),
    dynamicImport: async (url: string) => {
      opts.onImport?.(url);
      return opts.mod ?? { default: { activate: async () => {} } };
    },
  });
  return { loader, trustStore, host };
}

describe('PluginLoader（§9.6 信任流程 / 异常隔离 / 版本兼容）', () => {
  it('strictTrust 默认开启：未信任插件拒绝加载并给出可操作错误', async () => {
    const { loader, trustStore } = makeLoader({});
    const info = await loader.loadFromDir('demo', '/plugins/demo');
    expect(info).toBeNull();
    expect(loader.state('demo')).toBe('disabled');
    expect(loader.get('demo')?.errorMessage).toContain('not trusted');
    expect(trustStore.list().length).toBe(0);
  });

  it('trust() 写入 sha256 manifestHash；再加载成功且 import 带版本化查询串', async () => {
    const imported: string[] = [];
    const activate = vi.fn(async () => {});
    const { loader, host } = makeLoader({
      mod: { default: { activate } },
      onImport: (url) => imported.push(url),
    });
    await loader.loadFromDir('demo', '/plugins/demo');
    const record = loader.trust('demo');
    expect(record).not.toBeNull();
    expect(record?.state).toBe('trusted');
    expect(record?.manifestHash).toMatch(/^[0-9a-f]{64}$/);
    const info = await loader.loadFromDir('demo', '/plugins/demo');
    expect(info?.state).toBe('loaded');
    expect(activate).toHaveBeenCalledExactlyOnceWith(host);
    expect(imported.length).toBe(1);
    expect(imported[0]).toMatch(/index\.js\?v=[0-9a-f]{8}$/);
  });

  it('manifest hash 变化 → 要求重新信任', async () => {
    const { loader, trustStore } = makeLoader({});
    await loader.loadFromDir('demo', '/plugins/demo');
    const record = loader.trust('demo');
    expect(record).not.toBeNull();
    if (record) trustStore.set({ ...record, manifestHash: 'deadbeef' });
    await loader.loadFromDir('demo', '/plugins/demo');
    expect(loader.state('demo')).toBe('disabled');
    expect(loader.get('demo')?.errorMessage).toContain('manifest hash changed');
  });

  it('minHostVersion 不兼容 → disabled 且提示所需版本', async () => {
    const manifest = JSON.stringify({ ...JSON.parse(DEMO_MANIFEST), minHostVersion: '99.0.0' });
    const { loader } = makeLoader({ manifest });
    await loader.loadFromDir('demo', '/plugins/demo');
    expect(loader.state('demo')).toBe('disabled');
    expect(loader.get('demo')?.errorMessage).toContain('incompatible: requires host >= 99.0.0');
  });

  it('activate 抛错 → state=error，异常被隔离不冒泡（§9.6）', async () => {
    const { loader } = makeLoader({
      strictTrust: false,
      mod: {
        default: {
          activate: async () => {
            throw new Error('activate-boom');
          },
        },
      },
    });
    const info = await loader.loadFromDir('demo', '/plugins/demo');
    expect(info?.state).toBe('error');
    expect(info?.errorMessage).toBe('activate-boom');
  });

  it('缺少 default.activate → state=error 并说明原因', async () => {
    const { loader } = makeLoader({ strictTrust: false, mod: {} });
    const info = await loader.loadFromDir('demo', '/plugins/demo');
    expect(info?.state).toBe('error');
    expect(info?.errorMessage).toContain('missing default export with activate()');
  });

  it('manifest 非法 JSON → state=error，版本回退 0.0.0', async () => {
    const { loader } = makeLoader({ manifest: '{ not json' });
    await loader.loadFromDir('demo', '/plugins/demo');
    expect(loader.state('demo')).toBe('error');
    expect(loader.get('demo')?.version).toBe('0.0.0');
  });

  it('revoke：状态转 revoked 并记录 revokedAt；未知名返回 false', async () => {
    const { loader, trustStore } = makeLoader({});
    await loader.loadFromDir('demo', '/plugins/demo');
    loader.trust('demo');
    expect(loader.revoke('demo')).toBe(true);
    expect(trustStore.get('demo')?.state).toBe('revoked');
    expect(trustStore.get('demo')?.revokedAt).toBeTruthy();
    expect(loader.revoke('no-such')).toBe(false);
  });

  it('unload：调用 deactivate 并从注册表移除', async () => {
    const deactivate = vi.fn(async () => {});
    const { loader } = makeLoader({
      strictTrust: false,
      mod: { default: { activate: async () => {}, deactivate } },
    });
    await loader.loadFromDir('demo', '/plugins/demo');
    expect(loader.state('demo')).toBe('loaded');
    await loader.unload('demo');
    expect(deactivate).toHaveBeenCalledOnce();
    expect(loader.get('demo')).toBeUndefined();
  });

  it('scan：跳过无 plugin.json 的目录项', async () => {
    const fs = memPluginFs({
      '/plugins/demo/plugin.json': DEMO_MANIFEST,
      '/plugins/README.md': 'loose file',
    });
    const loader = createPluginLoader({
      pluginDirs: ['/plugins'],
      fs,
      trustStore: new InMemoryTrustStore(),
      host: {} as never,
      strictTrust: false,
      dynamicImport: async () => ({ default: { activate: async () => {} } }),
    });
    const list = await loader.scan();
    expect(list.length).toBe(1);
    expect(list[0]?.name).toBe('demo');
  });

  it('InMemoryTrustStore：get/set/list 往返', () => {
    const store = new InMemoryTrustStore();
    expect(store.get('x')).toBeNull();
    store.set({
      name: 'x',
      state: 'trusted',
      grantedPermissions: [],
      manifestHash: 'h',
    });
    expect(store.get('x')?.state).toBe('trusted');
    expect(store.list().length).toBe(1);
  });
});

describe('DefaultPluginHost（注册面）', () => {
  const services: PluginServices = {
    logger: {
      info() {},
      warn() {},
      error() {},
      debug() {},
    },
    config: {},
    metrics: {
      record() {},
    },
    artifacts: {
      async get() {
        return null;
      },
      async put() {
        return { id: 'art-1' };
      },
    },
  };

  it('getConfig 返回冻结副本，getServices/hostVersion 透传', () => {
    const host = createPluginHost({
      hookRegistry: createHookRegistry(),
      services,
      hostVersion: '1.2.3',
      config: { k: 1 },
    });
    expect(host.getConfig()).toEqual({ k: 1 });
    expect(() => {
      (host.getConfig() as Record<string, unknown>)['injected'] = true;
    }).toThrow();
    expect(host.getServices()).toBe(services);
    expect(host.hostVersion).toBe('1.2.3');
  });

  it('registerTool/registerSkill/registerProvider/registerMemoryBackend 进入各自注册表', () => {
    const host = createPluginHost({
      hookRegistry: createHookRegistry(),
      services,
      hostVersion: '1.0.0',
    });
    host.registerTool({ name: 'my_tool', origin: 'plugin' } as never);
    host.registerSkill({
      name: 's1',
      displayName: 'S1',
      description: 'd',
      triggers: [],
      instructions: 'i',
      origin: 'plugin',
    });
    host.registerProvider({ id: 'p1', name: 'P', chat: async function* () {} } as never);
    host.registerMemoryBackend({ kind: 'plugin', name: 'mb' } as never);
    expect(host.tools().length).toBe(1);
    expect(host.skills().length).toBe(1);
    expect(host.providers().length).toBe(1);
    expect(host.backends().length).toBe(1);
  });

  it('registerHook 委托给 HookRegistry（id 带 plugin: 前缀）', async () => {
    const reg = createHookRegistry();
    const host = createPluginHost({ hookRegistry: reg, services, hostVersion: '1.0.0' });
    const calls: string[] = [];
    host.registerHook('session.start', () => {
      calls.push('hit');
      return { action: 'continue' } as const;
    });
    expect(reg.list().length).toBe(1);
    expect(reg.list()[0]?.id.startsWith('plugin:')).toBe(true);
    await reg.run('session.start', startPayload());
    expect(calls).toEqual(['hit']);
  });
});
