// §abort-fix 回归：上游「连接还在但不再下发任何数据」时，run 必须能被 abort 打断。
//
// 线上问题：旧实现 undiciFetch 只取 method/headers/body，把 init.signal 丢掉，
//   导致「用户点停止」和「run 看门狗超时」都无法断开上游 SSE 连接 ——
//   reader.read() 永远挂着，run 停在 llm_stream，后续所有发送只能排队。
//
// 本测试起一个只 writeHead、永不写 body 的本地 HTTP 服务，断言：
//   abort 之后 chatStream 必须在毫秒级结束（而不是等 undici 默认 300s bodyTimeout）。

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { asProviderId, type LlmRequest, type LlmRequestMeta } from '@shanhai/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { OpenAiCompatibleProvider } from './provider.ts';

function chatMeta(): LlmRequestMeta {
  return {
    sessionId: 's' as never,
    runId: 'r' as never,
    purpose: 'execute',
    attempt: 1,
  };
}

function makeRequest(signal: AbortSignal): LlmRequest {
  return {
    role: 'executor',
    messages: [
      { role: 'system', content: 'system' },
      { role: 'user', content: 'hi' },
    ],
    signal,
    meta: chatMeta(),
  };
}

/**
 * 只回响应头、不写任何 chunk 的服务端。
 *   模拟「SSE 连接建立成功但上游卡住」—— 正是线上卡断的形态。
 */
async function startSilentServer(): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    // 故意不 write / end
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

describe('OpenAiCompatibleProvider abort (§abort-fix)', () => {
  let server: Server | null = null;

  afterEach(async () => {
    if (server) {
      await closeServer(server);
      server = null;
    }
  });

  it('abort 能立即打断卡住的上游流（signal 透传到 undici）', async () => {
    const started = await startSilentServer();
    server = started.server;
    const provider = new OpenAiCompatibleProvider({
      config: {
        id: asProviderId('test'),
        kind: 'openai_compatible',
        baseUrl: started.baseUrl,
        apiKey: 'sk-test',
        enabled: false,
        createdAt: '1970-01-01T00:00:00.000Z' as never,
        updatedAt: '1970-01-01T00:00:00.000Z' as never,
      },
      modelId: 'm-test',
    });

    const ac = new AbortController();
    const abortTimer = setTimeout(() => ac.abort('user_request'), 100);
    const begin = Date.now();
    let terminated = false;
    try {
      for await (const _chunk of provider.chatStream(makeRequest(ac.signal))) {
        void _chunk;
      }
      terminated = true;
    } catch {
      // abort 后底层 body 读取以 AbortError 结束，属于预期路径
      terminated = true;
    } finally {
      clearTimeout(abortTimer);
    }

    expect(terminated).toBe(true);
    // 关键断言：必须是被 abort 打断的（毫秒级），而不是等 undici 默认 bodyTimeout
    expect(Date.now() - begin).toBeLessThan(2_000);
    expect(ac.signal.aborted).toBe(true);
  }, 10_000);
});
