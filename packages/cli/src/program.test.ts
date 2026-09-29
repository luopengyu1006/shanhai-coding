import { describe, expect, it } from 'vitest';
import { EXIT, findCommand, normalizeFormat, parse, run } from './index.ts';
import { formatText } from './program.ts';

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

  it('run returns 0 for doctor command', async () => {
    expect(await run(['doctor', '--dry-run'])).toBe(0);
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
});
