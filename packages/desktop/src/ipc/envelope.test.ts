/**
 * 阶段 §B.1 + §B.5 + §B.6 单测
 *   * handleEnvelope 正确包装 IpcResponseEnvelope（channel / requestId / ok / at）
 *   * ok=true 时 result 透传
 *   * ok=false 时 error 透传
 *   * 抛错路径包成 { ok: false, error: { code: 'E_INTERNAL', ... } }
 *   * attachToIpcMain 为白名单内每个 channel 注册 handle
 *   * 白名单中 10 个 channel 在 Router 有 case（含 E_NOT_IMPLEMENTED 占位）
 */

import type { IpcRequestEnvelope, IpcResponseEnvelope } from '@shanhai/contracts';
import { IPC_ROUTER_SKIPLIST, IPC_WHITELIST } from '@shanhai/contracts';
import { describe, expect, it, vi } from 'vitest';
import { IpcRouter } from './ipc-router.ts';

function makeEnvelope(channel: string, params: Record<string, unknown> = {}): IpcRequestEnvelope {
  return {
    channel: channel as IpcRequestEnvelope['channel'],
    requestId: 'req-1' as IpcRequestEnvelope['requestId'],
    params,
    at: '2026-10-13T10:00:00.000Z',
  };
}

function errOf(resp: IpcResponseEnvelope) {
  if (resp.ok) throw new Error('expected error envelope');
  // envelope 已经在 throw 前 narrow 为 ok=false，但仍需兜底
  if (!resp.error) throw new Error('envelope missing error');
  return resp.error;
}

function makeStubRouter() {
  // 用一个最小能绕过 needPool 检查的 stub（pool 占位即可，不必能跑通 case body；
  // 未实现 channel 走 E_NOT_IMPLEMENTED 早 return）
  return new IpcRouter({
    runtime: { orchestrator: {} } as never,
    pool: { acquire: () => ({}), release: () => undefined, status: () => ({}) } as never,
    taskQueue: {} as never,
    guard: {} as never,
    history: {} as never,
    usage: {} as never,
    globalCostCap: {} as never,
    traceRepository: {} as never,
    skillsLoader: {} as never,
    slashRegistry: {} as never,
    dataDir: '/tmp',
    // mcpBridge 不传（exactOptionalPropertyTypes 不允许显式 undefined）
  });
}

describe('IpcRouter.handleEnvelope (B.1)', () => {
  it('envelope 始终填入 channel / requestId / at', async () => {
    const router = makeStubRouter();
    const resp = await router.handleEnvelope(makeEnvelope('shanhai.pool.status'));
    expect(resp.channel).toBe('shanhai.pool.status');
    expect(resp.requestId).toBe('req-1');
    expect(typeof resp.at).toBe('string');
    expect(resp.at.length).toBeGreaterThan(0);
  });

  it('ok=true 时 result 透传', async () => {
    const router = makeStubRouter();
    const resp = await router.handleEnvelope(makeEnvelope('shanhai.pool.status'));
    // shanhai.pool.status 在 router 真实 case 中返 { ok: true, result: ... }
    expect(resp.ok).toBe(true);
    if (resp.ok) {
      expect(resp.result).toBeDefined();
    }
  });

  it('未知 channel 走 E_UNKNOWN_CHANNEL', async () => {
    const router = makeStubRouter();
    // 强制绕过类型检查
    const resp = await router.handleEnvelope(
      makeEnvelope('not.a.channel' as unknown as IpcRequestEnvelope['channel']),
    );
    expect(resp.ok).toBe(false);
    expect(errOf(resp).code).toBe('E_UNKNOWN_CHANNEL');
  });

  it('未实现 channel 走 E_NOT_IMPLEMENTED（B.6 占位）', async () => {
    const router = makeStubRouter();
    const resp = await router.handleEnvelope(makeEnvelope('shanhai.config.get'));
    expect(resp.ok).toBe(false);
    const err = errOf(resp);
    expect(err.code).toBe('E_NOT_IMPLEMENTED');
    expect(err.userMessage).toContain('shanhai.config.get');
  });

  it('占位 case 全部命中 E_NOT_IMPLEMENTED', async () => {
    const router = makeStubRouter();
    // 已在 v1.96+ 实现 / 移走的 channel：
    //   - shanhai.session.create（v1.84+ §C+.6 实装，stub 没注入返 E_NOT_READY）
    //   - shanhai.question.answer（v1.96+ §Bug4 实装，stub 没 orchestrator 返 E_BAD_REQUEST）
    //   - shanhai.question.cancel（v1.96+ §Bug4 实装）
    //   - shanhai.humanInput.listPending（v1.96+ §cross-restart-recovery 实装）
    //   - shanhai.session.history.appendUserChoice（v1.96+ §cross-restart-recovery 实装）
    const placeholders: ReadonlyArray<IpcRequestEnvelope['channel']> = [
      'shanhai.config.get',
      'shanhai.config.set',
      'shanhai.memory.list',
      'shanhai.memory.update',
      'shanhai.artifact.read',
      'shanhai.tool.invoke',
    ];
    for (const ch of placeholders) {
      const resp = await router.handleEnvelope(makeEnvelope(ch));
      expect(resp.ok).toBe(false);
      expect(errOf(resp).code).toBe('E_NOT_IMPLEMENTED');
    }
  });

  it('抛错路径包成 E_BOOM（透传 code）', async () => {
    const router = makeStubRouter();
    const origHandle = router.handle.bind(router);
    router.handle = vi.fn(async () => {
      throw Object.assign(new Error('boom'), { code: 'E_BOOM' });
    }) as never;
    const resp = await router.handleEnvelope(makeEnvelope('shanhai.pool.status'));
    expect(resp.ok).toBe(false);
    const err = errOf(resp);
    expect(err.code).toBe('E_BOOM');
    expect(err.userMessage).toBe('boom');
    router.handle = origHandle as never;
  });
});

describe('IpcRouter.attachToIpcMain (B.5)', () => {
  // v1.83+ 阶段 D：attachToIpcMain 会跳过 IPC_ROUTER_SKIPLIST（不归 Router 管），
  //   其余 channel 仍照白名单注册。下面测试 helper：算出 attach 后真正注册的 channel 集合。
  const routerRegisteredChannels = (router: ReturnType<typeof makeStubRouter>): Set<string> => {
    const handlers = new Map<string, (e: unknown, p: unknown) => Promise<unknown> | unknown>();
    const fakeIpcMain = {
      handle(channel: string, listener: (e: unknown, p: unknown) => Promise<unknown> | unknown) {
        handlers.set(channel, listener);
      },
    };
    router.attachToIpcMain(fakeIpcMain);
    return new Set(handlers.keys());
  };

  it('为 IPC_WHITELIST 内每个 channel 注册 handle（除 IPC_ROUTER_SKIPLIST）', () => {
    const router = makeStubRouter();
    const skip = new Set<string>(IPC_ROUTER_SKIPLIST);
    const registered = routerRegisteredChannels(router);
    // 白名单内（除 skip）每个 channel 都注册了 handler
    for (const ch of IPC_WHITELIST) {
      if (skip.has(ch)) {
        // skip 列表内的 channel 不归 Router 管（caller 自行 ipcMain.handle），
        //   attach 后 ipcMain.handle 不应有这个 channel。
        expect(registered.has(ch), `skip-listed ${ch} should NOT be registered by Router`).toBe(
          false,
        );
        continue;
      }
      expect(registered.has(ch), `expected handler for ${ch}`).toBe(true);
    }
    // 注册数 = 白名单数 - skip 数
    expect(registered.size).toBe(IPC_WHITELIST.length - skip.size);
  });

  it('白名单内每条 channel 都在 Router 有 case（除 IPC_ROUTER_SKIPLIST）', () => {
    // 解析 Router source 中所有 case 'shanhai....' 字面量
    // ESM 安全：用 import.meta.dirname（node ≥20.11）→ fallback 到 process.cwd() + 相对路径
    // vitest 6 在 node ESM 下 __dirname 类型是 string|undefined，避开
    const fs = require('node:fs') as typeof import('node:fs');
    const path = require('node:path') as typeof import('node:path');
    const meta = import.meta as { dirname?: string; url?: string };
    const here: string = meta.dirname ?? `${process.cwd()}/src/ipc`;
    const srcPath = path.resolve(here, './ipc-router.ts');
    const src = fs.readFileSync(srcPath, 'utf8');
    const re = /case\s+'(shanhai\.[a-zA-Z0-9_.]+)'/g;
    const found = new Set<string>();
    for (;;) {
      const m = re.exec(src);
      if (m === null) break;
      const ch = m[1];
      if (ch) found.add(ch);
    }
    // v1.83+ 阶段 D：skip 列表里的 channel 不在 Router 的 switch case 里 —— 它们走
    //   BrowserWindow 直调，不归 Router 管。
    const skip = new Set<string>(IPC_ROUTER_SKIPLIST);
    for (const ch of IPC_WHITELIST) {
      if (skip.has(ch)) continue;
      expect(found.has(ch), `Router missing case for ${ch}`).toBe(true);
    }
  });

  it('注册的 listener 调 handleEnvelope（验证 requestId 透传）', async () => {
    const router = makeStubRouter();
    const handlers = new Map<string, (e: unknown, p: unknown) => Promise<unknown>>();
    router.attachToIpcMain({
      handle: (ch, l) => handlers.set(ch, l as never),
    });
    const env = makeEnvelope('shanhai.pool.status', {});
    const handler = handlers.get('shanhai.pool.status');
    expect(handler).toBeDefined();
    const resp = (await handler?.({}, env)) as IpcResponseEnvelope;
    expect(resp).toBeDefined();
    expect(resp.requestId).toBe('req-1');
    expect(resp.channel).toBe('shanhai.pool.status');
  });
});
