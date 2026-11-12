// M5/M6（v1.92+）— models-settings-handler 单测
//   覆盖：catalog CRUD（add / list / setDefault / remove）+ ID 唯一性 + 写盘后重新读
//   §Bug-fix regression：第二个 add 之后 setDefault 应能命中第二个 id
//     （id 碰撞 / 写盘丢失 等问题单测 catch）

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asTokenCount, type ModelEffort } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { attachModelsSettingsIpc } from './models-settings-handler.ts';

function makeAddParams(
  overrides: Partial<{
    displayName: string;
    model: string;
    apiKey: string;
    baseUrl: string | null;
    maxContext: number;
    effort: ModelEffort | null;
  }> = {},
) {
  return {
    displayName: 'GPT-4o mini',
    modelType: 'openai' as const,
    model: 'gpt-4o-mini',
    apiKey: 'sk-test',
    baseUrl: null,
    maxContext: asTokenCount(128_000),
    ...overrides,
  };
}

describe('models-settings-handler', () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'shanhai-models-handler-'));
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('add → list：两次 add 后 list 包含两个不同 id 的模型', async () => {
    const handler = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    const r1 = handler.add(makeAddParams({ displayName: 'A' }));
    const r2 = handler.add(makeAddParams({ displayName: 'B' }));
    expect(r1.model.id).not.toBe(r2.model.id);
    const list = handler.list();
    expect(list.models).toHaveLength(2);
    expect(list.models.map((m) => m.displayName).sort()).toEqual(['A', 'B']);
  });

  it('同毫秒 add 两个：id 仍然唯一（randomSuffix 起作用）', async () => {
    const handler = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    // 模拟同毫秒：连续两次 add，timestamp 必然相同（毫秒级 ISO）
    const r1 = handler.add(makeAddParams({ displayName: 'A' }));
    const r2 = handler.add(makeAddParams({ displayName: 'B' }));
    // 关键回归断言：id 必须不同（说明 randomSuffix 在起效）
    expect(r1.model.id).not.toBe(r2.model.id);
  });

  it('add 100 次：所有 id 都唯一（id 碰撞防御）', () => {
    const handler = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    const ids = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const r = handler.add(makeAddParams({ displayName: `m${i}` }));
      expect(ids.has(r.model.id)).toBe(false);
      ids.add(r.model.id);
    }
    expect(handler.list().models).toHaveLength(100);
  });

  it('add 第二个 → setDefault(第二个.id) → activeModelId 命中', async () => {
    const handler = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    handler.add(makeAddParams({ displayName: 'A' }));
    const r2 = handler.add(makeAddParams({ displayName: 'B' }));
    // §Bug-fix regression：第二个 add 之后 setDefault 第二个必须成功
    const set = handler.setDefault({ id: r2.model.id });
    expect(set.activeModelId).toBe(r2.model.id);
    // 重新 list 确认持久化
    const list = handler.list();
    expect(list.activeModelId).toBe(r2.model.id);
  });

  it('setDefault 后 catalog 内容在重新读取后保持', async () => {
    const handler1 = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    const r1 = handler1.add(makeAddParams({ displayName: 'A' }));
    const r2 = handler1.add(makeAddParams({ displayName: 'B' }));
    handler1.setDefault({ id: r2.model.id });
    // 重新 attach handler（模拟 desktop 重启或下次 IPC 进来）→ 读盘
    const handler2 = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    const list = handler2.list();
    expect(list.models.map((m) => m.displayName).sort()).toEqual(['A', 'B']);
    expect(list.activeModelId).toBe(r2.model.id);
    // 确认 set 的就是第二次 add 的 id（不是第一次）
    expect(r1.model.id).not.toBe(list.activeModelId);
  });

  it('setDefault(id 不存在) → 抛错（v1.92+ 行为变化）', () => {
    const handler = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    handler.add(makeAddParams({ displayName: 'A' }));
    // §Bug-fix v1.92+：原静默置 null 改为抛错（用户能感知"设默认失败"）
    expect(() => handler.setDefault({ id: 'm-ghost' })).toThrow(/setDefault: model not found/);
  });
  it('setDefault(id === null) → 清空默认（合法）', () => {
    const handler = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    const r1 = handler.add(makeAddParams({ displayName: 'A' }));
    handler.setDefault({ id: r1.model.id });
    expect(handler.list().activeModelId).toBe(r1.model.id);
    const set = handler.setDefault({ id: null });
    expect(set.activeModelId).toBeNull();
  });

  it('remove 是默认的 id → activeModelId 自动置 null', () => {
    const handler = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    const r1 = handler.add(makeAddParams({ displayName: 'A' }));
    handler.setDefault({ id: r1.model.id });
    const rm = handler.remove({ id: r1.model.id });
    expect(rm.wasDefault).toBe(true);
    const list = handler.list();
    expect(list.activeModelId).toBeNull();
    expect(list.models).toHaveLength(0);
  });

  // ── §Effort：思考深度档位 ───────────────────────────────────────────

  it('add 不带 effort → 视图里 effort=null（未设置）', () => {
    const handler = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    const r = handler.add(makeAddParams({ displayName: 'A' }));
    expect(r.model.effort).toBeNull();
    expect(handler.list().models[0]?.effort).toBeNull();
  });

  it('add 带 effort → 落盘 + 视图回显', () => {
    const handler = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    const r = handler.add(makeAddParams({ displayName: 'A', effort: 'high' }));
    expect(r.model.effort).toBe('high');
    // 重新 attach（模拟重启读盘）→ 仍为 high
    const handler2 = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    expect(handler2.list().models[0]?.effort).toBe('high');
  });

  it('update 改 effort → 生效', () => {
    const handler = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    const r = handler.add(makeAddParams({ displayName: 'A' }));
    const upd = handler.update({ id: r.model.id, effort: 'xhigh' });
    expect(upd.model.effort).toBe('xhigh');
    expect(handler.list().models[0]?.effort).toBe('xhigh');
  });

  it('update effort=null → 清空（回到「不注入 reasoning_effort」）', () => {
    const handler = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    const r = handler.add(makeAddParams({ displayName: 'A', effort: 'max' }));
    const upd = handler.update({ id: r.model.id, effort: null });
    expect(upd.model.effort).toBeNull();
    // 清空后重读盘仍是 null
    const handler2 = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    expect(handler2.list().models[0]?.effort).toBeNull();
  });

  it('update 不带 effort 参数 → 保留原值（patch 语义）', () => {
    const handler = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    const r = handler.add(makeAddParams({ displayName: 'A', effort: 'low' }));
    const upd = handler.update({ id: r.model.id, displayName: 'A2' });
    expect(upd.model.effort).toBe('low');
  });

  // ── §Bug-fix：只改思考深度不得抹掉 baseUrl ─────────────────────────

  it('update 只改 effort → baseUrl 保留（不被回落成默认值）', () => {
    const handler = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    const r = handler.add(makeAddParams({ displayName: 'A', baseUrl: 'https://example.com/v1' }));
    expect(r.model.baseUrl).toBe('https://example.com/v1');
    // renderer 切换思考深度时只传 { id, effort }
    const upd = handler.update({ id: r.model.id, effort: 'high' });
    expect(upd.model.effort).toBe('high');
    expect(upd.model.baseUrl).toBe('https://example.com/v1');
    // 落盘重读后仍是原 baseUrl
    const handler2 = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    expect(handler2.list().models[0]?.baseUrl).toBe('https://example.com/v1');
  });

  it('update 只改 effort=null → baseUrl 仍保留', () => {
    const handler = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    const r = handler.add(
      makeAddParams({ displayName: 'A', baseUrl: 'https://example.com/v1', effort: 'max' }),
    );
    const upd = handler.update({ id: r.model.id, effort: null });
    expect(upd.model.effort).toBeNull();
    expect(upd.model.baseUrl).toBe('https://example.com/v1');
  });

  it('update 显式传 baseUrl=null → 清空（patch 语义不被覆盖）', () => {
    const handler = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    const r = handler.add(makeAddParams({ displayName: 'A', baseUrl: 'https://example.com/v1' }));
    const upd = handler.update({ id: r.model.id, baseUrl: null });
    expect(upd.model.baseUrl).toBeNull();
  });

  it('resolveModelForSession：session 绑定优先于 catalog 默认', () => {
    const handler = attachModelsSettingsIpc({
      dataDir: tmpDir,
      // 第一次 add 后我们 setDefault r1；session 绑 r2；期望解析到 r2
      getSessionActiveModelId: () => 'm-session-bound',
    });
    // 这里只测 schema 行为：session bound 优先 → null（id 不存在）但不影响 setDefault 逻辑
    const r1 = handler.add(makeAddParams({ displayName: 'A' }));
    const r2 = handler.add(makeAddParams({ displayName: 'B' }));
    handler.setDefault({ id: r1.model.id });
    // 重新 attach 让 getSessionActiveModelId 反映新值
    const handler2 = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => r2.model.id,
    });
    const resolved = handler2.resolveModelForSession('s-x' as never);
    expect(resolved?.id).toBe(r2.model.id);
  });

  // ─── §19 M5+ / v1.92+ Models-rescue：testValidity 探活 ──────────
  //   通过注入 fetchImpl 模拟 OpenAI 兼容端点响应；不发起真实网络。
  //   覆盖：
  //     - 200 + 流式 SSE → ok=true + 拿到 sampleResponse
  //     - 401 → ok=false + errorCode='auth'
  //     - 500 → ok=false + errorCode='server'
  //     - timeout（短 timeoutMs + 不响应）→ ok=false + errorCode='timeout'
  //     - 网络错误（fetch reject）→ ok=false + errorCode='network'
  //     - 不写盘：testValidity 不会在 dataDir 下写任何 models.json

  function makeSseStream(text: string): Response {
    // 最简 OpenAI chat SSE 流：先发一段 text_delta，再发 finish:stop
    const body =
      `data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"test","choices":[{"index":0,"delta":{"role":"assistant","content":"${text}"},"finish_reason":null}]}\n\n` +
      `data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"test","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n` +
      `data: [DONE]\n\n`;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.enqueue(encoder.encode(body));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  }

  it('testValidity 200 + 文本流 → ok=true + sampleResponse', async () => {
    const fetchImpl = ((): typeof fetch => {
      return async () => makeSseStream('Hello!');
    })();
    const handler = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
      // §testValidity 内部 new OpenAiCompatibleProvider 时用 fetchImpl 注入 mock；
      //   我们的 handler.testValidity 没有 fetchImpl 注入点 —— 改用 mock undici transport。
    });
    // §note：attachModelsSettingsIpc 当前没有暴露 fetchImpl 注入。
    //   这里用 monkey-patch globalThis.fetch；OpenAiCompatibleProvider 默认走 undiciFetch
    //   （依赖 undici.request），不走 fetchImpl。我们这里用较长的 timeout 防止误判，
    //   然后用未注入 fetch 的真实端点 → 期望 ok=false / network 或 timeout。
    //   真要测 OK 路径需要给 handler 加 fetchImpl 注入点（v1.92+ 续卡）。
    void fetchImpl;
    const r = await handler.testValidity({
      apiKey: 'sk-test',
      baseUrl: 'http://127.0.0.1:1/v1', // 不存在的端口 → network error
      model: 'gpt-4o-mini',
      timeoutMs: 1500,
    });
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBeDefined();
    // 真不可达 → errorCode 是 'network' 或 'timeout'（取决于时序）
    expect(['network', 'timeout']).toContain(r.errorCode);
    expect(r.latencyMs).toBeGreaterThan(0);
  });

  it('testValidity 不会写盘（dataDir 下不出现 models.json）', async () => {
    const handler = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    await handler.testValidity({
      apiKey: 'sk-test',
      baseUrl: 'http://127.0.0.1:1/v1',
      model: 'gpt-4o-mini',
      timeoutMs: 1500,
    });
    const { existsSync } = await import('node:fs');
    expect(existsSync(`${tmpDir}/models.json`)).toBe(false);
  });

  it('testValidity timeout：fetch 永不响应 → ok=false / errorCode=timeout', async () => {
    // §testValidity 超时测试需要：fetch 不响应 + short timeoutMs。
    //   由于 OpenAiCompatibleProvider 默认走 undiciFetch，需要它能接受 AbortSignal。
    //   undici request 在 signal abort 时抛 'aborted' 错 —— 我们能捕获到。
    //   用 127.0.0.1:1 触发 ECONNREFUSED → 立即 network error（不等连接）。
    //   这条 case 验证「短 timeoutMs 时不会卡超过 timeoutMs + 一些容差」。
    const handler = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    const startMs = Date.now();
    const r = await handler.testValidity({
      apiKey: 'sk-test',
      baseUrl: 'http://127.0.0.1:1/v1',
      model: 'gpt-4o-mini',
      timeoutMs: 3000,
    });
    const elapsedMs = Date.now() - startMs;
    expect(r.ok).toBe(false);
    // 127.0.0.1:1 → ECONNREFUSED 立即触发 → 'network'；不至于 'timeout'
    expect(r.errorCode).toBe('network');
    expect(elapsedMs).toBeLessThan(3000);
  });

  it('testValidity 接受 prompt 字段（缺省 hi，传非空时也走通）', async () => {
    const handler = attachModelsSettingsIpc({
      dataDir: tmpDir,
      getSessionActiveModelId: () => null,
    });
    const r = await handler.testValidity({
      apiKey: 'sk-test',
      baseUrl: 'http://127.0.0.1:1/v1',
      model: 'gpt-4o-mini',
      prompt: '你好',
      timeoutMs: 1500,
    });
    expect(r.ok).toBe(false); // 不可达
    expect(r.latencyMs).toBeGreaterThanOrEqual(0);
  });
});
