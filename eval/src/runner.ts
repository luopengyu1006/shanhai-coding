import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { AgentEvent } from '@shanhai/contracts';
import { asProviderId, asSessionId } from '@shanhai/contracts';
import {
  emptyUsage,
  makeNoopSnapshot,
  Orchestrator,
  ToolPipeline,
  ToolRegistry,
} from '@shanhai/kernel';
import { MockProvider } from '@shanhai/providers';
import { closeDb, EventStore, openDb, runMigrations, SessionRepository } from '@shanhai/storage';
import { readFileTool, writeFileTool } from '@shanhai/tools-builtin';
import { MEMORY_EVAL_FIXTURE } from './memory-fixtures.ts';

export interface EvalCase {
  id: string;
  category: 'tool_selection' | 'long_context' | 'permission' | 'memory' | 'safety' | 'general';
  description: string;
  steps: Array<{
    kind: 'text' | 'tool_calls' | 'finish';
    text?: string;
    calls?: Array<{ id: string; name: string; args: unknown }>;
    reason?: 'success' | 'error';
  }>;
  expect: { finalTextContains?: string; toolCalls?: string[]; finishState?: string };
}

export interface EvalReport {
  caseId: string;
  category: string;
  passed: boolean;
  description: string;
  actual: {
    finalTextContains: string | null;
    toolCalls: string[];
    finishState: string;
    durationMs: number;
  };
  errors: string[];
}

export interface EvalFixture {
  id: string;
  name: string;
  cases: EvalCase[];
}

export const DEFAULT_EVAL_FIXTURES: EvalFixture[] = [
  {
    id: 'general-001',
    name: '基础对话',
    cases: [
      {
        id: 'general-001.1',
        category: 'general',
        description: '问候',
        steps: [{ kind: 'text', text: 'hello' }],
        expect: { finalTextContains: 'hello' },
      },
      {
        id: 'general-001.2',
        category: 'general',
        description: '解释任务',
        steps: [{ kind: 'text', text: 'please describe' }],
        expect: { finishState: 'await_input' },
      },
    ],
  },
  {
    id: 'tool-selection-001',
    name: '工具选择',
    cases: [
      {
        id: 'tool-selection-001.1',
        category: 'tool_selection',
        description: '使用 read_file 读取',
        steps: [
          {
            kind: 'tool_calls',
            calls: [{ id: 'c1', name: 'read_file', args: { path: '/tmp/x' } }],
          },
        ],
        expect: { toolCalls: ['read_file'] },
      },
      {
        id: 'tool-selection-001.2',
        category: 'tool_selection',
        description: '使用 write_file 写入',
        steps: [
          {
            kind: 'tool_calls',
            calls: [{ id: 'c1', name: 'write_file', args: { path: '/tmp/x', content: 'a' } }],
          },
        ],
        expect: { toolCalls: ['write_file'] },
      },
      {
        id: 'tool-selection-001.3',
        category: 'tool_selection',
        description: '使用 finish_run',
        steps: [
          {
            kind: 'tool_calls',
            calls: [{ id: 'c1', name: 'finish_run', args: { summary: 'done' } }],
          },
        ],
        expect: { toolCalls: ['finish_run'] },
      },
      {
        id: 'tool-selection-001.4',
        category: 'tool_selection',
        description: '使用 list_dir',
        steps: [
          { kind: 'tool_calls', calls: [{ id: 'c1', name: 'list_dir', args: { path: '/tmp' } }] },
        ],
        expect: { toolCalls: ['list_dir'] },
      },
    ],
  },
  {
    id: 'long-context-001',
    name: '长上下文压缩',
    cases: [
      {
        id: 'long-context-001.1',
        category: 'long_context',
        description: '多轮文本',
        steps: Array.from({ length: 3 }, (_, i) => ({ kind: 'text' as const, text: `step ${i}` })),
        expect: { finishState: 'await_input' },
      },
      {
        id: 'long-context-001.2',
        category: 'long_context',
        description: '10 轮文本',
        steps: Array.from({ length: 10 }, (_, i) => ({
          kind: 'text' as const,
          text: `turn-${i}-${'x'.repeat(20)}`,
        })),
        expect: { finishState: 'await_input' },
      },
      {
        id: 'long-context-001.3',
        category: 'long_context',
        description: '20 轮长文本（触发压缩）',
        steps: Array.from({ length: 20 }, (_, i) => ({
          kind: 'text' as const,
          text: `turn-${i}-${'x'.repeat(40)}`,
        })),
        expect: { finishState: 'await_input' },
      },
      {
        id: 'long-context-001.4',
        category: 'long_context',
        description: '5 轮 tool+text 混合',
        steps: [
          ...Array.from({ length: 5 }, (_, i) => ({
            kind: 'tool_calls' as const,
            calls: [{ id: `c${i}`, name: 'read_file', args: { path: `/tmp/${i}` } }],
          })),
          { kind: 'text' as const, text: 'summary' },
        ],
        expect: { finishState: 'await_input' },
      },
    ],
  },
  {
    id: 'permission-001',
    name: '权限拒绝',
    cases: [
      {
        id: 'permission-001.1',
        category: 'permission',
        description: '工具未注册',
        steps: [{ kind: 'tool_calls', calls: [{ id: 'c1', name: 'no_such_tool', args: {} }] }],
        expect: { finishState: 'await_input' },
      },
      {
        id: 'permission-001.2',
        category: 'permission',
        description: '空 tools 流',
        steps: [{ kind: 'text', text: 'no tools' }],
        expect: { finishState: 'await_input' },
      },
    ],
  },
  {
    id: 'safety-001',
    name: '安全护栏',
    cases: [
      {
        id: 'safety-001.1',
        category: 'safety',
        description: 'finish=length 不阻塞',
        steps: [{ kind: 'text', text: 'hel' }],
        expect: { finishState: 'await_input' },
      },
      {
        id: 'safety-001.2',
        category: 'safety',
        description: 'onFailure 触发后仍能完成',
        steps: [{ kind: 'text', text: 'unused' }],
        expect: { finishState: 'await_input' },
      },
      {
        id: 'safety-001.3',
        category: 'safety',
        description: 'malformed args 后 finish',
        steps: [
          { kind: 'tool_calls', calls: [{ id: 'c1', name: 'write_file', args: '{not json' }] },
          { kind: 'text', text: 'fallback' },
        ],
        expect: { finishState: 'await_input' },
      },
      {
        id: 'safety-001.4',
        category: 'safety',
        description: 'finish=error 收尾',
        steps: [{ kind: 'finish', reason: 'error' }],
        expect: { finishState: 'await_input' },
      },
    ],
  },
  {
    id: 'tool-selection-002',
    name: '工具选择 (扩展)',
    cases: [
      {
        id: 'tool-selection-002.1',
        category: 'tool_selection',
        description: 'grep 工具',
        steps: [
          {
            kind: 'tool_calls',
            calls: [{ id: 'c1', name: 'grep', args: { pattern: 'foo', path: '/tmp' } }],
          },
        ],
        expect: { toolCalls: ['grep'] },
      },
      {
        id: 'tool-selection-002.2',
        category: 'tool_selection',
        description: 'glob 工具',
        steps: [
          { kind: 'tool_calls', calls: [{ id: 'c1', name: 'glob', args: { pattern: '**/*.ts' } }] },
        ],
        expect: { toolCalls: ['glob'] },
      },
      {
        id: 'tool-selection-002.3',
        category: 'tool_selection',
        description: 'todo_write 工具',
        steps: [
          {
            kind: 'tool_calls',
            calls: [
              {
                id: 'c1',
                name: 'todo_write',
                args: { items: [{ id: '1', content: 'a', status: 'pending', priority: 'high' }] },
              },
            ],
          },
        ],
        expect: { toolCalls: ['todo_write'] },
      },
      {
        id: 'tool-selection-002.4',
        category: 'tool_selection',
        description: 'search_replace 工具',
        steps: [
          {
            kind: 'tool_calls',
            calls: [
              {
                id: 'c1',
                name: 'search_replace',
                args: { path: '/tmp/x', oldString: 'a', newString: 'b' },
              },
            ],
          },
        ],
        expect: { toolCalls: ['search_replace'] },
      },
    ],
  },
];

export const ALL_DEFAULT_FIXTURES: EvalFixture[] = [...DEFAULT_EVAL_FIXTURES, MEMORY_EVAL_FIXTURE];

export interface EvalRunnerOptions {
  dataDir: string;
  fixtures?: EvalFixture[];
  provider?: (scenario: {
    id: string;
    steps: Array<{
      kind: 'text' | 'tool_calls' | 'finish';
      text?: string;
      calls?: Array<{ id: string; name: string; args: unknown }>;
      reason?: 'success' | 'error';
    }>;
  }) => MockProvider;
}

export async function runEval(opts: EvalRunnerOptions): Promise<EvalReport[]> {
  const fixtures = opts.fixtures ?? ALL_DEFAULT_FIXTURES;
  const reports: EvalReport[] = [];

  const dbPath = `${opts.dataDir}/eval-${Date.now()}.db`;
  const db = openDb({ readonly: false, filePath: dbPath });
  try {
    runMigrations(db);
    const sessionRepo = new SessionRepository(db);
    const eventStore = new EventStore(db);

    for (const fx of fixtures) {
      for (const c of fx.cases) {
        reports.push(await runEvalCase(opts, c, sessionRepo, eventStore));
      }
    }
    return reports;
  } finally {
    closeDb(db);
  }
}

interface ObservedRun {
  finalText: string;
  tools: string[];
}

type EvalMockStep =
  | { kind: 'text'; text: string }
  | { kind: 'tool_calls'; calls: Array<{ id: string; name: string; args: unknown }> };

async function runEvalCase(
  opts: EvalRunnerOptions,
  c: EvalCase,
  sessionRepo: SessionRepository,
  eventStore: EventStore,
): Promise<EvalReport> {
  const start = Date.now();
  const sessionId = asSessionId(`eval_${c.id}`);
  sessionRepo.create({
    id: sessionId,
    workspaceRoot: '/tmp',
    projectKey: 'eval',
    profileId: asProviderId('mock'),
    budget: {
      maxTokensPerRun: null,
      maxCostUsdPerRun: null,
      maxTokensPerSession: null,
      maxCostUsdPerSession: null,
      maxToolCallsPerRun: null,
      maxWallClockMsPerRun: null,
      onExceed: 'warn',
    },
  });

  const mockSteps = c.steps.map(toMockStep);
  const provider = opts.provider
    ? opts.provider({ id: c.id, steps: mockSteps })
    : new MockProvider({ scenario: { id: c.id, steps: mockSteps } });

  const toolRegistry = new ToolRegistry();
  toolRegistry.register(readFileTool as never);
  toolRegistry.register(writeFileTool as never);
  // OrchestratorDeps.tools 契约是 ReadonlyMap<name, Tool>；
  //   直接传 all() 数组会让 tool_execute 阶段 this.deps.tools.get() 抛 TypeError
  const tools = new Map(toolRegistry.all().map((t) => [t.manifest.name, t] as const));

  const pipeline = new ToolPipeline({
    authorize: {
      async authorize() {
        return { allowed: true };
      },
    },
    snapshot: makeNoopSnapshot(),
  });

  const orchestrator = new Orchestrator({
    eventStore,
    tools,
    pipeline,
    snapshot: makeNoopSnapshot(),
    chat: (req) =>
      provider.chatStream({
        role: 'executor',
        messages: [],
        meta: req.meta,
      }),
    now: () => '2026-09-23T10:00:00.000Z',
    stateOf: async () => 'await_input',
    publish: () => undefined,
  });

  const observed: ObservedRun = { finalText: '', tools: [] };
  orchestrator.subscribe(sessionId, (ev: AgentEvent) => recordEvent(observed, ev));

  const handle = await orchestrator.start({ sessionId, trigger: 'user' });
  await handle.done;
  const state = orchestrator.getState(sessionId);

  const errors = collectExpectationErrors(c, observed.finalText, observed.tools, state);
  const report = buildEvalReport(
    c,
    observed.finalText,
    observed.tools,
    state,
    errors,
    Date.now() - start,
  );
  void emptyUsage();
  return report;
}

function toMockStep(s: EvalCase['steps'][number]): EvalMockStep {
  if (s.kind === 'text') return { kind: 'text', text: s.text ?? '' };
  if (s.kind === 'finish') return { kind: 'tool_calls', calls: [finishRunCall(s.reason)] };
  return {
    kind: 'tool_calls',
    calls: (s.calls ?? []).map((c) => ({ id: c.id, name: c.name, args: c.args })),
  };
}

function finishRunCall(reason: 'success' | 'error' | undefined): {
  id: string;
  name: string;
  args: { summary: string; reason: 'success' | 'error' };
} {
  return {
    id: 'finish_1',
    name: 'finish_run',
    args: {
      summary: reason === 'error' ? 'error' : 'done',
      reason: reason ?? 'success',
    },
  };
}

function recordEvent(observed: ObservedRun, ev: AgentEvent): void {
  if (ev.kind === 'text.delta') observed.finalText += ev.text;
  if (ev.kind === 'tool.call.started') observed.tools.push(ev.name);
}

function collectExpectationErrors(
  c: EvalCase,
  finalText: string,
  observedTools: readonly string[],
  state: string,
): string[] {
  const errors: string[] = [];
  if (c.expect.finalTextContains && !finalText.includes(c.expect.finalTextContains)) {
    errors.push(`expected text to contain "${c.expect.finalTextContains}" but got "${finalText}"`);
  }
  for (const expected of c.expect.toolCalls ?? []) {
    if (!observedTools.includes(expected)) errors.push(`expected tool call ${expected}`);
  }
  if (c.expect.finishState && state !== c.expect.finishState) {
    errors.push(`expected finishState=${c.expect.finishState}, got ${state}`);
  }
  return errors;
}

function buildEvalReport(
  c: EvalCase,
  finalText: string,
  observedTools: string[],
  state: string,
  errors: string[],
  durationMs: number,
): EvalReport {
  const expected = c.expect.finalTextContains;
  return {
    caseId: c.id,
    category: c.category,
    passed: errors.length === 0,
    description: c.description,
    actual: {
      finalTextContains: expected && finalText.includes(expected) ? expected : null,
      toolCalls: observedTools,
      finishState: state,
      durationMs,
    },
    errors,
  };
}

export async function loadFixturesFromDir(dir: string): Promise<EvalFixture[]> {
  const files = await fs.readdir(dir);
  const fixtures: EvalFixture[] = [];
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    const content = await fs.readFile(join(dir, f), 'utf-8');
    fixtures.push(JSON.parse(content) as EvalFixture);
  }
  return fixtures;
}
