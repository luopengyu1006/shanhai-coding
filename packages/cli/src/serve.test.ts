// §19 M5-20 — `shanhai serve` 本地 HTTP REST 服务面
//
// 覆盖：
//   1) ndjson 事件解析（run.summary → 状态 / 文本 / 工具数 / sessionId）
//   2) 文本增量累积（run.summary 未到达时也能看到部分输出）
//   3) 路由：POST /run → 202 + runId；GET /runs/{id}；GET /runs；GET /health；404
//   4) 参数校验：缺 prompt → 400；非法 JSON → 400
//   5) token 鉴权：不带/错 token → 401
//   6) 任务子进程退出 → run 记录落终态

import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';

import {
  applyNdjsonLine,
  createRunRecord,
  mapOutcomeStatus,
  type ServeOptions,
  startServeServer,
} from './serve.ts';

interface FakeChild extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
}

/** 造一个假子进程：测试里手动喂 stdout 并触发 close。 */
function makeFakeSpawner(): {
  spawnRun: (args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  lastArgs: string[];
  children: FakeChild[];
} {
  const state = { lastArgs: [] as string[], children: [] as FakeChild[] };
  return {
    get lastArgs() {
      return state.lastArgs;
    },
    get children() {
      return state.children;
    },
    spawnRun(args: string[], _env: NodeJS.ProcessEnv): ChildProcess {
      state.lastArgs = args;
      const child = new EventEmitter() as FakeChild;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      state.children.push(child);
      // 假子进程只实现 serve 真正用到的那几个成员（stdout/stderr/on）。
      return child as unknown as ChildProcess;
    },
  };
}

async function withServer<T>(
  opts: Partial<ServeOptions>,
  body: (ctx: {
    base: string;
    request: (
      method: string,
      path: string,
      payload?: unknown,
      headers?: Record<string, string>,
    ) => Promise<{ status: number; body: string }>;
  }) => Promise<T>,
): Promise<T> {
  const handle = await startServeServer({
    host: '127.0.0.1',
    port: 0,
    workspace: 'D:/tmp/serve-test',
    dataDir: 'D:/tmp/serve-test/.shanhai',
    token: null,
    yolo: false,
    ...opts,
  });
  const base = `http://127.0.0.1:${handle.port}`;
  const request = async (
    method: string,
    path: string,
    payload?: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: string }> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
    });
    return { status: res.status, body: await res.text() };
  };
  try {
    return await body({ base, request });
  } finally {
    await handle.close();
  }
}

describe('serve · ndjson 事件解析', () => {
  it('run.summary → 状态 completed + 文本 + 工具数 + sessionId', () => {
    const record = createRunRecord('do it', 'D:/ws');
    expect(record.status).toBe('running');
    applyNdjsonLine(
      record,
      JSON.stringify({
        kind: 'run.summary',
        ts: 1,
        data: {
          sessionId: 'sess-1',
          text: 'done',
          toolCallCount: 3,
          outcome: { status: 'completed' },
        },
      }),
    );
    expect(record.status).toBe('completed');
    expect(record.text).toBe('done');
    expect(record.toolCallCount).toBe(3);
    expect(record.sessionId).toBe('sess-1');
  });

  it('text.delta 在 run.summary 之前也累积输出', () => {
    const record = createRunRecord('do it', 'D:/ws');
    applyNdjsonLine(record, JSON.stringify({ kind: 'text.delta', ts: 1, data: { text: 'par' } }));
    applyNdjsonLine(record, JSON.stringify({ kind: 'text.delta', ts: 2, data: { text: 'tial' } }));
    expect(record.text).toBe('partial');
  });

  it('非法 JSON / 非对象行被忽略（不抛）', () => {
    const record = createRunRecord('do it', 'D:/ws');
    expect(() => applyNdjsonLine(record, 'not json')).not.toThrow();
    expect(() => applyNdjsonLine(record, '123')).not.toThrow();
    expect(record.events).toHaveLength(0);
  });

  it('outcome 状态映射到 run 状态', () => {
    expect(mapOutcomeStatus('completed')).toBe('completed');
    expect(mapOutcomeStatus('budget_exceeded')).toBe('budget_exceeded');
    expect(mapOutcomeStatus('interrupted')).toBe('interrupted');
    expect(mapOutcomeStatus('failed')).toBe('failed');
    expect(mapOutcomeStatus('unknown-x')).toBe('failed');
  });
});

describe('serve · HTTP 路由', () => {
  it('GET /health 返回 ok', async () => {
    await withServer({}, async ({ request }) => {
      const res = await request('GET', '/health');
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body).status).toBe('ok');
    });
  });

  it('POST /run 缺 prompt → 400', async () => {
    await withServer({}, async ({ request }) => {
      const res = await request('POST', '/run', {});
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body).error).toBe('bad_request');
    });
  });

  it('POST /run 非法 JSON → 400', async () => {
    const handle = await startServeServer({
      host: '127.0.0.1',
      port: 0,
      workspace: 'D:/tmp/serve-test',
      dataDir: 'D:/tmp/serve-test/.shanhai',
      token: null,
      yolo: false,
    });
    try {
      const res = await fetch(`http://127.0.0.1:${handle.port}/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{ not json',
      });
      expect(res.status).toBe(400);
    } finally {
      await handle.close();
    }
  });

  it('POST /run → 202 + runId；prompt 作为位置参数传给子进程', async () => {
    const fake = makeFakeSpawner();
    await withServer(
      { deps: { spawnRun: fake.spawnRun, entryPath: '/fake/main.js' } },
      async ({ request }) => {
        const res = await request('POST', '/run', { prompt: 'hello world' });
        expect(res.status).toBe(202);
        const runId = JSON.parse(res.body).runId as string;
        expect(typeof runId).toBe('string');

        // 子进程参数：run <prompt> --workspace ... --format ndjson
        await new Promise((r) => setTimeout(r, 50));
        const args = fake.lastArgs;
        expect(args[0]).toBe('run');
        expect(args[1]).toBe('hello world');
        expect(args).toContain('--format');
        expect(args).toContain('ndjson');

        // GET /runs/{id} → 状态 running
        const got = await request('GET', `/runs/${runId}`);
        expect(got.status).toBe(200);
        expect(JSON.parse(got.body).status).toBe('running');

        // GET /runs → 列表含该 runId
        const list = await request('GET', '/runs');
        expect(JSON.parse(list.body).runs.some((r: { runId: string }) => r.runId === runId)).toBe(
          true,
        );

        // 子进程喂 summary 并退出 → 记录落终态
        const child = fake.children[0];
        expect(child).toBeDefined();
        child?.stdout.write(
          `${JSON.stringify({
            kind: 'run.summary',
            ts: 1,
            data: {
              sessionId: 's1',
              text: 'ok',
              toolCallCount: 0,
              outcome: { status: 'completed' },
            },
          })}\n`,
        );
        child?.emit('close', 0);
        await new Promise((r) => setTimeout(r, 50));
        const final = await request('GET', `/runs/${runId}`);
        const rec = JSON.parse(final.body);
        expect(rec.status).toBe('completed');
        expect(rec.text).toBe('ok');
        expect(rec.exitCode).toBe(0);
      },
    );
  });

  it('GET /runs/{未知 id} → 404；未知路由 → 404', async () => {
    await withServer({}, async ({ request }) => {
      expect((await request('GET', '/runs/nope')).status).toBe(404);
      const res = await request('GET', '/nope');
      expect(res.status).toBe(404);
      expect(JSON.parse(res.body).error).toBe('not_found');
    });
  });

  it('配置 token 时：无/错 token → 401；正确 token → 200', async () => {
    await withServer({ token: 'secret-token' }, async ({ request }) => {
      expect((await request('GET', '/health')).status).toBe(401);
      expect(
        (await request('GET', '/health', undefined, { 'x-shanhai-token': 'wrong' })).status,
      ).toBe(401);
      const ok = await request('GET', '/health', undefined, { 'x-shanhai-token': 'secret-token' });
      expect(ok.status).toBe(200);
    });
  });
});
