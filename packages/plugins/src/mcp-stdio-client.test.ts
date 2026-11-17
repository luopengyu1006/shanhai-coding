// H-1 / ADR-0028：McpBridge / StdioMcpClient 集成测试
//   用真子进程 mock-mcp-server.mjs 跑 JSON-RPC over stdio；不依赖任何 mock 层
//   覆盖：
//     1) initialize 握手：返回 serverInfo 后 status=connected
//     2) tools/list：echo + add 两个工具；permission 映射（readOnlyHint→read，default→write）
//     3) tools/call：echo 透传 / add 返回 structuredContent
//     4) 超时：slow 场景下 timeoutMs 较短 → catch mcp timeout
//     5) 子进程 exit：crash 场景 → status=error + connect() 返回 status='error'
//     6) attachToRegistry：manifest 写到 ToolRegistry；execute 调通
//     7) detachFromRegistry：从 registry 反注册
//     8) prefix 命名：manifest.name === `mcp__<id>__<toolName>`

import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McpServerConfig, Tool } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { createMcpBridge, McpBridge, mapPermissionTier } from './mcp-bridge.ts';
import { StdioMcpClient } from './mcp-stdio-client.ts';

const here = dirname(fileURLToPath(import.meta.url));
const mockServerPath = join(here, '..', 'test', 'mock-mcp-server.mjs');

// 用 node 直接跑 mock 脚本（纯 ESM）
function makeConfig(
  scenario: string = 'echo',
  id = `mock-${scenario}`,
  timeoutMs = 30000,
): McpServerConfig {
  return {
    id,
    transport: 'stdio',
    command: 'node',
    args: [mockServerPath, scenario],
    enabled: true,
    timeoutMs,
    autoApprove: false,
  };
}

describe('StdioMcpClient（真实 stdio + JSON-RPC 2.0）', () => {
  it('initialize 握手 + tools/list 拿到两个工具', async () => {
    const cfg = makeConfig('echo');
    const client = new StdioMcpClient({ config: cfg });
    await client.start();
    try {
      const tools = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(['add', 'echo']);
      expect(client.status()).toBe('connected');
    } finally {
      await client.stop();
    }
  });

  it('tools/call（echo）透传入参', async () => {
    const cfg = makeConfig('echo');
    const client = new StdioMcpClient({ config: cfg });
    await client.start();
    try {
      const result = await client.callTool('echo', { text: 'hi' });
      // structuredContent 优先
      expect(result).toEqual({ text: 'hi' });
    } finally {
      await client.stop();
    }
  });

  it('tools/call（add）返回 structuredContent.sum', async () => {
    const cfg = makeConfig('echo');
    const client = new StdioMcpClient({ config: cfg });
    await client.start();
    try {
      const result = await client.callTool('add', { a: 2, b: 3 });
      expect(result).toEqual({ sum: 5 });
    } finally {
      await client.stop();
    }
  });

  it('timeout：slow 场景 + timeoutMs=50 → 抛 mcp timeout', async () => {
    const cfg = makeConfig('slow', 'mock-slow-timeout', 50);
    const client = new StdioMcpClient({ config: cfg });
    await expect(
      (async () => {
        await client.start();
        try {
          await client.callTool('echo_slow', {});
        } finally {
          await client.stop();
        }
      })(),
    ).rejects.toThrow(/timeout/);
  });

  it('子进程异常退出（crash 场景）→ status=error', async () => {
    const cfg = makeConfig('crash', 'mock-crash');
    const client = new StdioMcpClient({ config: cfg });
    await client.start();
    // crash 场景在 start() 内部 tools/list 第一次请求时子进程立刻 exit(2)；
    // client 把 _status 置为 error，并 reject initialize/tools/list 内部 promise
    // （已被 try/catch 兜住并 set errorMessage）。tools 列表为空。
    expect(client.status()).toBe('error');
    expect(client.errorMessage()).toBeDefined();
    expect(await client.listTools()).toEqual([]); // cached empty
    await client.stop();
  });

  it('已连接后子进程退出 → status=reconnecting（watchdog 已排程）', async () => {
    const cfg = makeConfig('crash-after-ready', 'mock-crash-after-ready');
    const client = new StdioMcpClient({
      config: cfg,
      autoRestart: true,
      maxRestarts: 1,
      restartBackoffMs: 500,
    });
    await client.start();
    expect(client.status()).toBe('connected');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(client.status()).toBe('reconnecting');
    await client.stop();
  });

  it('autoRestart=false 时已连接后退出直接 error', async () => {
    const cfg = makeConfig('crash-after-ready', 'mock-crash-no-restart');
    const client = new StdioMcpClient({
      config: cfg,
      autoRestart: false,
      restartBackoffMs: 500,
    });
    await client.start();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(client.status()).toBe('error');
    await client.stop();
  });
});

// ADR-0092：server 主动推送的自定义 notification 路由（投屏帧链路的 plugins 端）
describe('StdioMcpClient onNotification（ADR-0092 自定义通知路由）', () => {
  const FRAME_METHOD = 'notifications/codel/test_frame';

  it('订阅者收到 server 推送的自定义 notification；多次调用 seq 递增', async () => {
    const cfg = makeConfig('notify', 'mock-notify-basic');
    const client = new StdioMcpClient({ config: cfg });
    const received: Array<{ seq: number }> = [];
    const off = client.onNotification(FRAME_METHOD, (params) => {
      received.push(params as { seq: number });
    });
    await client.start();
    try {
      expect(await client.callTool('echo', { text: 'one' })).toEqual({ text: 'one' });
      expect(await client.callTool('echo', { text: 'two' })).toEqual({ text: 'two' });
      expect(received).toEqual([{ seq: 1 }, { seq: 2 }]);
    } finally {
      off();
      await client.stop();
    }
  });

  it('退订后同一 method 不再分发；未订阅 method 静默忽略（MCP 规范向后兼容）', async () => {
    const cfg = makeConfig('notify', 'mock-notify-unsub');
    const client = new StdioMcpClient({ config: cfg });
    const received: Array<{ seq: number }> = [];
    const off = client.onNotification(FRAME_METHOD, (params) => {
      received.push(params as { seq: number });
    });
    await client.start();
    try {
      await client.callTool('echo', {});
      off();
      // 退订后再调：server 仍会推 notification，但 client 静默忽略（不抛错、不影响响应）
      expect(await client.callTool('echo', {})).toBeDefined();
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(received).toEqual([{ seq: 1 }]);
    } finally {
      await client.stop();
    }
  });

  it('单个订阅者抛错不中断其它订阅者与请求-响应主流程', async () => {
    const cfg = makeConfig('notify', 'mock-notify-error');
    const client = new StdioMcpClient({ config: cfg });
    const good: Array<{ seq: number }> = [];
    const offBad = client.onNotification(FRAME_METHOD, () => {
      throw new Error('subscriber blew up');
    });
    const offGood = client.onNotification(FRAME_METHOD, (params) => {
      good.push(params as { seq: number });
    });
    await client.start();
    try {
      expect(await client.callTool('echo', { text: 'ok' })).toEqual({ text: 'ok' });
      expect(good).toEqual([{ seq: 1 }]);
    } finally {
      offBad();
      offGood();
      await client.stop();
    }
  });

  it('McpBridge.onNotification：透传到 stdio 适配层；未连接的 server 返回 no-op 退订', async () => {
    const bridge = new McpBridge();
    // 未连接：no-op 退订（订阅方自行降级，ADR-0092 决策 1）
    const offNoop = bridge.onNotification('missing', FRAME_METHOD, () => undefined);
    expect(typeof offNoop).toBe('function');
    offNoop();

    const received: Array<{ seq: number }> = [];
    const cfg = makeConfig('notify', 'bridge-notify');
    await bridge.connect(cfg);
    try {
      const off = bridge.onNotification(cfg.id, FRAME_METHOD, (params) => {
        received.push(params as { seq: number });
      });
      expect(await bridge.callTool(cfg.id, 'echo', { text: 'via-bridge' })).toEqual({
        text: 'via-bridge',
      });
      expect(received).toEqual([{ seq: 1 }]);
      off();
    } finally {
      await bridge.disconnect(cfg.id);
    }
  });
});

describe('McpBridge（§9.5 接线）', () => {
  it('connect + discoverTools：前缀命名 + permission 映射', async () => {
    const bridge = createMcpBridge();
    const cfg = makeConfig('echo', 'bridge-echo');
    try {
      const conn = await bridge.connect(cfg);
      expect(conn.status).toBe('connected');
      expect(conn.serverId).toBe('bridge-echo');
      const names = conn.tools.map((t) => t.name).sort();
      expect(names).toEqual(['mcp__bridge-echo__add', 'mcp__bridge-echo__echo']);
      const echo = conn.tools.find((t) => t.name === 'mcp__bridge-echo__echo');
      // echo 声明 readOnlyHint → permission='read'
      expect(echo?.permission).toBe('read');
      const add = conn.tools.find((t) => t.name === 'mcp__bridge-echo__add');
      // add 无 hints → 默认 write
      expect(add?.permission).toBe('write');
      // origin 标记
      expect(echo?.origin).toBe('mcp');
    } finally {
      await bridge.disconnect('bridge-echo');
    }
  });

  it('disabled server → status=disabled + 无 tools', async () => {
    const bridge = createMcpBridge();
    const cfg = { ...makeConfig('echo', 'bridge-disabled'), enabled: false };
    const conn = await bridge.connect(cfg);
    expect(conn.status).toBe('disabled');
    expect(conn.tools).toEqual([]);
  });

  it('toolAllowlist 过滤：只允许 echo，丢弃 add', async () => {
    const bridge = createMcpBridge();
    const cfg = { ...makeConfig('echo', 'bridge-allow'), toolAllowlist: ['echo'] };
    try {
      const conn = await bridge.connect(cfg);
      const names = conn.tools.map((t) => t.name).sort();
      expect(names).toEqual(['mcp__bridge-allow__echo']);
    } finally {
      await bridge.disconnect('bridge-allow');
    }
  });

  it('toolDenylist 过滤：屏蔽 echo，保留 add', async () => {
    const bridge = createMcpBridge();
    const cfg = { ...makeConfig('echo', 'bridge-deny'), toolDenylist: ['echo'] };
    try {
      const conn = await bridge.connect(cfg);
      const names = conn.tools.map((t) => t.name).sort();
      expect(names).toEqual(['mcp__bridge-deny__add']);
    } finally {
      await bridge.disconnect('bridge-deny');
    }
  });

  it('connect 失败不阻塞：crash 场景 → status=error + tools=[]', async () => {
    const bridge = createMcpBridge();
    const cfg = makeConfig('crash', 'bridge-crash');
    const conn = await bridge.connect(cfg);
    expect(conn.status).toBe('error');
    expect(conn.tools).toEqual([]);
    expect(conn.errorMessage).toBeDefined();
    // 不抛错即是 §9.5 规则 4 通过
  });

  it('callTool 透传：bridge.callTool(id, name, args) 直接拿到 structuredContent', async () => {
    const bridge = createMcpBridge();
    const cfg = makeConfig('echo', 'bridge-call');
    try {
      await bridge.connect(cfg);
      const result = await bridge.callTool('bridge-call', 'add', { a: 10, b: 5 });
      expect(result).toEqual({ sum: 15 });
    } finally {
      await bridge.disconnect('bridge-call');
    }
  });

  it('status() 列出全部 server 状态', async () => {
    const bridge = createMcpBridge();
    const cfg = makeConfig('echo', 'bridge-status');
    try {
      await bridge.connect(cfg);
      const entries = bridge.status();
      const me = entries.find((e) => e.id === 'bridge-status');
      expect(me?.status).toBe('connected');
      expect(me?.toolCount).toBe(2);
    } finally {
      await bridge.disconnect('bridge-status');
    }
  });
});

describe('McpBridge → ToolRegistry 接线', () => {
  // 简化 registry：仅需 register / unregister / get
  function makeFakeRegistry() {
    const map = new Map<string, Tool>();
    return {
      register(tool: Tool, opts: { replace?: boolean } = {}): void {
        if (!opts.replace && map.has(tool.manifest.name)) {
          throw new Error(`duplicate: ${tool.manifest.name}`);
        }
        map.set(tool.manifest.name, tool);
      },
      unregister(name: string): void {
        map.delete(name);
      },
      get(name: string): Tool | undefined {
        return map.get(name);
      },
      names(): string[] {
        return [...map.keys()];
      },
    };
  }

  it('attachToRegistry 把每个 manifest 包成 Tool 并 register', async () => {
    const bridge = createMcpBridge();
    const cfg = makeConfig('echo', 'reg-attach');
    const reg = makeFakeRegistry();
    try {
      await bridge.connect(cfg);
      const count = bridge.attachToRegistry(reg);
      expect(count).toBe(2);
      const names = reg.names().sort();
      expect(names).toEqual(['mcp__reg-attach__add', 'mcp__reg-attach__echo']);
      const echoTool = reg.get('mcp__reg-attach__echo');
      expect(echoTool).toBeDefined();
      if (!echoTool) throw new Error('test setup: echo tool not registered');
      expect(echoTool.manifest.permission).toBe('read');
      expect(echoTool.manifest.origin).toBe('mcp');
    } finally {
      await bridge.disconnect('reg-attach');
    }
  });

  it('Tool.execute 透传 callTool → structuredContent', async () => {
    const bridge = createMcpBridge();
    const cfg = makeConfig('echo', 'reg-exec');
    const reg = makeFakeRegistry();
    try {
      await bridge.connect(cfg);
      bridge.attachToRegistry(reg);
      const tool = reg.get('mcp__reg-exec__add');
      expect(tool).toBeDefined();
      if (!tool) throw new Error('test setup: add tool not registered');
      // 构造一个最小 ToolExecutionContext（MCP execute 实际不消费 ctx）
      const ctx = {
        sessionId: 's' as never,
        runId: 'r' as never,
        toolCallId: 't' as never,
        workspaceRoot: process.cwd(),
        signal: new AbortController().signal,
        services: {} as never,
        emit: () => undefined,
        requestPermission: async () => undefined,
        logger: {} as never,
        budget: { remainingTokens: 0 as never, remainingMs: 0 },
        startTime: Date.now(),
      };
      const out = await tool.execute({ a: 4, b: 6 }, ctx);
      expect(out.ok).toBe(true);
      if (out.ok) expect(out.value).toEqual({ sum: 10 });
    } finally {
      await bridge.disconnect('reg-exec');
    }
  });

  it('validate 拒绝非 object 入参', async () => {
    const bridge = createMcpBridge();
    const cfg = makeConfig('echo', 'reg-validate');
    const reg = makeFakeRegistry();
    try {
      await bridge.connect(cfg);
      bridge.attachToRegistry(reg);
      const tool = reg.get('mcp__reg-validate__echo');
      expect(tool).toBeDefined();
      if (!tool) throw new Error('test setup: validate echo tool not registered');
      // array 应被拒
      const bad = tool.validate([1, 2, 3]);
      expect(bad.ok).toBe(false);
      const good = tool.validate({ text: 'ok' });
      expect(good.ok).toBe(true);
      const nullish = tool.validate(null);
      expect(nullish.ok).toBe(true); // null/undefined → 空 object（部分 server 允许）
    } finally {
      await bridge.disconnect('reg-validate');
    }
  });

  it('detachFromRegistry 反注册全部 manifest', async () => {
    const bridge = createMcpBridge();
    const cfg = makeConfig('echo', 'reg-detach');
    const reg = makeFakeRegistry();
    try {
      await bridge.connect(cfg);
      bridge.attachToRegistry(reg);
      expect(reg.names().length).toBe(2);
      const count = bridge.detachFromRegistry(reg);
      expect(count).toBe(2);
      expect(reg.names().length).toBe(0);
    } finally {
      await bridge.disconnect('reg-detach');
    }
  });

  it('attachToRegistry 重复调用 → replace=true 去重不抛错', async () => {
    const bridge = createMcpBridge();
    const cfg = makeConfig('echo', 'reg-replace');
    const reg = makeFakeRegistry();
    try {
      await bridge.connect(cfg);
      expect(() => bridge.attachToRegistry(reg)).not.toThrow();
      expect(() => bridge.attachToRegistry(reg)).not.toThrow(); // 第二次 replace
      expect(reg.names().length).toBe(2);
    } finally {
      await bridge.disconnect('reg-replace');
    }
  });
});

describe('McpBridge 单元行为（不连真子进程）', () => {
  it('disabled server 的 status() 仍可见', async () => {
    const bridge = new McpBridge();
    const cfg: McpServerConfig = {
      id: 'only-disabled',
      transport: 'stdio',
      command: 'node',
      args: [],
      enabled: false,
      timeoutMs: 1000,
      autoApprove: false,
    };
    await bridge.connect(cfg);
    const entry = bridge.status().find((e) => e.id === 'only-disabled');
    expect(entry?.status).toBe('disabled');
  });

  it('自定义 transportFactory 注入（不需要真 spawn）', async () => {
    // 验证可替换传输层；这里返 disabled status 的伪 adapter
    const bridge = new McpBridge({
      transportFactory: () => ({
        kind: 'stdio',
        async start() {},
        async stop() {},
        async listTools() {
          return [{ name: 'fake_tool', hints: { readOnlyHint: true } }];
        },
        async listResources() {
          return [];
        },
        async listPrompts() {
          return [];
        },
        async callTool() {
          return { ok: true };
        },
        status() {
          return 'connected';
        },
        startedAt() {
          return undefined;
        },
        errorMessage() {
          return undefined;
        },
      }),
    });
    const cfg: McpServerConfig = {
      id: 'fake',
      transport: 'stdio',
      command: 'noop',
      args: [],
      enabled: true,
      timeoutMs: 1000,
      autoApprove: false,
    };
    const conn = await bridge.connect(cfg);
    expect(conn.status).toBe('connected');
    expect(conn.tools.map((t) => t.name)).toEqual(['mcp__fake__fake_tool']);
    const ftool = conn.tools[0];
    expect(ftool).toBeDefined();
    if (!ftool) throw new Error('test setup: fake tool not in manifest');
    expect(ftool.permission).toBe('read'); // readOnlyHint
  });

  it('mapPermissionTier：destructiveHint 覆盖 readOnlyHint（§9.5 规则 2 优先级）', () => {
    expect(mapPermissionTier({ readOnlyHint: true }, undefined)).toBe('read');
    expect(mapPermissionTier({ destructiveHint: true }, undefined)).toBe('destructive');
    expect(mapPermissionTier({ readOnlyHint: true, destructiveHint: true }, undefined)).toBe(
      'destructive',
    );
    expect(mapPermissionTier({ openWorldHint: true }, undefined)).toBe('network');
    expect(mapPermissionTier(undefined, 'execute')).toBe('execute'); // override 优先
    expect(mapPermissionTier({}, undefined)).toBe('write'); // 默认
  });

  it('getConnectionByServerId + listConfigs：按 serverId 反查 connection / 列所有 configs（§19 M4-04 / ADR-0062 IPC handler 用）', async () => {
    const bridge = new McpBridge();
    const cfgA: McpServerConfig = {
      id: 'a',
      transport: 'stdio',
      command: 'node',
      args: [],
      enabled: false,
      timeoutMs: 1000,
      autoApprove: false,
    };
    const cfgB: McpServerConfig = {
      id: 'b',
      transport: 'stdio',
      command: 'node',
      args: [],
      enabled: false,
      timeoutMs: 1000,
      autoApprove: false,
    };
    await bridge.connect(cfgA);
    await bridge.connect(cfgB);
    const connA = bridge.getConnectionByServerId('a');
    const connGhost = bridge.getConnectionByServerId('ghost');
    expect(connA?.serverId).toBe('a');
    expect(connGhost).toBeUndefined();
    const configs = bridge.listConfigs();
    expect(configs.map((c) => c.id).sort()).toEqual(['a', 'b']);
  });
});

// ─── H-3 / ADR-0030：stdio readResource + prompts → SlashCommand ───
describe('H-3：stdio readResource + prompts/get + registerPrompts', () => {
  function makeH3Bridge() {
    return new McpBridge();
  }

  it('readResource（真接 JSON-RPC resources/read）→ 返 {content, mimeType}', async () => {
    const bridge = makeH3Bridge();
    const conn = await bridge.connect(makeConfig('h3-resource'));
    expect(conn.status).toBe('connected');
    const out = await bridge.readResource(conn.serverId, 'mock://greeting');
    expect(out).not.toBeNull();
    expect(out?.content).toContain('Hello from mock MCP stdio server');
    expect(out?.mimeType).toBe('text/plain');
    await bridge.disconnect('h3-resource');
  });

  it('readResource（不存在 URI）→ 抛错', async () => {
    const bridge = makeH3Bridge();
    const conn = await bridge.connect(makeConfig('h3-resource-bad'));
    expect(conn.status).toBe('connected');
    await expect(bridge.readResource(conn.serverId, 'mock://missing')).rejects.toThrow(
      /resource not found/,
    );
    await bridge.disconnect('h3-resource-bad');
  });

  it('McpConnection.prompts 在 connect() 阶段已缓存', async () => {
    const bridge = makeH3Bridge();
    const conn = await bridge.connect(makeConfig('h3-prompt-cache'));
    expect(conn.prompts).toBeDefined();
    const review = conn.prompts?.find((p) => p.name === 'review');
    expect(review?.description).toContain('code review prompt');
    expect(review?.arguments?.length).toBe(2);
    await bridge.disconnect('h3-prompt-cache');
  });

  it('bridge.getPrompt(serverId, name, args) → 渲染 messages', async () => {
    const bridge = makeH3Bridge();
    const conn = await bridge.connect(makeConfig('h3-prompt-get'));
    const result = await bridge.getPrompt(conn.serverId, 'review', {
      path: '/tmp/foo.ts',
      focus: '性能',
    });
    expect(result).not.toBeNull();
    expect(result?.description).toContain('Review');
    expect(result?.messages[0]?.role).toBe('user');
    const msg = result?.messages[0]?.content;
    if (typeof msg === 'object' && msg !== null && 'text' in msg) {
      expect(String(msg.text)).toContain('/tmp/foo.ts');
      expect(String(msg.text)).toContain('性能');
    }
    await bridge.disconnect('h3-prompt-get');
  });

  it('registerPrompts(slashRegistry) → 把 MCP prompts 注册为 SlashCommand + 真渲染', async () => {
    const bridge = makeH3Bridge();
    await bridge.connect(makeConfig('h3-prompts-register'));
    const storedHandlers = new Map<
      string,
      (cmd: unknown, tokens: readonly string[]) => Promise<{ text: string }>
    >();
    const fakeRegistry = {
      registerFromMcpPromptWithHandler: (
        name: string,
        _description: string,
        _args: Array<{ name: string; required: boolean; description: string }>,
        handler: (cmd: unknown, tokens: readonly string[]) => Promise<{ text: string }>,
      ) => {
        storedHandlers.set(name, handler);
      },
    };
    const count = bridge.registerPrompts(fakeRegistry);
    expect(count).toBe(1);
    expect(storedHandlers.size).toBe(1);
    const handler = storedHandlers.get('mcp__mock-h3-prompts-register__review');
    expect(handler).toBeDefined();
    if (!handler) throw new Error('test setup: prompt handler missing');
    const out = await handler({}, ['path=/tmp/bar.ts', 'focus=安全']);
    expect(out.text).toContain('description: Review the code at the given path');
    expect(out.text).toContain('[user]');
    expect(out.text).toContain('/tmp/bar.ts');
    expect(out.text).toContain('安全');
    await bridge.disconnect('h3-prompts-register');
  });
});

// 防止 vitest 报 unused spawn
void spawn;
