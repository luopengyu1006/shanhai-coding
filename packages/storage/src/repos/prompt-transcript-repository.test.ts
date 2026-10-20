import { asSessionId, type LlmMessage, type SessionId, type ToolCallId } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, openDb } from '../db/connection.ts';
import { runMigrations } from '../db/migration-runner.ts';
import { PromptTranscriptRepository } from './prompt-transcript-repository.ts';
import { SessionRepository } from './session-repository.ts';

describe('PromptTranscriptRepository — migration 009', () => {
  let db: ReturnType<typeof openDb>;
  let sessionRepo: SessionRepository;
  let repo: PromptTranscriptRepository;
  let sid: SessionId;

  beforeEach(() => {
    db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    sessionRepo = new SessionRepository(db);
    repo = new PromptTranscriptRepository(db);
    sid = asSessionId('s_transcript_0000000000000000000000');
    sessionRepo.create({
      id: sid,
      workspaceRoot: '/tmp',
      projectKey: 'p' as never,
      profileId: 'default' as never,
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
  });
  afterEach(() => closeDb(db));

  const messages: LlmMessage[] = [
    { role: 'user', content: 'fix a.ts' },
    {
      role: 'assistant',
      toolCalls: [{ id: 'c1' as ToolCallId, name: 'read_file', args: { path: 'a.ts' } }],
    },
    {
      role: 'tool',
      toolCallId: 'c1' as ToolCallId,
      name: 'read_file',
      content: 'const a = 1;',
    },
    { role: 'assistant', content: 'done' },
  ];

  it('migration 009 创建 session_prompt_transcript 表', () => {
    const tables = db
      .prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='session_prompt_transcript'",
      )
      .all();
    expect(tables.map((t) => t.name)).toContain('session_prompt_transcript');
  });

  it('save + load 完整往返（保留 toolCalls / role:tool）', () => {
    expect(repo.save(sid, messages)).toEqual({ ok: true });
    expect(repo.load(sid)).toEqual(messages);
  });

  it('重复 save 覆盖旧 transcript', () => {
    repo.save(sid, messages);
    repo.save(sid, [{ role: 'user', content: 'next' }]);
    expect(repo.load(sid)).toEqual([{ role: 'user', content: 'next' }]);
  });

  it('clear 删除 transcript', () => {
    repo.save(sid, messages);
    expect(repo.clear(sid)).toEqual({ ok: true });
    expect(repo.load(sid)).toBeNull();
  });

  it('JSON 损坏时 load 返回 null（退回 text-only history）', () => {
    repo.save(sid, messages);
    db.prepare(
      'UPDATE session_prompt_transcript SET message_log_json = ? WHERE session_id = ?',
    ).run('{broken', sid);
    expect(repo.load(sid)).toBeNull();
  });

  it('session 删除时 FK CASCADE 清理 transcript', () => {
    repo.save(sid, messages);
    sessionRepo.deleteMany({ ids: [sid] });
    expect(repo.load(sid)).toBeNull();
  });
});
