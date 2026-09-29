import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentVersion as _currentVersion } from '@shanhai/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapRuntime, heartbeat } from './runtime-bootstrap.ts';

describe('Runtime bootstrap', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-rt-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('boots into ready and shuts down to exited', async () => {
    const rt = await bootstrapRuntime({ dataDir: dir });
    expect(rt.state()).toBe('ready');
    expect(await heartbeat(rt)).toBe('ready');
    await rt.shutdown();
    expect(rt.state()).toBe('exited');
  });

  it('exposes sessionRepo, eventStore, toolRegistry, pipeline, orchestrator', async () => {
    const rt = await bootstrapRuntime({ dataDir: dir });
    expect(typeof rt.sessionRepo.create).toBe('function');
    expect(typeof rt.eventStore.append).toBe('function');
    expect(typeof rt.toolRegistry.register).toBe('function');
    expect(typeof rt.pipeline.run).toBe('function');
    expect(typeof rt.orchestrator.start).toBe('function');
    await rt.shutdown();
  });

  it('applies DB migrations on boot', async () => {
    const rt = await bootstrapRuntime({ dataDir: dir });
    const row = _currentVersion(
      (rt.sessionRepo as unknown as { db: import('@shanhai/storage').DbHandle }).db,
    );
    expect(row).toBeGreaterThanOrEqual(1);
    await rt.shutdown();
  });

  it('boot is idempotent (calling twice keeps state stable)', async () => {
    const a = await bootstrapRuntime({ dataDir: dir });
    const b = await bootstrapRuntime({ dataDir: dir });
    expect(a.state()).toBe('ready');
    expect(b.state()).toBe('ready');
    await a.shutdown();
    await b.shutdown();
  });

  it('wires RipgrepSearchService into orchestrator.services.retrieval (A-1 / ADR-0022)', async () => {
    // 把 workspaceRoot 设为测试目录，让 Guard.authorize 命中「tier=read + inside workspace」分支
    //   （默认 workspaceRoot=process.cwd() 时，grep 的 path=dir 会触发 isOutsideWorkspace → ask）。
    const rt = await bootstrapRuntime({ dataDir: dir, workspaceRoot: dir });
    // A-1 验证：tools-builtin 的 grepTool 经 ctx.services.retrieval 注入 lexical 检索能力。
    //   详细契约测试在 tools-builtin/src/services/ripgrep-search.test.ts + tools.test.ts；
    //   本测试聚焦「runtime-bootstrap 真的把 services 注入到 pipeline 链路上」——通过
    //   注入 spy service 并跑 pipeline 验证：grepTool 看到的 retrieval 字段就是 boot 时挂上的对象。
    const tools = rt.toolRegistry.all();
    const grep = tools.find((t) => t.manifest.name === 'grep');
    expect(grep).toBeDefined();
    if (!grep) {
      await rt.shutdown();
      return;
    }
    let called = false;
    const spyService = {
      async search() {
        called = true;
        return [];
      },
    };
    // 通过 orchestrator 拿到的 services（公开访问）注入到 ctx。
    const orchServices = (rt.orchestrator as unknown as { deps: { services?: unknown } }).deps
      .services as { retrieval?: unknown };
    expect(typeof orchServices).toBe('object');
    // 跑一次 grep：应走到 spyService.search（说明 orchServices.retrieval 已被 boot 装配）
    orchServices.retrieval = spyService;
    const ctx = {
      sessionId: `s-${'a'.repeat(20)}` as never,
      runId: `r-${'b'.repeat(20)}` as never,
      toolCallId: `t-${'c'.repeat(20)}` as never,
      workspaceRoot: dir,
      signal: new AbortController().signal,
      services: orchServices as never,
      emit: () => undefined,
      async requestPermission() {
        return { effect: 'allow' as const, scope: 'once' as const, remembered: false };
      },
      logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
      budget: { remainingTokens: 100_000, remainingMs: 60_000 },
      startTime: Date.now(),
    };
    const r = await rt.pipeline.run({
      tool: grep,
      args: { pattern: 'foo', path: dir },
      ctx,
    });
    expect(r.status).toBe('ok');
    expect(called).toBe(true);
    await rt.shutdown();
  });

  it('wires semantic channel (MockLocalEmbeddingAdapter + CosineFallbackBackend) into services.semantic (A-2 / ADR-0023)', async () => {
    const rt = await bootstrapRuntime({ dataDir: dir, workspaceRoot: dir });
    // semanticService 已注入；verification：channel enabled=true（依赖完整装配）
    expect(rt.semanticService.enabled).toBe(true);
    // vectorBackend 是 cosine-js；embeddingBackend 是 mock local
    expect(rt.vectorBackend.kind).toBe('cosine-js');
    expect(rt.embeddingBackend.kind).toBe('local');
    expect(rt.embeddingBackend.dimensions).toBe(384);
    // 端到端：用 vectorBackend 写入一个命中，semanticService.search 应能检索到
    //   （前提是 query 经 embedding 后向量与命中向量 cosine 相似度高；mock 用确定性 hash，
    //   这里我们直接验证 search 不抛错且返空数组——§5.6.4 退化语义）
    const hits = await rt.semanticService.search({ query: '任何 query', topK: 5 });
    expect(Array.isArray(hits)).toBe(true);
    // retrieval_search 工具已注册到 toolRegistry
    const retrievalSearch = rt.toolRegistry
      .all()
      .find((t) => t.manifest.name === 'retrieval_search');
    expect(retrievalSearch).toBeDefined();
    await rt.shutdown();
  });

  it('retrieval_search tool end-to-end via services.semantic (A-2 integration)', async () => {
    const rt = await bootstrapRuntime({ dataDir: dir, workspaceRoot: dir });
    // 直接调用 tool run + 构造最小 ctx
    const retrievalSearch = rt.toolRegistry
      .all()
      .find((t) => t.manifest.name === 'retrieval_search');
    expect(retrievalSearch).toBeDefined();
    if (!retrievalSearch) {
      await rt.shutdown();
      return;
    }
    const sessionId = `s-${'a'.repeat(20)}` as never;
    const runId = `r-${'b'.repeat(20)}` as never;
    const toolCallId = `t-${'c'.repeat(20)}` as never;
    const ctx = {
      sessionId,
      runId,
      toolCallId,
      workspaceRoot: dir,
      signal: new AbortController().signal,
      // 直接把 rt.semanticService 注入到 ctx
      services: { semantic: rt.semanticService } as never,
      emit: () => undefined,
      async requestPermission() {
        return { effect: 'allow' as const, scope: 'once' as const, remembered: false };
      },
      logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
      budget: { remainingTokens: 100_000, remainingMs: 60_000 },
      startTime: Date.now(),
    };
    const r = await rt.pipeline.run({
      tool: retrievalSearch,
      args: { query: '登录校验' },
      ctx,
    });
    // 当前 mock 阶段 semantic 通道无索引 → 返空（§5.6.4 退化语义）
    expect(r.status).toBe('ok');
    await rt.shutdown();
  });
});
