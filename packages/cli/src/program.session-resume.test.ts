// §M5-13.3 — `shanhai run --session-id`（同会话续跑）+ CLI 侧 user 消息落库。
//
//   覆盖三件事：
//     1) 传 --session-id 且该 session 已在库里 → 复用它（不新建），并在同一个
//        session 上继续跑；
//     2) 传 --session-id 但库里没有 → 用该 id 新建（id 保持稳定，后续续跑接得上）；
//     3) CLI 路径必须把 user 文本写进 EventStore —— 否则 codeL 桌面端「查看历史」
//        只有输出、看不到用户的输入（§P2-D-fix 的 CLI 侧对齐）。
//
//   本文件不跑真实模型：bootstrapRuntime 被 mock 成一个最小 runtime，
//   只验证 CLI 层的接线（session 选择 / user 落库 / 派发参数）。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionId } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeSession {
  id: SessionId;
  workspaceRoot: string;
}

interface RecordedRun {
  sessionId: string;
  prompt: string;
}

const created: FakeSession[] = [];
const userMessages: Array<{ sessionId: string; text: string }> = [];
const runs: RecordedRun[] = [];
let existingSessions: FakeSession[] = [];

function installRuntimeMock(): void {
  vi.doMock('@shanhai/kernel', async () => {
    const actual = await vi.importActual<typeof import('@shanhai/kernel')>('@shanhai/kernel');
    return {
      ...actual,
      bootstrapRuntime: vi.fn(async () => ({
        toolRegistry: { register: vi.fn() },
        sessionRepo: {
          getById: (id: SessionId) => existingSessions.find((s) => s.id === id) ?? null,
          create: (input: { id: SessionId; workspaceRoot: string }) => {
            created.push({ id: input.id, workspaceRoot: input.workspaceRoot });
          },
        },
        historyService: {
          appendUserMessage: (sessionId: SessionId, text: string) => {
            userMessages.push({ sessionId: String(sessionId), text });
            return 1;
          },
        },
        pool: {
          acquire: vi.fn(),
          subscribe: vi.fn(() => vi.fn()),
        },
        orchestrator: {
          start: vi.fn(async (input: { sessionId: SessionId; history: unknown[] }) => {
            const last = input.history[input.history.length - 1] as
              | { content?: string }
              | undefined;
            runs.push({ sessionId: String(input.sessionId), prompt: last?.content ?? '' });
            return {
              sessionId: input.sessionId,
              runId: 'run-1',
              abort: async () => undefined,
              done: Promise.resolve({ status: 'completed' }),
            };
          }),
        },
        shutdown: vi.fn(async () => undefined),
        onCheckpointRestore: vi.fn(async () => undefined),
      })),
    };
  });
}

async function runCli(argv: string[]): Promise<number> {
  const { run } = await import('./program.ts');
  return run(argv);
}

describe('shanhai run --session-id (§M5-13.3)', () => {
  let tmpDir: string;
  const prevEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'shanhai-cli-session-'));
    created.length = 0;
    userMessages.length = 0;
    runs.length = 0;
    existingSessions = [];
    for (const key of ['SHANHAI_CONFIG_PATH', 'SHANHAI_FORMAT']) {
      prevEnv[key] = process.env[key];
      delete process.env[key];
    }
    process.env['SHANHAI_CONFIG_PATH'] = join(tmpDir, 'config.json');
    installRuntimeMock();
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(tmpDir, { recursive: true, force: true });
    vi.doUnmock('@shanhai/kernel');
    vi.resetModules();
  });

  it('传 --session-id 且 session 已在库里 → 复用它，不新建', async () => {
    existingSessions = [{ id: 'cli-existing' as SessionId, workspaceRoot: process.cwd() }];

    const code = await runCli([
      'run',
      '--workspace',
      process.cwd(),
      '--session-id',
      'cli-existing',
      '继续做下一件事',
    ]);

    expect(code).toBe(0);
    // 没有新建 session
    expect(created).toHaveLength(0);
    // run 落在已有 session 上
    expect(runs[0]?.sessionId).toBe('cli-existing');
  });

  it('传 --session-id 但库里没有 → 用该 id 新建（id 保持稳定）', async () => {
    const code = await runCli([
      'run',
      '--workspace',
      process.cwd(),
      '--session-id',
      'cli-fresh',
      '第一件事',
    ]);

    expect(code).toBe(0);
    expect(created).toHaveLength(1);
    expect(created[0]?.id).toBe('cli-fresh');
    expect(runs[0]?.sessionId).toBe('cli-fresh');
  });

  it('不传 --session-id → 新建一个 cli- 前缀的 session', async () => {
    const code = await runCli(['run', '--workspace', process.cwd(), '随便做点事']);

    expect(code).toBe(0);
    expect(created).toHaveLength(1);
    expect(created[0]?.id).toMatch(/^cli-/);
  });

  it('CLI 把 user 输入写进 EventStore（历史回放能看到用户输入）', async () => {
    const code = await runCli(['run', '--workspace', process.cwd(), '把分析结果写进根目录']);

    expect(code).toBe(0);
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]?.text).toBe('把分析结果写进根目录');
    expect(userMessages[0]?.sessionId).toBe(runs[0]?.sessionId);
  });

  it('续跑时 user 消息落在同一个 session 上', async () => {
    existingSessions = [{ id: 'cli-existing' as SessionId, workspaceRoot: process.cwd() }];

    await runCli([
      'run',
      '--workspace',
      process.cwd(),
      '--session-id',
      'cli-existing',
      '接着上一轮继续',
    ]);

    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]?.sessionId).toBe('cli-existing');
  });

  it('session 绑定的工作区与本次不一致 → 报错 E_SESSION_WORKSPACE_MISMATCH', async () => {
    existingSessions = [{ id: 'cli-other' as SessionId, workspaceRoot: 'D:/somewhere/else' }];

    const code = await runCli([
      'run',
      '--workspace',
      process.cwd(),
      '--session-id',
      'cli-other',
      '换个目录继续',
    ]);

    expect(code).toBe(2);
    expect(runs).toHaveLength(0);
  });
});
