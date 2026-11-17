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

function textbox(id: number, name: string): ProbeNode {
  return {
    id,
    kind: 'interactive',
    role: 'textbox',
    name,
    tag: 'input',
    path: `#t${id}`,
    bbox: { x: 10, y: 10, width: 120, height: 30 },
    actionable: true,
    reason: null,
    coveredBy: null,
    viewport: 'full',
    attrs: {},
  };
}

const probeA = makeProbe([button(1, 'Go')], 'A');
const probeB = makeProbe([button(2, 'Back')], 'B');
const formProbe = makeProbe([textbox(1, 'Email')], 'Form');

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

function buildFormMemory(): StateMachineMemory {
  const memory = emptyMemory('https://app.example.com');
  const state = createState({
    urlPattern: urlPatternOf(formProbe.url),
    ...fingerprint(formProbe),
    title: 'Form',
  });
  state.operations.push({
    opId: 'textbox.email',
    action: 'type',
    target: { role: 'textbox', name: 'Email', fallbackSelectors: [] },
    preconditions: [],
  });
  upsertState(memory, state);
  return memory;
}

class FakePage {
  current: ProbeResult;
  clicks: string[] = [];
  presses: string[] = [];
  types: string[] = [];
  clickMode: 'navigate' | 'noop' = 'navigate';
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

  private diffAgainstCurrent(): ReturnType<typeof formatDiff> {
    return formatDiff(this.current.nodes, this.current, null);
  }

  async click(target: TargetSpec): Promise<{
    diff: ReturnType<typeof formatDiff>;
    node: ProbeNode;
    probe: ProbeResult;
    settle: null;
  }> {
    this.clicks.push(target.name ?? '');
    const previous = this.current;
    if (this.clickMode === 'navigate' && target.name === 'Go') this.current = probeB;
    const diff = formatDiff(previous.nodes, this.current, null);
    return { diff, node: this.current.nodes[0]!, probe: this.current, settle: null };
  }

  async type(
    target: TargetSpec,
    text: string,
  ): Promise<{
    diff: ReturnType<typeof formatDiff>;
    node: ProbeNode;
    probe: ProbeResult;
    settle: null;
  }> {
    this.types.push(`${target.name ?? ''}:${text}`);
    return {
      diff: this.diffAgainstCurrent(),
      node: this.current.nodes[0]!,
      probe: this.current,
      settle: null,
    };
  }

  async press(key: string): Promise<{
    diff: ReturnType<typeof formatDiff>;
    probe: ProbeResult;
    settle: null;
  }> {
    this.presses.push(key);
    return { diff: this.diffAgainstCurrent(), probe: this.current, settle: null };
  }

  async scroll(): Promise<{
    diff: ReturnType<typeof formatDiff>;
    probe: ProbeResult;
    settle: null;
  }> {
    return { diff: this.diffAgainstCurrent(), probe: this.current, settle: null };
  }

  async waitForState(
    matches: (probe: ProbeResult) => boolean,
    _timeoutMs: number,
  ): Promise<{ matched: boolean; probe: ProbeResult }> {
    return { matched: matches(this.current), probe: this.current };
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
  options: { programStepStuck?: number; stallSnapshotCount?: number } = {},
): ProgramRunner {
  return new ProgramRunner({
    page: page as unknown as BrowserPage,
    memory,
    learner: makeLearner(memory),
    loopGuard: new LoopGuard({
      repeatActionWarn: 3,
      repeatActionAbort: 5,
      stallSnapshotCount: options.stallSnapshotCount ?? 2,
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

  it('hard-fails with ORIGIN_MISMATCH when the page origin differs from the program', async () => {
    const { memory } = buildMemory();
    const page = new FakePage(probeA);
    const program: Program = {
      programId: 'p1',
      origin: 'https://evil.example.com',
      steps: [{ op: 'invoke', opId: 'button.go' }],
    };
    const report = await runner(page, memory).run(program);
    expect(report.ok).toBe(false);
    expect(report.error?.code).toBe('ORIGIN_MISMATCH');
    expect(report.error?.recoverable).toBe(true);
    expect(page.clicks).toEqual([]);
  });

  it('bounded-retries a non-destructive no-op invoke and then raises PROGRAM_STUCK', async () => {
    const { memory, aId } = buildMemory();
    const page = new FakePage(probeA);
    page.clickMode = 'noop';
    const program: Program = {
      programId: 'p1',
      origin: 'https://app.example.com',
      steps: [{ op: 'invoke', opId: 'button.go' }],
    };
    const report = await runner(page, memory).run(program);
    expect(report.ok).toBe(false);
    expect(report.error?.code).toBe('PROGRAM_STUCK');
    expect(report.error?.recoverable).toBe(true);
    expect(page.clicks.length).toBe(3);
    const details = report.error?.details as Record<string, unknown>;
    expect(details['attempts']).toBe(3);
    expect(details['lastVerifiedStateId']).toBe(aId);
    expect(report.lastVerifiedStateId).toBe(aId);
  });

  it('stops stuck-recovery earlier when programStepStuck is small', async () => {
    const { memory } = buildMemory();
    const page = new FakePage(probeA);
    page.clickMode = 'noop';
    const program: Program = {
      programId: 'p1',
      origin: 'https://app.example.com',
      steps: [{ op: 'invoke', opId: 'button.go' }],
    };
    const report = await runner(page, memory, { programStepStuck: 2 }).run(program);
    expect(report.error?.code).toBe('PROGRAM_STUCK');
    expect(page.clicks.length).toBe(2);
  });

  it('never auto-retries destructive invokes', async () => {
    const { memory } = buildMemory();
    const go = memory.states[Object.keys(memory.states)[0]!]?.operations.find(
      (op) => op.opId === 'button.go',
    );
    if (go !== undefined) go.destructive = true;
    const page = new FakePage(probeA);
    page.clickMode = 'noop';
    const program: Program = {
      programId: 'p1',
      origin: 'https://app.example.com',
      steps: [{ op: 'invoke', opId: 'button.go' }],
    };
    const report = await runner(page, memory).run(program);
    expect(report.ok).toBe(true);
    expect(page.clicks.length).toBe(1);
    expect(report.warnings.join('\n')).toContain('未自动重试');
  });

  it('never auto-retries clicks without a memory anchor', async () => {
    const { memory } = buildMemory();
    const page = new FakePage(probeA);
    page.clickMode = 'noop';
    const program: Program = {
      programId: 'p1',
      origin: 'https://app.example.com',
      steps: [{ op: 'invoke', role: 'button', name: 'Go' }],
    };
    const report = await runner(page, memory).run(program);
    expect(report.ok).toBe(true);
    expect(page.clicks.length).toBe(1);
  });

  it('does not treat consecutive fills as page stall', async () => {
    const memory = buildFormMemory();
    const page = new FakePage(formProbe);
    const program: Program = {
      programId: 'p1',
      origin: 'https://app.example.com',
      steps: [
        { op: 'fill', opId: 'textbox.email', text: 'a@example.com' },
        { op: 'fill', opId: 'textbox.email', text: 'b@example.com' },
      ],
    };
    const report = await runner(page, memory).run(program);
    expect(report.ok).toBe(true);
    expect(page.types).toEqual(['Email:a@example.com', 'Email:b@example.com']);
  });

  it('still aborts with PAGE_STALLED when consecutive non-retryable visual actions change nothing', async () => {
    const { memory } = buildMemory();
    const page = new FakePage(probeA);
    const program: Program = {
      programId: 'p1',
      origin: 'https://app.example.com',
      steps: [
        { op: 'press', key: 'Enter' },
        { op: 'press', key: 'Tab' },
      ],
    };
    const report = await runner(page, memory).run(program);
    expect(report.ok).toBe(false);
    expect(report.error?.code).toBe('PAGE_STALLED');
  });
});

describe('ProgramRunner assertions', () => {
  const assertProbe = makeProbe(
    [
      { ...button(1, '提交'), attrs: { hasValue: false } },
      { ...button(2, '订阅'), attrs: { checked: true } },
      { ...button(3, '提交') },
      { ...button(4, '页脚链接'), viewport: 'outside' as const },
    ],
    'Assert',
  );

  function assertRunner(): { page: FakePage; memory: StateMachineMemory } {
    const { memory } = buildMemory();
    const page = new FakePage(assertProbe);
    return { page, memory };
  }

  it('passes assertNode and assertUrl on a matching page', async () => {
    const { page, memory } = assertRunner();
    const program: Program = {
      programId: 'p1',
      origin: 'https://app.example.com',
      steps: [
        { op: 'assertNode', role: 'button', name: '提交', minMatches: 2, maxMatches: 2 },
        { op: 'assertNode', role: 'button', name: '订阅', checked: true },
        { op: 'assertNode', role: 'button', name: '页脚链接', visible: false },
        { op: 'assertNode', role: 'button', name: '不存在', exists: false },
        { op: 'assertUrl', includes: '/app' },
      ],
    };
    const report = await runner(page, memory).run(program);
    expect(report.ok).toBe(true);
    expect(report.steps.map((step) => step.ok)).toEqual([true, true, true, true, true]);
  });

  it('fails hard assertions with ASSERT_FAILED, recoverable, and structured details', async () => {
    const { page, memory } = assertRunner();
    const program: Program = {
      programId: 'p1',
      origin: 'https://app.example.com',
      steps: [{ op: 'assertNode', role: 'button', name: '提交', checked: true }],
    };
    const report = await runner(page, memory).run(program);
    expect(report.ok).toBe(false);
    expect(report.error?.code).toBe('ASSERT_FAILED');
    expect(report.error?.recoverable).toBe(true);
    const details = report.error?.details as Record<string, unknown>;
    expect(details['matched']).toBe(2); // 两个同名按钮均不满足 checked
    const problems = details['problems'] as string[];
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.join(';')).toContain('checked');

    const urlProgram: Program = {
      programId: 'p2',
      origin: 'https://app.example.com',
      steps: [{ op: 'assertUrl', includes: '/orders' }],
    };
    const urlReport = await runner(assertRunner().page, assertRunner().memory).run(urlProgram);
    expect(urlReport.error?.code).toBe('ASSERT_FAILED');
  });

  it('soft assertions record failures into warnings without aborting the run', async () => {
    const { page, memory } = assertRunner();
    const program: Program = {
      programId: 'p1',
      origin: 'https://app.example.com',
      steps: [
        { op: 'assertUrl', includes: '/orders', soft: true },
        { op: 'assertNode', role: 'button', name: '提交', soft: true },
      ],
    };
    const report = await runner(page, memory).run(program);
    expect(report.ok).toBe(true);
    expect(report.warnings.join('\n')).toContain('soft-failed');
    expect(report.warnings.join('\n')).toContain('step 0');
    expect(report.steps[0]?.summary).toContain('soft-failed');
  });

  it('resolves assertNode by ref from the session refs table', async () => {
    const { page, memory } = assertRunner();
    const target = assertProbe.nodes[0]!;
    page.currentRefs.set('e1', target);
    const ok: Program = {
      programId: 'p1',
      origin: 'https://app.example.com',
      steps: [{ op: 'assertNode', ref: 'e1' }],
    };
    expect(
      await runner(page, memory)
        .run(ok)
        .then((report) => report.ok),
    ).toBe(true);

    const missing: Program = {
      programId: 'p2',
      origin: 'https://app.example.com',
      steps: [{ op: 'assertNode', ref: 'e404' }],
    };
    const failed = await runner(page, memory).run(missing);
    expect(failed.ok).toBe(false);
    expect(failed.error?.code).toBe('ASSERT_FAILED');
  });

  it('enforces match-count bounds', async () => {
    const { page, memory } = assertRunner();
    const program: Program = {
      programId: 'p1',
      origin: 'https://app.example.com',
      steps: [{ op: 'assertNode', role: 'button', name: '提交', minMatches: 3 }],
    };
    const report = await runner(page, memory).run(program);
    expect(report.ok).toBe(false);
    expect(report.error?.code).toBe('ASSERT_FAILED');
    const details = report.error?.details as Record<string, unknown>;
    expect(details['matched']).toBe(2);
    expect(JSON.stringify(details)).toContain('匹配数');
  });
});
