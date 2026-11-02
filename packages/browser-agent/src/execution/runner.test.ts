import { describe, expect, it } from 'vitest';
import type { BrowserPage, TargetSpec } from '../cdp/page.ts';
import { defaultConfig } from '../config.ts';
import { LoopGuard } from '../loop/guard.ts';
import { createState, findState, recordTransition, upsertState } from '../memory/graph.ts';
import type { MemoryLearner } from '../memory/learner.ts';
import { emptyMemory, type StateMachineMemory } from '../memory/types.ts';
import { fingerprintOf, semanticSignature } from '../perception/fingerprint.ts';
import { formatDiff } from '../perception/format.ts';
import type { ProbeNode, ProbeResult } from '../perception/types.ts';
import type { Program } from '../planning/program.ts';
import { urlPatternOf } from '../util/hash.ts';
import { createLogger } from '../util/logger.ts';
import { ProgramRunner } from './runner.ts';

function makeProbe(nodes: ProbeNode[], title = 'App'): ProbeResult {
  return {
    version: 3,
    url: 'https://app.example.com/app',
    origin: 'https://app.example.com',
    title,
    viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0 },
    nodes,
    frames: [],
    ts: 1,
  };
}

function button(id: number, name: string): ProbeNode {
  return {
    id,
    kind: 'interactive',
    role: 'button',
    name,
    tag: 'button',
    path: `#b${id}`,
    bbox: { x: 10, y: 10, width: 80, height: 30 },
    actionable: true,
    reason: null,
    coveredBy: null,
    viewport: 'full',
    attrs: {},
  };
}

const probeA = makeProbe([button(1, 'Go')], 'A');
const probeB = makeProbe([button(2, 'Back')], 'B');

function fingerprint(probe: ProbeResult) {
  const signature = semanticSignature(probe);
  return { fingerprint: fingerprintOf(probe, signature), signature };
}

function buildMemory(): { memory: StateMachineMemory; aId: string; bId: string } {
  const memory = emptyMemory('https://app.example.com');
  const a = createState({
    urlPattern: urlPatternOf(probeA.url),
    ...fingerprint(probeA),
    title: 'A',
  });
  a.operations.push({
    opId: 'button.go',
    action: 'click',
    target: { role: 'button', name: 'Go', fallbackSelectors: [] },
    preconditions: [],
  });
  const b = createState({
    urlPattern: urlPatternOf(probeB.url),
    ...fingerprint(probeB),
    title: 'B',
  });
  upsertState(memory, a);
  upsertState(memory, b);
  recordTransition(memory, a.id, 'button.go', b.id);
  return { memory, aId: a.id, bId: b.id };
}

class FakePage {
  current: ProbeResult;
  clicks: string[] = [];
  readonly currentRefs = new Map<string, ProbeNode>();

  constructor(initial: ProbeResult) {
    this.current = initial;
  }

  async probe(): Promise<ProbeResult> {
    return this.current;
  }

  fingerprint(probe: ProbeResult): { fingerprint: string; signature: string[] } {
    return fingerprint(probe);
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
    const diff = formatDiff(previous.nodes, this.current, null);
    return { diff, node: this.current.nodes[0]!, probe: this.current, settle: null };
  }

  async waitForState(
    matches: (probe: ProbeResult) => boolean,
    _timeoutMs: number,
  ): Promise<{ matched: boolean; probe: ProbeResult }> {
    return { matched: matches(this.current), probe: this.current };
  }

  async type(): Promise<never> {
    throw new Error('not used');
  }
  async select(): Promise<never> {
    throw new Error('not used');
  }
  async press(): Promise<never> {
    throw new Error('not used');
  }
  async scroll(): Promise<never> {
    throw new Error('not used');
  }
}

function makeLearner(memory: StateMachineMemory): MemoryLearner {
  return {
    observe: async (input: {
      probe: ProbeResult;
      urlPattern: string;
      fingerprint: string;
      signature: string[];
    }) => {
      const matched = findState(memory, {
        urlPattern: input.urlPattern,
        fingerprint: input.fingerprint,
        signature: input.signature,
      });
      const state =
        matched ??
        createState({
          urlPattern: input.urlPattern,
          fingerprint: input.fingerprint,
          signature: input.signature,
          title: input.probe.title,
        });
      if (matched === undefined) upsertState(memory, state);
      return { state, created: matched === undefined, transition: null, saved: true };
    },
  } as unknown as MemoryLearner;
}

function runner(
  page: FakePage,
  memory: StateMachineMemory,
  options: { programStepStuck?: number } = {},
): ProgramRunner {
  return new ProgramRunner({
    page: page as unknown as BrowserPage,
    memory,
    learner: makeLearner(memory),
    loopGuard: new LoopGuard({
      repeatActionWarn: 3,
      repeatActionAbort: 5,
      stallSnapshotCount: 2,
      programStepStuck: options.programStepStuck ?? 3,
    }),
    config: defaultConfig(),
    logger: createLogger({ level: 'error', sink: () => undefined }),
  });
}

describe('ProgramRunner', () => {
  it('executes ensureState along a known memory path', async () => {
    const { memory, bId } = buildMemory();
    const page = new FakePage(probeA);
    const program: Program = {
      programId: 'p1',
      origin: 'https://app.example.com',
      steps: [{ op: 'ensureState', targetState: bId }],
    };
    const report = await runner(page, memory).run(program);
    expect(report.ok).toBe(true);
    expect(report.steps[0]?.summary).toContain('button.go');
    expect(page.clicks).toEqual(['Go']);
    expect(report.finalState?.stateId).toBe(bId);
  });

  it('returns NO_KNOWN_PATH when memory has no edge', async () => {
    const { memory, aId } = buildMemory();
    const page = new FakePage(probeB);
    const program: Program = {
      programId: 'p1',
      origin: 'https://app.example.com',
      steps: [{ op: 'ensureState', targetState: aId }],
    };
    const report = await runner(page, memory).run(program);
    expect(report.ok).toBe(false);
    expect(report.error?.code).toBe('NO_KNOWN_PATH');
    expect(report.error?.recoverable).toBe(true);
  });

  it('executes invoke by opId', async () => {
    const { memory } = buildMemory();
    const page = new FakePage(probeA);
    const program: Program = {
      programId: 'p1',
      origin: 'https://app.example.com',
      steps: [{ op: 'invoke', opId: 'button.go' }],
    };
    const report = await runner(page, memory).run(program);
    expect(report.ok).toBe(true);
    expect(page.clicks).toEqual(['Go']);
  });

  it('requests repair when branch is false', async () => {
    const { memory, bId } = buildMemory();
    const page = new FakePage(probeA);
    const program: Program = {
      programId: 'p1',
      origin: 'https://app.example.com',
      steps: [{ op: 'branch', condition: { state: bId }, onFalse: 'repair' }],
    };
    const report = await runner(page, memory).run(program);
    expect(report.ok).toBe(false);
    expect(report.error?.code).toBe('REPAIR_REQUIRED');
  });

  it('aborts on repeated no-op actions via PAGE_STALLED', async () => {
    const { memory } = buildMemory();
    const page = new FakePage(probeA);
    // 让 Go 不再改变状态，模拟点击无效。
    (page as unknown as { click: (target: TargetSpec) => Promise<unknown> }).click = async () => {
      const previous = page.current;
      const diff = formatDiff(previous.nodes, previous, null);
      return { diff, node: previous.nodes[0]!, probe: previous, settle: null };
    };
    const program: Program = {
      programId: 'p1',
      origin: 'https://app.example.com',
      steps: [
        { op: 'invoke', opId: 'button.go' },
        { op: 'invoke', opId: 'button.go' },
      ],
    };
    const report = await runner(page, memory).run(program);
    expect(report.ok).toBe(false);
    expect(report.error?.code).toBe('PAGE_STALLED');
  });
});
