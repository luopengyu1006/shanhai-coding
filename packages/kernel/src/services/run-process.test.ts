/**
 * §Run-process — 「运行过程」裁剪与摘要纯函数单测。
 *
 *   覆盖两条主线：
 *     1) 摘要统计（思考字数）—— 裁剪前算，且能按 run 分开；
 *     2) 裁剪 —— 思维链 / 工具输出被置空，正文保留。
 *
 *   §Run-process-simplify：**明细装配（轮次划分 / 工具回填）已移到 renderer**，
 *     由 store 的 assembleRunProcessDetail 走 reducer 路径完成 ——
 *     主进程与 renderer 不再各写一份装配逻辑。
 *     对应的测试见 apps/renderer/src/store/session-store.run-process.test.ts。
 */

import { describe, expect, it } from 'vitest';
import {
  computeRunSummaries,
  extractMessageReasoning,
  type RunProcessEvent,
  trimEventsForSummary,
} from './run-process.ts';

// ───── 测试夹具 ────────────────────────────────────────────────────────────────

function ev(
  type: string,
  payload: unknown,
  opts: { seq?: number; runId?: string | null } = {},
): RunProcessEvent {
  return {
    seq: opts.seq ?? 1,
    type,
    payload,
    runId: opts.runId ?? 'r1',
    at: '2026-01-01T00:00:00.000Z',
  };
}

function assistantMsg(parts: unknown[]): Record<string, unknown> {
  return { role: 'assistant', parts };
}

function msgEvent(runId: string, parts: unknown[], seq: number): RunProcessEvent {
  return ev('message.appended', { runId, message: assistantMsg(parts) }, { seq, runId });
}

// ───── 摘要 ────────────────────────────────────────────────────────────────────

describe('§Run-process computeRunSummaries — 思考字数摘要', () => {
  it('按 run 分别统计思考字数', () => {
    const events = [
      msgEvent('r1', [{ type: 'reasoning', text: '一二三四五' }], 1),
      msgEvent('r2', [{ type: 'reasoning', text: 'abc' }], 2),
      msgEvent('r1', [{ type: 'reasoning', text: '6789' }], 3),
    ];
    const out = computeRunSummaries(events);
    const byRun = new Map(out.map((s) => [s.runId, s.reasoningChars]));
    expect(byRun.get('r1')).toBe(9);
    expect(byRun.get('r2')).toBe(3);
  });

  it('只统计 assistant 消息（user 消息不计入）', () => {
    const events = [
      ev(
        'message.appended',
        { runId: 'r1', message: { role: 'user', parts: [{ type: 'text', text: '你好' }] } },
        { seq: 1 },
      ),
    ];
    expect(computeRunSummaries(events)).toEqual([]);
  });

  it('正文里内联的 think 块也计入字数', () => {
    const events = [msgEvent('r1', [{ type: 'text', text: '<thinking>思考中</thinking>正文' }], 1)];
    const out = computeRunSummaries(events);
    expect(out[0]?.reasoningChars).toBe(3);
  });
});

// ───── 裁剪 ────────────────────────────────────────────────────────────────────

describe('§Run-process trimEventsForSummary — 摘要模式裁剪', () => {
  it('reasoning part 正文置空，但 part 结构保留', () => {
    const events = [msgEvent('r1', [{ type: 'reasoning', text: '很长的思维链' }], 1)];
    const trimmed = trimEventsForSummary(events);
    const payload = trimmed[0]?.payload as { message: { parts: Array<{ text: string }> } };
    expect(payload.message.parts[0]?.text).toBe('');
  });

  it('正文 text part 保留（只剥掉内联 think 块）', () => {
    const events = [
      msgEvent('r1', [{ type: 'text', text: '<thinking>思考</thinking>可见正文' }], 1),
    ];
    const trimmed = trimEventsForSummary(events);
    const payload = trimmed[0]?.payload as { message: { parts: Array<{ text: string }> } };
    expect(payload.message.parts[0]?.text).toBe('可见正文');
  });

  it('工具结果文本置空（体积大头）', () => {
    const events = [
      ev(
        'tool.call.completed',
        { toolCallId: 'tc1', result: { kind: 'inline', text: '巨大的文件内容' } },
        { seq: 1 },
      ),
    ];
    const trimmed = trimEventsForSummary(events);
    const payload = trimmed[0]?.payload as { result: { text: string } };
    expect(payload.result.text).toBe('');
  });

  it('tool.call.requested 保留（工具名 + 参数要渲染工具行）', () => {
    const events = [
      ev(
        'tool.call.requested',
        { toolCallId: 'tc1', name: 'read_file', input: { path: 'a.ts' } },
        { seq: 1 },
      ),
    ];
    const trimmed = trimEventsForSummary(events);
    expect(trimmed[0]?.payload).toEqual({
      toolCallId: 'tc1',
      name: 'read_file',
      input: { path: 'a.ts' },
    });
  });

  it('裁剪后体积显著变小（思维链 + 工具输出都不见了）', () => {
    const big = 'x'.repeat(10000);
    const events = [
      msgEvent('r1', [{ type: 'reasoning', text: big }], 1),
      ev(
        'tool.call.completed',
        { toolCallId: 'tc1', result: { kind: 'inline', text: big } },
        { seq: 2 },
      ),
    ];
    const before = JSON.stringify(events).length;
    const after = JSON.stringify(trimEventsForSummary(events)).length;
    expect(after).toBeLessThan(before / 10);
  });
});

// ───── 小工具 ──────────────────────────────────────────────────────────────────

describe('§Run-process extractMessageReasoning', () => {
  it('reasoning part + 内联 think 块都算思考', () => {
    const msg = assistantMsg([
      { type: 'reasoning', text: '  独立思维链  ' },
      { type: 'text', text: '<thinking>内联思考</thinking>正文' },
    ]);
    const out = extractMessageReasoning(msg);
    expect(out).toContain('独立思维链');
    expect(out).toContain('内联思考');
  });

  it('没有思考 → 空串', () => {
    expect(extractMessageReasoning(assistantMsg([{ type: 'text', text: '纯正文' }]))).toBe('');
  });
});
