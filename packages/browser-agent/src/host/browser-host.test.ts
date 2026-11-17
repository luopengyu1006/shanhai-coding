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
import { BrowserHost } from './browser-host.ts';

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
