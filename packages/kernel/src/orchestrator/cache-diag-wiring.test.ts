// §Cache-diag / P4：诊断插桩的**端到端接线**测试。
//   验证：orchestrator 跑一轮 LLM 后，<dataDir>/cache-diag.log 里真的落了一行，
//        且该行含各 system 段 hash + tools hash + 与上一轮相比的 changed。
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asProjectKeyId, asProviderId, asSessionId } from '@shanhai/contracts';
import { MockProvider } from '@shanhai/providers';
import { closeDb, EventStore, openDb, runMigrations, SessionRepository } from '@shanhai/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeNoopSnapshot, ToolPipeline } from './../tools/tool-pipeline.ts';
import { Orchestrator } from './orchestrator.ts';

describe('Orchestrator cache-diag 接线 (§Cache-diag / P4)', () => {
  let db: ReturnType<typeof openDb>;
  let sessionId: ReturnType<typeof asSessionId>;
  let tmpDir: string;
  let logFile: string;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    const sessionRepo = new SessionRepository(db);
    sessionId = asSessionId('s_cachediag');
    sessionRepo.create({
      id: sessionId,
      workspaceRoot: '/tmp',
      projectKey: asProjectKeyId('p'),
      profileId: asProviderId('default'),
      budget: {
        maxTokensPerRun: null,
        maxCostUsdPerRun: null,
        maxTokensPerSession: null,
        maxCostUsdPerSession: null,
        maxToolCallsPerRun: null,
        maxWallClockMsPerRun: null,
        onExceed: 'warn',
      },
    });
    tmpDir = mkdtempSync(join(tmpdir(), 'shanhai-cachediag-'));
    logFile = join(tmpDir, 'cache-diag.log');
    process.env['SHANHAI_CACHE_DIAG_FILE'] = logFile;
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    rmSync(tmpDir, { recursive: true, force: true });
    closeDb(db);
  });

  it('一轮 LLM 后落一行诊断（含段 hash / tools hash / changed）', async () => {
    const p = new MockProvider({
      scenario: {
        id: 'diag',
        steps: [
          {
            kind: 'text',
            text: 'ok',
            usage: { promptTokens: 12_000, completionTokens: 5, cachedPromptTokens: 180 },
          },
        ],
      },
    });
    const store = new EventStore(db);
    const pipeline = new ToolPipeline({
      authorize: { authorize: async () => ({ allowed: true }) },
      snapshot: makeNoopSnapshot(),
    });
    const o = new Orchestrator({
      eventStore: store,
      tools: new Map(),
      pipeline,
      snapshot: makeNoopSnapshot(),
      chat: (req) => p.chatStream(req),
      now: () => '2026-11-03T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
    });
    const handle = await o.start({
      sessionId,
      history: [{ role: 'user', content: 'hi' }],
    });
    await handle.done;

    expect(existsSync(logFile)).toBe(true);
    const lines = readFileSync(logFile, 'utf-8').trim().split('\n').filter(Boolean);
    expect(lines.length).toBeGreaterThanOrEqual(1);
    const row = JSON.parse(lines[lines.length - 1] as string) as {
      sid: string;
      prompt: number;
      cached: number;
      cacheable: number;
      cov: number;
      sections: Record<string, string>;
      tools: string;
      changed: string[];
    };
    expect(row.sid).toBe(sessionId);
    expect(row.prompt).toBe(12_000);
    expect(row.cached).toBe(180);
    // system.core 必须在（静态模板）—— 它的 hash 是稳定的判定锚点
    expect(row.sections['core']).toMatch(/^[0-9a-f]{8}$/);
    expect(row.tools).toMatch(/^[0-9a-f]{8}$/);
    // 第一次请求没有可比对象 → changed 为空
    expect(row.changed).toEqual([]);
    expect(row.cov).toBeCloseTo(180 / 12_000, 6);
    expect(row.cacheable).toBeGreaterThan(0);
  });
});
