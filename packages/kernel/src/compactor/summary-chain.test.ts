import type { CompactInput, CompactorOutput, Message, PreservedFact } from '@shanhai/contracts';
import { asMessageId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import type { PyramidSummary } from './summary-chain.ts';
import {
  compactTurn,
  emptyChain,
  mergeL1,
  mergeL2,
  mergeStageSummariesIntoL2,
  totalChainTokens,
  updateL3Incremental,
} from './summary-chain.ts';

function makeL1(text: string): PyramidSummary {
  return {
    level: 1,
    summary: `[L1 轮次摘要] ${text}`,
    tokens: Math.ceil(text.length / 3.6),
    preservedFacts: [],
    sourceMessageIds: [asMessageId('m1')],
    supersededMessageIds: [],
    confidence: 0.8,
  };
}

describe('summary chain (M2-01)', () => {
  it('emptyChain starts with all nulls/empty', () => {
    const c = emptyChain();
    expect(c.l3).toBeNull();
    expect(c.l2).toEqual([]);
    expect(c.l1).toEqual([]);
  });

  it('totalChainTokens sums l3 + l2 + l1', () => {
    const c = emptyChain();
    c.l3 = { ...makeL1('x'), level: 3 } as PyramidSummary;
    c.l2 = [makeL1('a'), makeL1('b')];
    c.l1 = [makeL1('c')];
    expect(totalChainTokens(c)).toBeGreaterThan(0);
  });

  it('mergeL1 keeps latest maxL1Count', () => {
    let l1: PyramidSummary[] = [];
    for (let i = 0; i < 25; i += 1) l1 = mergeL1(l1, makeL1(`s${i}`), 20);
    expect(l1.length).toBe(20);
    expect(l1[l1.length - 1]?.summary).toContain('s24');
  });

  it('mergeL2 keeps latest maxL2Count', () => {
    let l2: PyramidSummary[] = [];
    for (let i = 0; i < 12; i += 1) l2 = mergeL2(l2, makeL1(`s${i}`), 8);
    expect(l2.length).toBe(8);
  });

  it('updateL3Incremental produces prefixed summary', async () => {
    const fn = async (params: {
      previousSummary: string | null;
      previousFacts: PreservedFact[];
      newTurnSummary: string;
      newFacts: PreservedFact[];
      sessionGoal: string;
    }) => ({
      summary: `${params.previousSummary ?? '(initial)'} → ${params.newTurnSummary}`,
      preservedFacts: [...params.previousFacts, ...params.newFacts],
      confidence: 0.9,
    });
    const out = await updateL3Incremental({
      previousL3: null,
      previousFacts: [],
      newTurnSummary: 'now we know',
      newFacts: [{ kind: 'decision', text: 'use pnpm', refs: [] }],
      newSessionGoal: 'build',
      compactorL3Update: fn,
    });
    expect(out.summary.startsWith('[L3 全局摘要]')).toBe(true);
    expect(out.preservedFacts.some((f) => f.kind === 'decision')).toBe(true);
  });

  it('compactTurn wraps output with [L1 轮次摘要]', async () => {
    const summarizer: (i: CompactInput) => Promise<CompactorOutput> = async (i) => ({
      summary: `summarized ${i.messages.length}`,
      tokens: 10,
      preservedFacts: [],
      droppedMessageIds: i.messages.map((m) => String(m.id)),
      confidence: 0.7,
    });
    const messages: Message[] = [
      {
        id: asMessageId('m1'),
        role: 'user',
        parts: [{ type: 'text', text: 'hi' }],
        tokens: 1,
        createdAt: '2026-09-23T10:00:00.000Z',
        compactionLevel: 0,
        meta: {},
      },
    ];
    const out = await compactTurn({ messages, sessionGoal: 'goal', level: 1, summarizer });
    expect(out.summary.startsWith('[L1 轮次摘要]')).toBe(true);
    expect(out.supersededMessageIds).toContain('m1');
  });

  it('mergeStageSummariesIntoL2 produces L2 summary from L1s', async () => {
    const summarizer: (i: CompactInput) => Promise<CompactorOutput> = async (i) => ({
      summary: `stage=${i.messages.length}`,
      tokens: 5,
      preservedFacts: [],
      droppedMessageIds: [],
      confidence: 0.8,
    });
    const l1s = [makeL1('a'), makeL1('b'), makeL1('c')];
    const l2 = await mergeStageSummariesIntoL2(l1s, 'g', summarizer);
    expect(l2.summary.startsWith('[L2 阶段摘要]')).toBe(true);
  });

  it('mergeStageSummariesIntoL2 returns empty placeholder when no L1s', async () => {
    const summarizer: (i: CompactInput) => Promise<CompactorOutput> = async () => ({
      summary: 'unused',
      tokens: 0,
      preservedFacts: [],
      droppedMessageIds: [],
      confidence: 1,
    });
    const out = await mergeStageSummariesIntoL2([], 'g', summarizer);
    expect(out.summary).toContain('(空)');
  });
});
