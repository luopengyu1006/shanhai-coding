// SPEC §9.5 / §19 M4-04 / ADR-0062 — mcp-config 持久化单元测试
//
//   覆盖：
//     1) CLI 兼容 API（环境变量 / ~/.shanhai/mcp.json）— 旧行为不变
//     2) 显式 dataDir API（desktop / IPC 调用）— 新加
//     3) CRUD 辅助：upsertServer / removeServer / findServer
//     4) buildServerConfig 字段裁剪
//     5) JSON 反序列化降级（损坏 / 字段缺失 → 兜底默认）

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildServerConfig,
  defaultMcpConfig,
  findServer,
  loadMcpConfig,
  loadMcpConfigAt,
  MCP_CONFIG_VERSION,
  removeServer,
  resolveMcpConfigPath,
  saveMcpConfig,
  saveMcpConfigAt,
  upsertServer,
} from './mcp-config.ts';

let dataDir: string;
let prevEnv: string | undefined;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'shanhai-mcp-config-'));
  prevEnv = process.env['SHANHAI_MCP_CONFIG_PATH'];
  delete process.env['SHANHAI_MCP_CONFIG_PATH'];
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  if (prevEnv === undefined) delete process.env['SHANHAI_MCP_CONFIG_PATH'];
  else process.env['SHANHAI_MCP_CONFIG_PATH'] = prevEnv;
});

describe('§19 M4-04 / ADR-0062 — mcp-config 持久化', () => {
  it('defaultMcpConfig → version=1, servers=[]', () => {
    const cfg = defaultMcpConfig();
    expect(cfg.version).toBe(MCP_CONFIG_VERSION);
    expect(cfg.servers).toEqual([]);
  });

  it('resolveMcpConfigPath(dataDir) → <dataDir>/mcp.json', () => {
    expect(resolveMcpConfigPath('/tmp/x')).toBe(join('/tmp/x', 'mcp.json'));
  });

  it('loadMcpConfigAt(empty dir) → default config（无文件兜底）', () => {
    const cfg = loadMcpConfigAt(dataDir);
    expect(cfg).toEqual(defaultMcpConfig());
  });

  it('saveMcpConfigAt + loadMcpConfigAt 往返一致', () => {
    const input = upsertServer(defaultMcpConfig(), {
      id: 'fs',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
      enabled: true,
      timeoutMs: 30_000,
      autoApprove: false,
    });
    saveMcpConfigAt(dataDir, input);
    const loaded = loadMcpConfigAt(dataDir);
    expect(loaded.servers).toHaveLength(1);
    expect(loaded.servers[0]?.id).toBe('fs');
    expect(loaded.servers[0]?.command).toBe('npx');
  });

  it('saveMcpConfigAt 落盘文件 <dataDir>/mcp.json 含 version 顶层字段', () => {
    saveMcpConfigAt(dataDir, defaultMcpConfig());
    const raw = JSON.parse(readFileSync(join(dataDir, 'mcp.json'), 'utf-8')) as {
      version: number;
      servers: unknown[];
    };
    expect(raw.version).toBe(MCP_CONFIG_VERSION);
    expect(raw.servers).toEqual([]);
  });

  it('CLI 兼容：saveMcpConfig + loadMcpConfig 通过环境变量 SHANHAI_MCP_CONFIG_PATH', () => {
    const path = join(dataDir, 'legacy.json');
    process.env['SHANHAI_MCP_CONFIG_PATH'] = path;
    saveMcpConfig(
      upsertServer(defaultMcpConfig(), {
        id: 'legacy',
        transport: 'stdio',
        command: 'echo',
        args: ['hello'],
        enabled: true,
        timeoutMs: 5000,
        autoApprove: true,
      }),
    );
    const loaded = loadMcpConfig();
    expect(loaded.servers[0]?.id).toBe('legacy');
    expect(loaded.servers[0]?.autoApprove).toBe(true);
  });

  it('损坏 JSON → loadMcpConfigAt 兜底 default（§0.4 不抛错）', () => {
    writeFileSync(join(dataDir, 'mcp.json'), '{not valid json', 'utf-8');
    const cfg = loadMcpConfigAt(dataDir);
    expect(cfg).toEqual(defaultMcpConfig());
  });

  it('字段缺失 → normalize 字段缺省（enabled default true / timeoutMs default 30000 / autoApprove default false）', () => {
    writeFileSync(
      join(dataDir, 'mcp.json'),
      JSON.stringify({
        version: 1,
        servers: [{ id: 'minimal', transport: 'stdio', command: 'echo' }],
      }),
      'utf-8',
    );
    const cfg = loadMcpConfigAt(dataDir);
    expect(cfg.servers[0]?.enabled).toBe(true);
    expect(cfg.servers[0]?.timeoutMs).toBe(30_000);
    expect(cfg.servers[0]?.autoApprove).toBe(false);
  });

  it('transport=stdio 但缺 command → 整条 server 被 normalize 丢弃（不污染 servers）', () => {
    writeFileSync(
      join(dataDir, 'mcp.json'),
      JSON.stringify({
        version: 1,
        servers: [
          { id: 'broken-stdio', transport: 'stdio' },
          {
            id: 'good',
            transport: 'stdio',
            command: 'echo',
            args: [],
            enabled: true,
            timeoutMs: 5000,
            autoApprove: false,
          },
        ],
      }),
      'utf-8',
    );
    const cfg = loadMcpConfigAt(dataDir);
    expect(cfg.servers).toHaveLength(1);
    expect(cfg.servers[0]?.id).toBe('good');
  });

  it('upsertServer：不存在 → append；存在 → in-place 替换', () => {
    const a = upsertServer(defaultMcpConfig(), {
      id: 'a',
      transport: 'stdio',
      command: 'echo',
      enabled: true,
      timeoutMs: 5000,
      autoApprove: false,
    });
    const ab = upsertServer(a, {
      id: 'b',
      transport: 'stdio',
      command: 'cat',
      enabled: true,
      timeoutMs: 5000,
      autoApprove: false,
    });
    expect(ab.servers).toHaveLength(2);
    const aUpdate = upsertServer(ab, {
      id: 'a',
      transport: 'stdio',
      command: 'echo',
      enabled: false,
      timeoutMs: 10_000,
      autoApprove: false,
    });
    expect(aUpdate.servers).toHaveLength(2);
    expect(findServer(aUpdate, 'a')?.enabled).toBe(false);
    expect(findServer(aUpdate, 'a')?.timeoutMs).toBe(10_000);
  });

  it('removeServer：不存在的 id → servers 不变', () => {
    const cfg = upsertServer(defaultMcpConfig(), {
      id: 'a',
      transport: 'stdio',
      command: 'echo',
      enabled: true,
      timeoutMs: 5000,
      autoApprove: false,
    });
    const next = removeServer(cfg, 'ghost');
    expect(next.servers).toHaveLength(1);
  });

  it('buildServerConfig：空 env / args / headers / allowlist 不写入（避免噪音）', () => {
    const s = buildServerConfig({
      id: 'min',
      command: 'echo',
      args: [],
      env: {},
      enabled: true,
      timeoutMs: 5000,
      autoApprove: false,
    });
    expect(s.env).toBeUndefined();
    expect(s.args).toBeUndefined();
    expect(s.toolAllowlist).toBeUndefined();
  });

  it('buildServerConfig：transport 缺省 → stdio', () => {
    const s = buildServerConfig({
      id: 'min',
      command: 'echo',
      args: [],
      enabled: true,
      timeoutMs: 5000,
      autoApprove: false,
    });
    expect(s.transport).toBe('stdio');
  });

  it('buildServerConfig：sse / streamable_http 必须带 url（否则返回对象不写 command）', () => {
    const s = buildServerConfig({
      id: 'http',
      command: '',
      args: [],
      enabled: true,
      timeoutMs: 5000,
      autoApprove: false,
      transport: 'streamable_http',
      url: 'https://example.com/mcp',
    });
    expect(s.transport).toBe('streamable_http');
    expect(s.url).toBe('https://example.com/mcp');
    expect(s.command).toBeUndefined();
  });
});
