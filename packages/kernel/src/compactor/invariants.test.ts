import type { Message } from '@shanhai/contracts';
import { asMessageId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  checkInvariants,
  chooseSafeCompactionRange,
  findOpenToolCalls,
  isValidOpenAiSequence,
} from './invariants.ts';

function mk(
  role: 'user' | 'assistant' | 'tool' | 'system',
  parts: Array<Record<string, unknown>>,
  ts = '2026-09-23T10:00:00.000Z',
): Message {
  return {
    id: asMessageId(`m_${Math.random().toString(36).slice(2, 8)}`),
    role,
    parts: parts as never,
    tokens: 1,
    createdAt: ts,
    compactionLevel: 0,
    meta: {},
  };
}

describe('compaction invariants (M2-02)', () => {
  it('flags open tool_use without matching tool_result', () => {
    const msgs: Message[] = [
      mk('user', [{ type: 'text', text: 'hi' }]),
      mk('assistant', [{ type: 'tool_use', id: 'tc1', name: 'read_file', input: {} }]),
    ];
    const r = checkInvariants({ messages: msgs, protectRecentTurns: 3 });
    expect(r.ok).toBe(false);
    expect(r.violations.some((v) => v.code === 'open_tool_call_pair')).toBe(true);
  });

  it('passes when tool_use and tool_result pair correctly', () => {
    const msgs: Message[] = [
      mk('user', [{ type: 'text', text: 'hi' }]),
      mk('assistant', [{ type: 'tool_use', id: 'tc1', name: 'read_file', input: {} }]),
      mk('tool', [
        {
          type: 'tool_result',
          toolCallId: 'tc1',
          content: { kind: 'inline', text: 'ok' },
          isError: false,
        },
      ]),
      mk('assistant', [{ type: 'text', text: 'done' }]),
    ];
    const r = checkInvariants({ messages: msgs, protectRecentTurns: 3 });
    expect(r.violations.filter((v) => v.code === 'open_tool_call_pair')).toEqual([]);
  });

  it('flags orphan tool_result (no matching tool_use)', () => {
    const msgs: Message[] = [
      mk('user', [{ type: 'text', text: 'hi' }]),
      mk('tool', [
        {
          type: 'tool_result',
          toolCallId: 'ghost',
          content: { kind: 'inline', text: 'x' },
          isError: false,
        },
      ]),
    ];
    const r = checkInvariants({ messages: msgs, protectRecentTurns: 3 });
    expect(r.violations.some((v) => v.code === 'orphan_tool_result')).toBe(true);
  });

  it('flags tool message not preceded by assistant tool_use', () => {
    const msgs: Message[] = [
      mk('user', [{ type: 'text', text: 'hi' }]),
      mk('assistant', [{ type: 'text', text: 'no tool call' }]),
      mk('tool', [
        {
          type: 'tool_result',
          toolCallId: 'tc1',
          content: { kind: 'inline', text: 'x' },
          isError: false,
        },
      ]),
    ];
    const r = checkInvariants({ messages: msgs, protectRecentTurns: 3 });
    expect(r.violations.some((v) => v.code === 'mixed_tool_use_without_assistant')).toBe(true);
  });

  it('protects last N turns even if compactionLevel set elsewhere', () => {
    const msgs: Message[] = [];
    for (let i = 0; i < 10; i += 1) {
      msgs.push(mk(i % 2 === 0 ? 'user' : 'assistant', [{ type: 'text', text: `x${i}` }]));
    }
    const lastIdx = msgs.length - 1;
    if (lastIdx < 0) throw new Error('expected non-empty msgs');
    const last = msgs[lastIdx];
    if (!last) throw new Error('expected msgs[lastIdx] to exist');
    msgs[lastIdx] = { ...last, compactionLevel: 1 };
    const r = checkInvariants({ messages: msgs, protectRecentTurns: 3 });
    expect(r.violations.some((v) => v.code === 'protected_recent_turn')).toBe(true);
  });

  it('chooseSafeCompactionRange excludes protected recent turns', () => {
    const msgs: Message[] = [];
    for (let i = 0; i < 20; i += 1)
      msgs.push(mk(i % 2 === 0 ? 'user' : 'assistant', [{ type: 'text', text: `m${i}` }]));
    const r = chooseSafeCompactionRange({
      messages: msgs,
      protectRecentTurns: 3,
      desiredDropCount: 5,
    });
    expect(r).not.toBeNull();
    if (r) {
      for (const id of r.targetMessageIds) {
        const msg = msgs.find((m) => m.id === id);
        if (!msg) throw new Error(`expected msg with id=${id}`);
        const idx = msgs.indexOf(msg);
        expect(msgs.length - idx).toBeGreaterThan(6);
      }
    }
  });

  it('isValidOpenAiSequence is false when tool_use is unpaired', () => {
    const msgs: Message[] = [
      mk('user', [{ type: 'text', text: 'hi' }]),
      mk('assistant', [{ type: 'tool_use', id: 'a', name: 'x', input: {} }]),
    ];
    expect(isValidOpenAiSequence(msgs)).toBe(false);
  });

  it('isValidOpenAiSequence is true when all paired', () => {
    const msgs: Message[] = [
      mk('user', [{ type: 'text', text: 'hi' }]),
      mk('assistant', [{ type: 'tool_use', id: 'a', name: 'x', input: {} }]),
      mk('tool', [
        {
          type: 'tool_result',
          toolCallId: 'a',
          content: { kind: 'inline', text: 'ok' },
          isError: false,
        },
      ]),
      mk('assistant', [{ type: 'text', text: 'done' }]),
    ];
    expect(isValidOpenAiSequence(msgs)).toBe(true);
  });

  it('findOpenToolCalls returns open and orphans separately', () => {
    const msgs: Message[] = [
      mk('assistant', [{ type: 'tool_use', id: 'a', name: 'x', input: {} }]),
      mk('tool', [
        {
          type: 'tool_result',
          toolCallId: 'b',
          content: { kind: 'inline', text: 'y' },
          isError: false,
        },
      ]),
    ];
    const r = findOpenToolCalls(msgs);
    expect(r.open.map((u) => u.toolCallId)).toEqual(['a']);
    expect(r.orphans.map((o) => o.toolCallId)).toEqual(['b']);
  });

  it('empty messages return ok with no violations', () => {
    const r = checkInvariants({ messages: [], protectRecentTurns: 3 });
    expect(r.ok).toBe(true);
  });
});
