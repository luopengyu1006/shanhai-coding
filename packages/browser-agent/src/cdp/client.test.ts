// CdpClient 的 ws 兜底路径测试（ADR-0090 架构必需，2026-11-17 真实会话回归）。
//
//   背景：browser-host 以 `process.execPath + ELECTRON_RUN_AS_NODE=1` 运行
//   （ADR-0090：不依赖用户机器的全局 Node）——Electron 33 内嵌 Node 20.18，
//   无全局 WebSocket（Node 22+ 才有）。桌面 / 打包态 CDP 连接必须走 ws 包兜底。
//   真实会话实测：预览面板 browser_preview 报 CDP_CONNECT_FAILED
//   「当前 Node 运行时不提供全局 WebSocket」。
//
//   测试模拟 Electron-as-node：删除 globalThis.WebSocket 逼出兜底分支，
//   用真实 ws 回声服务器走完 connect → send → 回环 resolve 全链路
//   （同时验证 ws 事件形状与既有 helpers 的兼容：message.data Buffer 等）。

import { createServer, type Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { createLogger } from '../util/logger.ts';
import { CdpClient } from './client.ts';

interface EchoServer {
  server: Server;
  wss: WebSocketServer;
  port: number;
}

function startEchoServer(): Promise<EchoServer> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    const wss = new WebSocketServer({ server });
    wss.on('connection', (socket) => {
      // 原样回声：客户端把带回的 {id,...} 当作该命令的响应
      socket.on('message', (data) => {
        socket.send(data);
      });
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('no port'));
        return;
      }
      resolve({ server, wss, port: address.port });
    });
  });
}

async function stopEchoServer(echo: EchoServer): Promise<void> {
  for (const client of echo.wss.clients) client.terminate();
  await new Promise<void>((resolve, reject) =>
    echo.server.close((err) => (err ? reject(err) : resolve())),
  );
}

describe('CdpClient ws 兜底（Electron-as-node / Node < 22 场景）', () => {
  const globalWithWs = globalThis as { WebSocket?: unknown };
  const savedGlobalWebSocket = globalWithWs.WebSocket;
  let echo: EchoServer | null = null;

  beforeEach(() => {
    // 模拟 Electron-as-node：全局 WebSocket 缺失
    delete globalWithWs.WebSocket;
  });

  afterEach(async () => {
    globalWithWs.WebSocket = savedGlobalWebSocket;
    if (echo !== null) {
      await stopEchoServer(echo);
      echo = null;
    }
  });

  it('无全局 WebSocket 时经 ws 兜底完成连接 + 命令回环', async () => {
    echo = await startEchoServer();
    const client = new CdpClient(createLogger({ level: 'error', sink: () => undefined }));
    await client.connect(`ws://127.0.0.1:${echo.port}`);
    expect(client.connected).toBe(true);

    // send：echo 回声 = 同 id 响应 → promise resolve（result 为 undefined）
    const result = await client.send('Test.echo', { hello: 'ws-fallback' });
    expect(result).toBeUndefined();

    // onMethod 事件路径（ws message.data 是 Buffer → socketDataToText 兼容）
    const got = new Promise<unknown>((resolve) => {
      client.onMethod('Test.event', (event) => resolve(event.params));
    });
    // 直接从服务器侧推一条无 id 事件
    echo.wss.clients.forEach((socket) => {
      socket.send(JSON.stringify({ method: 'Test.event', params: { fired: true } }));
    });
    expect(await got).toEqual({ fired: true });

    await client.close();
    expect(client.connected).toBe(false);
  });

  it('兜底构造器连接失败时以 CDP_CONNECT_FAILED 显式报错（不抛 TypeError）', async () => {
    // 全局 WebSocket 已删；用例 1 已把 ws 兜底构造器写入模块级缓存 ——
    // 本用例证明 resolveWebSocketCtor 返回的是真实构造器（误用 undefined
    // 会先抛 TypeError），且连接失败正确落 CDP_CONNECT_FAILED。
    const client = new CdpClient(createLogger({ level: 'error', sink: () => undefined }));
    await expect(client.connect('ws://127.0.0.1:1/')).rejects.toMatchObject({
      code: 'CDP_CONNECT_FAILED',
    });
  });
});
