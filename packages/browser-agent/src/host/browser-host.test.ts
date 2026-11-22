import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BrowserPage, TargetSpec } from '../cdp/page.ts';
import { defaultConfig } from '../config.ts';
import { createState, upsertState } from '../memory/graph.ts';
import { MemoryStore } from '../memory/store.ts';
import { emptyMemory, type StateMachineMemory } from '../memory/types.ts';
import { fingerprintOf, semanticSignature } from '../perception/fingerprint.ts';
import { formatDiff } from '../perception/format.ts';
import type { ProbeNode, ProbeResult } from '../perception/types.ts';
import { ProgramCacheStore } from '../planning/cache.ts';
import type { Program } from '../planning/program.ts';
import { urlPatternOf } from '../util/hash.ts';
import { createLogger } from '../util/logger.ts';
import {
  BrowserHost,
  isWedgedNavigation,
  normalizeMainFrameAlias,
  normalizeTargetFields,
} from './browser-host.ts';

const ORIGIN = 'https://app.example.com';

function button(id: number, name: string): ProbeNode {
  return {
    id,
    kind: 'interactive',
    role: 'button',
    name,
    tag: 'button',
    path: `#b${id}`,
    bbox: { x: 0, y: 0, width: 10, height: 10 },
    actionable: true,
    reason: null,
    coveredBy: null,
    viewport: 'full',
    attrs: {},
  };
}

const probeA: ProbeResult = {
  version: 3,
  url: `${ORIGIN}/app`,
  origin: ORIGIN,
  title: 'A',
  viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0 },
  nodes: [button(1, 'Go')],
  frames: [],
  ts: 1,
};

const probeB: ProbeResult = {
  ...probeA,
  title: 'B',
  nodes: [button(2, 'Back')],
  ts: 2,
};

class FakePage {
  current: ProbeResult = probeA;
  clicks: string[] = [];
  readonly currentRefs = new Map<string, ProbeNode>();

  get currentProbe(): ProbeResult {
    return this.current;
  }

  async probe(): Promise<ProbeResult> {
    return this.current;
  }

  fingerprint(probe: ProbeResult): { fingerprint: string; signature: string[] } {
    const signature = semanticSignature(probe);
    return { signature, fingerprint: fingerprintOf(probe, signature) };
  }

  async click(target: TargetSpec): Promise<{
    diff: ReturnType<typeof formatDiff>;
    node: ProbeNode;
    probe: ProbeResult;
    settle: null;
  }> {
    this.clicks.push(target.name ?? '');
    const previous = this.current;
    if (target.name === 'Go') this.current = probeB;
    return {
      diff: formatDiff(previous.nodes, this.current, null),
      node: this.current.nodes[0]!,
      probe: this.current,
      settle: null,
    };
  }
}

describe('BrowserHost.navigate 坏标签自愈', () => {
  let dir: string;
  let host: BrowserHost;

  /** 只实现 navigate/probe/fingerprint 的最小页面替身。 */
  class NavPage extends FakePage {
    readonly pages: Array<Record<string, unknown>>;

    constructor(pages: Array<Record<string, unknown>>) {
      super();
      this.pages = pages;
    }

    async navigate(): Promise<Record<string, unknown>> {
      const next = this.pages.shift();
      if (next === undefined) throw new Error('no more navigate results');
      this.current = (next['probe'] as ProbeResult | undefined) ?? this.current;
      return next;
    }
  }

  function navResult(nodes: ProbeNode[], ready: boolean, elementCount: number) {
    const probe: ProbeResult = { ...probeA, nodes };
    return {
      url: probeA.url,
      settle: null,
      snapshot: {
        text:
          nodes.length > 0
            ? nodes.map((n) => `${n.role} "${n.name}"`).join('\n')
            : 'URL https://x/',
        refs: new Map(),
        outputNodes: [],
      },
      ready,
      diagnostics: {
        readyState: ready ? 'complete' : 'loading',
        elementCount,
        viewport: { width: 1280, height: 800 },
        title: '',
      },
      probe,
    };
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'codel-nav-'));
    const logger = createLogger({ level: 'error', sink: () => undefined });
    const config = defaultConfig(dir);
    config.memory.dir = join(dir, 'memory');
    config.vault.dir = join(dir, 'vault');
    host = new BrowserHost({
      config,
      logger,
      memoryStore: new MemoryStore({ dir: config.memory.dir, keepVersions: 1, logger }),
      programCache: new ProgramCacheStore({ dir: join(dir, 'memory', 'programs'), logger }),
    });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('文档零元素且未就绪 → 判定为坏标签', () => {
    expect(isWedgedNavigation(navResult([], false, 0) as never)).toBe(true);
  });

  it('文档有元素但未就绪 → 只算慢站点，不能重建（会丢会话）', () => {
    expect(isWedgedNavigation(navResult([button(1, 'Go')], false, 900) as never)).toBe(false);
  });

  it('坏标签时重建并重试一次，成功后返回新页面内容', async () => {
    const wedged = new NavPage([
      navResult([], false, 0),
      navResult([button(7, 'Search')], true, 3680),
    ]);
    const fresh = new NavPage([navResult([button(8, 'Video')], true, 1200)]);
    host.getPage = async () => wedged as unknown as BrowserPage;
    // §browser-session（ADR-0095）：重建方法改为 recycleSessionPage（按会话）。
    (host as unknown as { recycleSessionPage: () => Promise<BrowserPage> }).recycleSessionPage =
      async () => fresh as unknown as BrowserPage;

    const out = await host.navigate('https://search.bilibili.com/all?keyword=x');
    expect(out.text).toContain('Video');
    expect(wedged.pages).toHaveLength(1); // 只走了第一次 navigate
  });

  it('重建后仍为空 → 明确告知模型停止重试', async () => {
    const wedged = new NavPage([navResult([], false, 0)]);
    const fresh = new NavPage([navResult([], false, 0)]);
    host.getPage = async () => wedged as unknown as BrowserPage;
    (host as unknown as { recycleSessionPage: () => Promise<BrowserPage> }).recycleSessionPage =
      async () => fresh as unknown as BrowserPage;

    const out = await host.navigate('https://blocked.example.com/');
    expect(out.text).toContain('已自动重建标签页重试');
    expect(out.text).toContain('请停止重试本 URL');
  });

  it('页面正常时不做任何重建', async () => {
    const ok = new NavPage([navResult([button(1, 'Go')], true, 1400)]);
    host.getPage = async () => ok as unknown as BrowserPage;
    let recycled = false;
    (host as unknown as { recycleSessionPage: () => Promise<null> }).recycleSessionPage =
      async () => {
        recycled = true;
        return null;
      };

    await host.navigate('https://www.example.com/');
    expect(recycled).toBe(false);
  });
});

describe('BrowserHost.task', () => {
  let dir: string;
  let memoryStore: MemoryStore;
  let programCache: ProgramCacheStore;
  let host: BrowserHost;
  let page: FakePage;

  const program: Program = {
    programId: 'p1',
    origin: ORIGIN,
    steps: [{ op: 'invoke', opId: 'button.go' }],
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'codel-host-'));
    const logger = createLogger({ level: 'error', sink: () => undefined });
    const config = defaultConfig(dir);
    config.memory.dir = join(dir, 'memory');
    config.vault.dir = join(dir, 'vault');
    memoryStore = new MemoryStore({
      dir: config.memory.dir,
      keepVersions: 1,
      logger,
    });
    programCache = new ProgramCacheStore({ dir: join(dir, 'memory', 'programs'), logger });
    host = new BrowserHost({ config, logger, memoryStore, programCache });
    page = new FakePage();
    host.getPage = async () => page as unknown as BrowserPage;

    const memory: StateMachineMemory = emptyMemory(ORIGIN);
    const state = createState({
      urlPattern: urlPatternOf(probeA.url),
      ...page.fingerprint(probeA),
      title: 'A',
    });
    state.operations.push({
      opId: 'button.go',
      action: 'click',
      target: { role: 'button', name: 'Go', fallbackSelectors: [] },
      preconditions: [],
    });
    upsertState(memory, state);
    await memoryStore.save(memory);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('returns a cache-miss checklist when neither cache nor program is provided', async () => {
    const result = await host.task({ task: '打开首页' });
    expect(result.decision).toBe('cache-miss');
    expect(result.text).toContain('decision=cache-miss');
    expect(result.text).toContain('browser_task');
    expect(result.text).toContain('browser_plan');
  });

  it('replays a cached program with zero synthesis and records success', async () => {
    await programCache.put(ORIGIN, { key: 'tasks.home', description: '回到首页', program });
    const result = await host.task({ taskKey: 'tasks.home', task: '回到首页' });
    expect(result.decision).toBe('cached');
    expect(result.report?.ok).toBe(true);
    expect(page.clicks).toEqual(['Go']);
    const entry = await programCache.get(ORIGIN, 'tasks.home');
    expect(entry?.runCount).toBe(1);
    expect(entry?.okCount).toBe(1);
  });

  it('caches a freshly synthesized program after a successful run', async () => {
    const result = await host.task({ task: '回到首页', program });
    expect(result.decision).toBe('synthesized');
    expect(result.report?.ok).toBe(true);
    expect(result.text).toContain('cache=stored');
    const entry = await programCache.get(ORIGIN, (await programCache.list(ORIGIN))[0]?.key ?? '');
    expect(entry?.program.programId).toBe('p1');
  });

  it('drops a cached entry whose opId no longer exists in memory', async () => {
    const stale: Program = {
      programId: 'p2',
      origin: ORIGIN,
      steps: [{ op: 'invoke', opId: 'button.gone' }],
    };
    await programCache.put(ORIGIN, { key: 'tasks.stale', description: '旧任务', program: stale });
    const result = await host.task({ taskKey: 'tasks.stale', task: '旧任务' });
    expect(result.decision).toBe('cache-miss');
    expect(await programCache.get(ORIGIN, 'tasks.stale')).toBeNull();
  });

  it('reloads memory when the file is cleared outside the host (memoryFor cache invalidation)', async () => {
    const before = await host.memoryAction({ action: 'inspect', origin: ORIGIN });
    expect(before.text).toContain('states=1');
    await memoryStore.clear(ORIGIN);
    const after = await host.memoryAction({ action: 'inspect', origin: ORIGIN });
    expect(after.text).toContain('states=0');
    expect(after.text).toContain('version=0');
  });

  it('does not cache programs that rely on session-scoped refs', async () => {
    const refProgram = {
      programId: 'p3',
      origin: ORIGIN,
      steps: [{ op: 'invoke' as const, ref: 'e1' }],
    };
    const result = await host.task({ task: '点击按钮', program: refProgram });
    expect(result.decision).toBe('synthesized');
    expect(result.report?.ok).toBe(true);
    expect(result.text).toContain('cache=not-stored');
    expect(result.text).toContain('role+name');
    expect(await programCache.count(ORIGIN)).toBe(0);
  });
});

describe('normalizeMainFrameAlias（主页面 frame 别名归一）', () => {
  it("'main' / 'page' / 'top' / 空串 / 纯空白 → 主页面（undefined）", () => {
    for (const alias of ['main', 'MAIN', 'page', 'Page', 'top', '', '   ']) {
      expect(normalizeMainFrameAlias(alias)).toBeUndefined();
    }
    expect(normalizeMainFrameAlias(undefined)).toBeUndefined();
  });

  it('OOPIF targetId 原样返回', () => {
    expect(normalizeMainFrameAlias('ABC123')).toBe('ABC123');
    expect(normalizeMainFrameAlias('frame-7')).toBe('frame-7');
  });
});

describe('normalizeTargetFields（目标字段空串归一，2026-11-18）', () => {
  it('opId:"" / role:"" / name:"" / selector:"" → undefined，ref 保留', () => {
    const out = normalizeTargetFields({
      opId: '',
      ref: 'e25',
      role: '',
      name: '  ',
      selector: '',
    });
    expect(out.opId).toBeUndefined();
    expect(out.ref).toBe('e25');
    expect(out.role).toBeUndefined();
    expect(out.name).toBeUndefined();
    expect(out.selector).toBeUndefined();
  });
});
