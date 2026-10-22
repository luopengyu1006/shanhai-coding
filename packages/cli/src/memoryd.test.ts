// P5 集成测试 —— memoryd 真正起来后能 health / write / recall
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryDaemonClient } from '@shanhai/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import { type MemorydHandle, startMemoryd } from './memoryd.ts';

const handles: Array<{ handle: MemorydHandle; dir: string }> = [];

afterEach(async () => {
  for (const item of handles.splice(0)) {
    await item.handle.close();
    try {
      rmSync(item.dir, { recursive: true, force: true });
    } catch {
      // Windows 下 WAL 句柄偶尔延迟释放
    }
  }
});

describe('memoryd（P5）', () => {
  it('health / write / recall 通过命名管道闭环', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shanhai-memoryd-'));
    const pipePath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\shanhai-memoryd-test-${process.pid}-${Date.now()}`
        : join(dir, 'memory.sock');
    const handle = await startMemoryd({
      dbPath: join(dir, 'memory.sqlite'),
      pipePath,
      token: 'test-token',
      memoryRoot: join(dir, 'memory'),
    });
    handles.push({ handle, dir });

    const client = new MemoryDaemonClient({ pipePath, token: 'test-token', timeoutMs: 800 });
    const health = await client.call<{ ok: boolean; service: string }>('health');
    expect(health?.service).toBe('memoryd');

    const written = await client.call<{ entry: { id: string } }>('write', {
      input: {
        layer: 'longterm',
        kind: 'user_preference',
        content: '用 pnpm 管理依赖',
        scope: { projectKey: 'p1', userId: 'u1' },
        source: { type: 'user_explicit', messageId: 'm1' },
      },
    });
    expect(written?.entry.id).toBeTruthy();

    const recalled = await client.call<{ entries: Array<{ content: string }> }>('recall', {
      query: {
        text: 'pnpm 依赖',
        scope: { projectKey: 'p1', userId: 'u1' },
        limit: 10,
        minConfidence: 0,
        strategy: 'hybrid',
      },
      topK: 5,
    });
    expect(recalled?.entries.some((e) => e.content.includes('pnpm'))).toBe(true);
  });
});
