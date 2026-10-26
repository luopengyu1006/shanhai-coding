import { describe, expect, it } from 'vitest';
import { EXIT, findCommand, normalizeFormat, parse, run } from './index.ts';
import { formatText, resolveMcpPromptPrefix } from './program.ts';

describe('shanhai CLI program', () => {
  it('parses global flags and positional command', () => {
    const parsed = parse(['--format', 'json', '--cwd', '/tmp', 'doctor', '--dry-run']);
    expect(parsed.name).toBe('doctor');
    expect(parsed.globals.format).toBe('json');
    expect(parsed.globals.cwd).toBe('/tmp');
    expect(parsed.flags['--dry-run']).toBe(true);
  });

  it('parses --flag=value form', () => {
    const parsed = parse(['--format=ndjson', 'version']);
    expect(parsed.name).toBe('version');
    expect(parsed.globals.format).toBe('ndjson');
  });

  it('parses short boolean flags', () => {
    const parsed = parse(['-v', 'help']);
    expect(parsed.name).toBe('help');
    expect(parsed.globals.verbose).toBe(true);
  });

  it('treats no positional as help', () => {
    const parsed = parse([]);
    expect(parsed.name).toBe('help');
  });

  it('findCommand returns null for unknown commands', () => {
    expect(findCommand('does-not-exist')).toBeNull();
  });

  it('run returns 0 for help command', async () => {
    expect(await run(['help'])).toBe(0);
  });

  it('run returns 0 for version command', async () => {
    expect(await run(['version'])).toBe(0);
  });

  it('run returns 0 or 11 for doctor command (rg/git 在 PATH 缺时返 11)', async () => {
    // 与 doctor.test.ts:62 一致：dryRun=true 但 spawn 类探测（rg / git）在 PATH 缺时
    // 仍按 §17.2 / ADR-0031 返 ENV_HEALTH=11；这是 CLI 行为契约，测试只断言合法集合。
    expect([0, EXIT.ENV_HEALTH]).toContain(await run(['doctor', '--dry-run']));
  });

  it('run returns USAGE_ERROR (2) for unknown command', async () => {
    // I-1: 旧实现返 1（任务失败），新实现按 SPEC §17.2 返 2（参数错误）。
    expect(await run(['not-a-real-command'])).toBe(EXIT.USAGE_ERROR);
  });

  // ─── bug-1 回归：--format json 真正传到 emit（不再只读 env） ───
  it('--format json makes run() emit pretty JSON', async () => {
    // 捕获 stdout：Vitest 默认会替换 stdout；我们用 spy
    const writes: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
      writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
      return true;
    }) as typeof process.stdout.write;
    try {
      const code = await run(['--format', 'json', 'version']);
      expect(code).toBe(0);
      const joined = writes.join('');
      // JSON formatter 输出 2-space indented JSON；text formatter 输出 "shanhai X.X.X ..."
      expect(joined).toContain('"version"');
      expect(joined).toContain('\n  "version"'); // 缩进证明走的是 json 而非 text
      expect(joined).toContain('"missionProtocol": 1');
      expect(joined).toContain('"missionResultSchema": "1"');
    } finally {
      process.stdout.write = origWrite;
      delete process.env['SHANHAI_FORMAT'];
    }
  });

  it('--format=ndjson makes run() emit single-line JSON', async () => {
    const writes: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
      writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
      return true;
    }) as typeof process.stdout.write;
    try {
      const code = await run(['--format=ndjson', 'help']);
      expect(code).toBe(0);
      const joined = writes.join('');
      // ndjson：单行 JSON（无 2-space 缩进）
      expect(joined).toMatch(/^\{.*\}\n?$/m);
    } finally {
      process.stdout.write = origWrite;
      delete process.env['SHANHAI_FORMAT'];
    }
  });

  // ─── bug-2 回归：formatText 不再用 'version' in obj 一刀切 ───
  describe('formatText strict guards (bug-2)', () => {
    it('routes version command payload to version formatter', () => {
      const out = formatText({
        version: '0.0.0',
        node: '22.0.0',
        platform: 'win32',
      });
      expect(out).toMatch(/^shanhai 0\.0\.0 \(node 22\.0\.0, win32\)$/);
    });

    it('routes help command payload to command list', () => {
      const out = formatText({
        program: 'shanhai',
        version: '0.0.0',
        commands: [{ name: 'version', description: '...' }],
      });
      expect(out).toContain('shanhai — 可用命令');
      expect(out).toContain('version');
    });

    it('routes doctor report to doctor formatter', () => {
      const out = formatText({
        dryRun: true,
        checks: [{ name: 'node-version', ok: true, detail: '22.0.0' }],
        summary: { total: 1, ok: 1, failed: 0 },
      });
      expect(out).toContain('shanhai doctor (dry-run)');
      expect(out).toContain('[OK  ] node-version');
    });

    // bug-2 核心：含 version 字段但不是 version command 时，不应被误派
    it('does NOT misroute mcp list payload (has version:1) to version formatter', () => {
      const out = formatText({
        command: 'mcp list',
        configPath: '~/.shanhai/mcp.json',
        version: 1, // MCP_CONFIG_VERSION
        count: 0,
        servers: [],
      });
      // 兜底走 JSON.stringify，不能含 version formatter 的格式
      expect(out).not.toMatch(/^shanhai 1 \(node/);
      expect(out).toContain('mcp list');
      expect(out).toContain('"version":1');
    });

    it('does NOT misroute mcp add payload to version formatter', () => {
      const out = formatText({
        command: 'mcp add',
        added: {
          serverId: 'x',
          transport: 'stdio',
          command: 'foo',
          args: [],
          url: '(none)',
          headerCount: 0,
          envCount: 0,
          enabled: true,
          timeoutMs: 30000,
          autoApprove: false,
          toolAllowCount: 0,
          toolDenyCount: 0,
          hasPermissionOverride: false,
        },
      });
      expect(out).not.toMatch(/^shanhai 1 /);
      expect(out).toContain('mcp add');
    });
  });

  // ─── I-1 / ADR-0031：normalizeFormat alias ───
  describe('normalizeFormat (I-1)', () => {
    it('rich → text', () => {
      expect(normalizeFormat('rich')).toBe('text');
    });

    it('plain → text', () => {
      expect(normalizeFormat('plain')).toBe('text');
    });

    it('jsonl → ndjson', () => {
      expect(normalizeFormat('jsonl')).toBe('ndjson');
    });

    it('CLI 内名 (text/json/ndjson/yaml) 原样保留', () => {
      expect(normalizeFormat('text')).toBe('text');
      expect(normalizeFormat('json')).toBe('json');
      expect(normalizeFormat('ndjson')).toBe('ndjson');
      expect(normalizeFormat('yaml')).toBe('yaml');
    });

    it('大小写不敏感', () => {
      expect(normalizeFormat('JSONL')).toBe('ndjson');
      expect(normalizeFormat('Rich')).toBe('text');
    });

    it('未知值原样返回（emit 兜底走 text）', () => {
      expect(normalizeFormat('xml')).toBe('xml');
    });
  });

  // ─── I-1 / ADR-0031：parse 走 SPEC §17.2 命名 ───
  describe('parse format aliases (I-1)', () => {
    it('--format=jsonl alias to ndjson', () => {
      const parsed = parse(['--format=jsonl', 'version']);
      expect(parsed.globals.format).toBe('ndjson');
    });

    it('--format rich alias to text', () => {
      const parsed = parse(['--format', 'rich', 'help']);
      expect(parsed.globals.format).toBe('text');
    });

    it('--format plain alias to text', () => {
      const parsed = parse(['--format', 'plain', 'version']);
      expect(parsed.globals.format).toBe('text');
    });
  });

  // ─── I-1 / ADR-0031：退出码表 ───
  describe('EXIT constants (I-1)', () => {
    it('SPEC §17.2 退出码表对齐', () => {
      expect(EXIT.SUCCESS).toBe(0);
      expect(EXIT.TASK_FAILED).toBe(1);
      expect(EXIT.USAGE_ERROR).toBe(2);
      expect(EXIT.PERMISSION_DENIED).toBe(3);
      expect(EXIT.BUDGET_EXCEEDED).toBe(4);
      expect(EXIT.INTERRUPTED).toBe(5);
      expect(EXIT.CONFIG_ERROR).toBe(10);
      expect(EXIT.ENV_HEALTH).toBe(11);
    });
  });

  // ─── I-1 / ADR-0031：run() 返回码 ───
  describe('run() exit codes (I-1)', () => {
    // 只断言退出码本身；stderr 内容不依赖（vitest 默认吞 stderr，靠 console.error 拦截）。
    it('unknown command 返 USAGE_ERROR (2)', async () => {
      const code = await run(['does-not-exist']);
      expect(code).toBe(EXIT.USAGE_ERROR);
    });

    it('run without prompt 返 USAGE_ERROR (2)', async () => {
      const code = await run(['run']);
      expect(code).toBe(EXIT.USAGE_ERROR);
    });

    it('run --resume not implemented 返 USAGE_ERROR (2)', async () => {
      const code = await run(['run', '--resume', 'x', 'hi']);
      expect(code).toBe(EXIT.USAGE_ERROR);
    });

    it('mcp add 缺 --id 返 USAGE_ERROR (2)', async () => {
      const code = await run(['mcp', 'add', '--transport', 'stdio', '--command', 'foo']);
      expect(code).toBe(EXIT.USAGE_ERROR);
    });

    it('config use 缺 profile 名 返 USAGE_ERROR (2)', async () => {
      const code = await run(['config', 'use']);
      expect(code).toBe(EXIT.USAGE_ERROR);
    });

    it('config show 不存在的 profile 返 CONFIG_ERROR (10)', async () => {
      // 先创建一个 tmp config + 默认 profile，然后 show 不存在的
      const tmpDir = `${process.cwd()}/.shanhai-cfg-test-${Date.now()}`;
      const orig = process.env['SHANHAI_CONFIG_PATH'];
      process.env['SHANHAI_CONFIG_PATH'] = `${tmpDir}/config.json`;
      try {
        const code = await run(['config', 'show', '--profile', 'does-not-exist']);
        expect(code).toBe(EXIT.CONFIG_ERROR);
      } finally {
        if (orig === undefined) delete process.env['SHANHAI_CONFIG_PATH'];
        else process.env['SHANHAI_CONFIG_PATH'] = orig;
        delete process.env['SHANHAI_FORMAT'];
      }
    });

    it('run --format=jsonl 真正走 ndjson (E2E 含 alias)', async () => {
      const writes: string[] = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array): boolean => {
        writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
        return true;
      }) as typeof process.stdout.write;
      try {
        const code = await run(['--format=jsonl', 'version']);
        expect(code).toBe(EXIT.SUCCESS);
        const joined = writes.join('');
        // jsonl alias → ndjson → 单行 JSON
        expect(joined).toMatch(/^\{.*\}\n?$/m);
      } finally {
        process.stdout.write = origWrite;
        delete process.env['SHANHAI_FORMAT'];
      }
    });
  });

  // ─── §44 M5-13 余项命令 ───
  describe('status command (M5-13 / §44)', () => {
    it('status 命令存在且可执行', async () => {
      const code = await run(['status']);
      expect(code).toBe(0);
    });

    it('status 输出含 command / dataDir / dbPath / dbExists / profile / provider / secretCount / indexChunkCount / indexBackend', async () => {
      const writes: string[] = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array): boolean => {
        writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
        return true;
      }) as typeof process.stdout.write;
      try {
        await run(['--format', 'json', 'status']);
        const joined = writes.join('');
        const parsed = JSON.parse(joined);
        expect(parsed.command).toBe('status');
        expect(typeof parsed.dataDir).toBe('string');
        expect(typeof parsed.dbPath).toBe('string');
        expect(typeof parsed.dbExists).toBe('boolean');
        expect(parsed.profile).toHaveProperty('active');
        expect(parsed.provider).toHaveProperty('source');
        expect(typeof parsed.secretCount).toBe('number');
        expect(typeof parsed.indexChunkCount).toBe('number');
        expect(typeof parsed.indexBackend).toBe('string');
      } finally {
        process.stdout.write = origWrite;
        delete process.env['SHANHAI_FORMAT'];
      }
    });
  });

  describe('secret command (M5-13 / §11.6 / §44)', () => {
    it('secret list 返回 entries 数组', async () => {
      const writes: string[] = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array): boolean => {
        writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
        return true;
      }) as typeof process.stdout.write;
      try {
        const code = await run(['--format', 'json', 'secret', 'list']);
        expect(code).toBe(0);
        const parsed = JSON.parse(writes.join(''));
        expect(parsed.command).toBe('secret list');
        expect(Array.isArray(parsed.secrets)).toBe(true);
        expect(typeof parsed.count).toBe('number');
      } finally {
        process.stdout.write = origWrite;
        delete process.env['SHANHAI_FORMAT'];
      }
    });

    it('secret set 缺 key → USAGE_ERROR', async () => {
      const code = await run(['secret', 'set']);
      expect(code).toBe(EXIT.USAGE_ERROR);
    });

    it('secret set 缺 --value → USAGE_ERROR', async () => {
      const code = await run(['secret', 'set', 'OPENAI_API_KEY']);
      expect(code).toBe(EXIT.USAGE_ERROR);
    });

    it('secret set 含 --value → SUCCESS', async () => {
      const writes: string[] = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array): boolean => {
        writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
        return true;
      }) as typeof process.stdout.write;
      try {
        const code = await run([
          '--format',
          'json',
          'secret',
          'set',
          'OPENAI_API_KEY',
          '--value',
          'sk-test-12345',
        ]);
        expect(code).toBe(0);
        const parsed = JSON.parse(writes.join(''));
        expect(parsed.command).toBe('secret set');
        expect(parsed.key).toBe('OPENAI_API_KEY');
        expect(parsed.scope).toBe('global');
        expect(parsed.status).toBe('stored');
      } finally {
        process.stdout.write = origWrite;
        delete process.env['SHANHAI_FORMAT'];
      }
    });

    it('secret set --scope=project 生效', async () => {
      const code = await run([
        '--format',
        'json',
        'secret',
        'set',
        'TEST_KEY',
        '--value',
        'v',
        '--scope',
        'project',
      ]);
      expect(code).toBe(0);
    });

    it('secret set --scope=invalid → USAGE_ERROR', async () => {
      const code = await run(['secret', 'set', 'KEY', '--value', 'v', '--scope', 'invalid']);
      expect(code).toBe(EXIT.USAGE_ERROR);
    });

    it('secret delete 缺 key → USAGE_ERROR', async () => {
      const code = await run(['secret', 'delete']);
      expect(code).toBe(EXIT.USAGE_ERROR);
    });

    it('secret delete 含 key → SUCCESS', async () => {
      const code = await run(['secret', 'delete', 'TEST_KEY']);
      expect(code).toBe(0);
    });

    it('secret 不支持的子命令 → partial status', async () => {
      const code = await run(['secret', 'unknown']);
      expect(code).toBe(0);
    });
  });

  describe('memory command (M5-13 / §7.8 / §44)', () => {
    it('memory list 返 0 + entries 数组（CLI 骨架）', async () => {
      const writes: string[] = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array): boolean => {
        writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
        return true;
      }) as typeof process.stdout.write;
      try {
        const code = await run(['--format', 'json', 'memory', 'list']);
        expect(code).toBe(0);
        const parsed = JSON.parse(writes.join(''));
        expect(parsed.command).toBe('memory list');
        expect(Array.isArray(parsed.entries)).toBe(true);
      } finally {
        process.stdout.write = origWrite;
        delete process.env['SHANHAI_FORMAT'];
      }
    });

    it('memory add 缺 --content → USAGE_ERROR', async () => {
      const code = await run(['memory', 'add']);
      expect(code).toBe(EXIT.USAGE_ERROR);
    });

    it('memory add 含 OpenAI key → PERMISSION_DENIED (§11.6 守门 4)', async () => {
      const code = await run([
        '--format',
        'json',
        'memory',
        'add',
        '--kind',
        'user_preference',
        '--content',
        'my key is sk-abcdefghij1234567890ABCDEF',
      ]);
      expect(code).toBe(EXIT.PERMISSION_DENIED);
    });

    it('memory add 普通内容 → SUCCESS (queued 状态)', async () => {
      const writes: string[] = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array): boolean => {
        writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
        return true;
      }) as typeof process.stdout.write;
      try {
        const code = await run([
          '--format',
          'json',
          'memory',
          'add',
          '--kind',
          'user_preference',
          '--content',
          'always use tabs',
        ]);
        expect(code).toBe(0);
        const parsed = JSON.parse(writes.join(''));
        expect(parsed.command).toBe('memory add');
        expect(parsed.kind).toBe('user_preference');
        expect(parsed.status).toBe('queued');
      } finally {
        process.stdout.write = origWrite;
        delete process.env['SHANHAI_FORMAT'];
      }
    });

    it('memory remove 缺 id → USAGE_ERROR', async () => {
      const code = await run(['memory', 'remove']);
      expect(code).toBe(EXIT.USAGE_ERROR);
    });

    it('memory remove 含 id → SUCCESS', async () => {
      const code = await run(['memory', 'remove', 'mem_test123']);
      expect(code).toBe(0);
    });
  });

  describe('checkpoint command (M5-13 / §11.5 / §44)', () => {
    it('checkpoint list 返 SUCCESS（无 checkpoint dir）', async () => {
      const writes: string[] = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array): boolean => {
        writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
        return true;
      }) as typeof process.stdout.write;
      try {
        const code = await run(['--format', 'json', 'checkpoint', 'list']);
        expect(code).toBe(0);
        const parsed = JSON.parse(writes.join(''));
        expect(parsed.command).toBe('checkpoint list');
        expect(typeof parsed.workspace).toBe('string');
        expect(typeof parsed.wsHash).toBe('string');
        expect(parsed.wsHash.length).toBe(16);
        expect(parsed.exists).toBe(false);
        expect(Array.isArray(parsed.entries)).toBe(true);
      } finally {
        process.stdout.write = origWrite;
        delete process.env['SHANHAI_FORMAT'];
      }
    });

    it('checkpoint diff → delegated status', async () => {
      const writes: string[] = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array): boolean => {
        writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
        return true;
      }) as typeof process.stdout.write;
      try {
        const code = await run(['--format', 'json', 'checkpoint', 'diff', 'ckp_a']);
        expect(code).toBe(0);
        const parsed = JSON.parse(writes.join(''));
        expect(parsed.command).toBe('checkpoint diff');
        expect(parsed.status).toBe('delegated');
      } finally {
        process.stdout.write = origWrite;
        delete process.env['SHANHAI_FORMAT'];
      }
    });

    it('checkpoint restore → delegated status', async () => {
      const writes: string[] = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array): boolean => {
        writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
        return true;
      }) as typeof process.stdout.write;
      try {
        const code = await run(['--format', 'json', 'checkpoint', 'restore', 'ckp_a']);
        expect(code).toBe(0);
        const parsed = JSON.parse(writes.join(''));
        expect(parsed.command).toBe('checkpoint restore');
        expect(parsed.status).toBe('delegated');
      } finally {
        process.stdout.write = origWrite;
        delete process.env['SHANHAI_FORMAT'];
      }
    });
  });

  // ─── §45 M5-22：index 命令（build/status/clear）──
  describe('index command (M5-22 / §8.4 / §45)', () => {
    it('index 不带子命令 → partial status', async () => {
      const code = await run(['index']);
      expect(code).toBe(0);
    });

    it('index status 复用 runStatus（不走 runtime）', async () => {
      const writes: string[] = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array): boolean => {
        writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
        return true;
      }) as typeof process.stdout.write;
      try {
        const code = await run(['--format', 'json', 'index', 'status']);
        expect(code).toBe(0);
        const parsed = JSON.parse(writes.join(''));
        expect(parsed.command).toBe('index status');
        expect(parsed.status).toHaveProperty('command', 'status');
      } finally {
        process.stdout.write = origWrite;
        delete process.env['SHANHAI_FORMAT'];
      }
    });

    it('index clear 缺 db → noop status（不抛错）', async () => {
      const writes: string[] = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array): boolean => {
        writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
        return true;
      }) as typeof process.stdout.write;
      // 用不存在的 data dir
      const origDataDir = process.env['SHANHAI_DATA_DIR'];
      process.env['SHANHAI_DATA_DIR'] = `/tmp/shanhai-no-such-${Date.now()}`;
      try {
        const code = await run(['--format', 'json', 'index', 'clear']);
        expect(code).toBe(0);
        const parsed = JSON.parse(writes.join(''));
        expect(parsed.command).toBe('index clear');
        expect(parsed.status).toBe('noop');
      } finally {
        process.stdout.write = origWrite;
        if (origDataDir === undefined) delete process.env['SHANHAI_DATA_DIR'];
        else process.env['SHANHAI_DATA_DIR'] = origDataDir;
        delete process.env['SHANHAI_FORMAT'];
      }
    });
  });

  // ─── §44 I-1：SIGINT 优雅中断 ───
  describe('I-1 SIGINT graceful handling', () => {
    it('setInterruptRequested / wasInterruptRequested / clearInterruptRequested 闭环', async () => {
      const { setInterruptRequested, wasInterruptRequested, clearInterruptRequested } =
        await import('./index.ts');
      clearInterruptRequested();
      expect(wasInterruptRequested()).toBe(false);
      setInterruptRequested();
      expect(wasInterruptRequested()).toBe(true);
      clearInterruptRequested();
      expect(wasInterruptRequested()).toBe(false);
    });

    it('getCurrentInFlightAbort 默认 null', async () => {
      const { getCurrentInFlightAbort, clearCurrentInFlightAbort } = await import('./index.ts');
      clearCurrentInFlightAbort();
      expect(getCurrentInFlightAbort()).toBeNull();
    });

    it('EXIT.INTERRUPTED === 5', () => {
      expect(EXIT.INTERRUPTED).toBe(5);
    });
  });
});

// v1.80 / ADR-0072：§9.5 规则 6 —— CLI `/mcp__<server>__<promptName>` 前缀解析
describe('resolveMcpPromptPrefix', () => {
  const cfg = { servers: [{ id: 'mock-server' }] };

  function makeBridge(opts: {
    prompts?: Array<{
      name: string;
      description?: string;
      arguments?: Array<{ name: string; required?: boolean; description?: string }>;
    }>;
    rendered?: { description?: string; messages: Array<{ role: string; content: unknown }> } | null;
    calls?: Array<Record<string, unknown>>;
  }) {
    return {
      async listPrompts(): Promise<
        Array<{
          name: string;
          description?: string;
          arguments?: Array<{ name: string; required?: boolean; description?: string }>;
        }>
      > {
        return opts.prompts ?? [];
      },
      async getPrompt(
        _serverId: string,
        _name: string,
        args: Record<string, unknown>,
      ): Promise<{
        description?: string;
        messages: Array<{ role: string; content: unknown }>;
      } | null> {
        opts.calls?.push(args);
        return opts.rendered ?? null;
      },
    };
  }

  it('非 MCP 前缀 → null（caller 原样使用 prompt）', async () => {
    const bridge = makeBridge({});
    expect(await resolveMcpPromptPrefix('fix the bug', bridge, cfg)).toBeNull();
    expect(await resolveMcpPromptPrefix('/help', bridge, cfg)).toBeNull();
  });

  it('server 未配置 → not_found（§0.4 不静默）', async () => {
    const bridge = makeBridge({});
    expect(await resolveMcpPromptPrefix('/mcp__unknown__x', bridge, cfg)).toEqual({
      kind: 'not_found',
      serverId: 'unknown',
      promptName: 'x',
    });
  });

  it('prompt 不存在（getPrompt 返 null）→ not_found', async () => {
    const bridge = makeBridge({ rendered: null });
    expect(await resolveMcpPromptPrefix('mcp__mock-server__missing', bridge, cfg)).toEqual({
      kind: 'not_found',
      serverId: 'mock-server',
      promptName: 'missing',
    });
  });

  it('命中 + 渲染 messages → resolved（含 description 前缀）', async () => {
    const bridge = makeBridge({
      prompts: [{ name: 'review', arguments: [{ name: 'path', required: true }] }],
      rendered: {
        description: 'review a file',
        messages: [{ role: 'user', content: { text: 'review path=src/a.ts' } }],
      },
    });
    const r = await resolveMcpPromptPrefix('/mcp__mock-server__review path=src/a.ts', bridge, cfg);
    expect(r?.kind).toBe('resolved');
    if (r?.kind !== 'resolved') throw new Error('expected resolved');
    expect(r.text).toContain('description: review a file');
    expect(r.text).toContain('[user] review path=src/a.ts');
    expect(r.serverId).toBe('mock-server');
    expect(r.promptName).toBe('review');
  });

  it('argv key=value：只收集声明参数并透传给 getPrompt', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const bridge = makeBridge({
      prompts: [
        { name: 'review', arguments: [{ name: 'path', required: true }, { name: 'focus' }] },
      ],
      rendered: { messages: [{ role: 'user', content: { text: 'ok' } }] },
      calls,
    });
    await resolveMcpPromptPrefix(
      '/mcp__mock-server__review path=a.ts unknown=zzz focus=perf',
      bridge,
      cfg,
    );
    expect(calls[0]).toEqual({ path: 'a.ts', focus: 'perf' });
  });

  it('无 description → 不加前缀', async () => {
    const bridge = makeBridge({
      rendered: { messages: [{ role: 'user', content: { text: 'hi' } }] },
    });
    const r = await resolveMcpPromptPrefix('/mcp__mock-server__x', bridge, cfg);
    expect(r?.kind).toBe('resolved');
    if (r?.kind !== 'resolved') throw new Error('expected resolved');
    expect(r.text).toBe('[user] hi');
  });
});
