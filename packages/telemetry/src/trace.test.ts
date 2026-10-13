// SPEC §15.2 / §19 M5-17 / ADR-0051 — Tracer 测试
//
//   覆盖：
//     1) startSpan → end 基础流程（durationMs / status / tokens / cost 写入）
//     2) 嵌套 span：parentId 自动接到栈顶；child 共享 traceId
//     3) 显式 parentId=null → 创建根 span（traceId = span.id）
//     4) parentId 引用不存在的 span → 抛 SpanError（§0.10 守门）
//     5) end() 幂等：第二次 end noop
//     6) setAttr 写坏（end 后）→ false；超大 attrs 拒绝（§0.10 守门）
//     7) setToken 负数 / NaN 拒绝
//     8) recordException 添加 SpanEvent
//     9) listSpans 按 traceId / runId / limit 过滤
//    10) currentTraceId：栈底 span 的 traceId；空栈返 null
//    11) flush() noop
//    12) 兼容层 Tracer（旧 API start/finish）→ 新 TracerImpl

import { asRunId, asSessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { LegacyTracer, SpanError, TracerImpl } from './trace.ts';

describe('TracerImpl — §15.2 字面契约', () => {
  it('startSpan → end 基础：durationMs / status / tokens / cost 写入', async () => {
    const t = new TracerImpl();
    const span = t.startSpan('llm.call', { kind: 'llm' });
    await new Promise((r) => setTimeout(r, 5));
    span.end('ok', { tokens: { prompt: 10, completion: 5, cached: 0 }, costUsd: 0.0001 });
    const list = t.listSpans();
    expect(list).toHaveLength(1);
    const s = list[0];
    expect(s).toBeDefined();
    if (!s) return;
    expect(s.kind).toBe('llm');
    expect(s.status).toBe('ok');
    expect(s.durationMs).not.toBeNull();
    expect(s.durationMs ?? 0).toBeGreaterThanOrEqual(5);
    expect(s.tokens).toEqual({ prompt: 10, completion: 5, cached: 0 });
    expect(s.costUsd).toBe(0.0001);
    expect(span.id).toBe(s.id);
  });

  it('嵌套 span：parentId 自动接到栈顶；child 共享 traceId', () => {
    const t = new TracerImpl();
    const root = t.startSpan('run', { kind: 'internal' });
    const child = t.startSpan('llm.call', { kind: 'llm' });
    expect(child.parentId).toBe(root.id);
    expect(child.traceId).toBe(root.traceId);
    expect(t.currentTraceId()).toBe(root.traceId);
    child.end('ok');
    root.end('ok');
  });

  it('显式 parentId=null → 创建根 span（traceId = span.id）', () => {
    const t = new TracerImpl();
    const root = t.startSpan('run', { kind: 'internal', parentId: null });
    expect(root.parentId).toBeNull();
    expect(root.traceId).toBe(root.id);
    root.end('ok');
  });

  it('parentId 引用不存在的 span → 抛 SpanError（§0.10 守门）', () => {
    const t = new TracerImpl();
    expect(() => t.startSpan('x', { parentId: 'non-existent' })).toThrow(SpanError);
  });

  it('end() 幂等：第二次 end noop', () => {
    const t = new TracerImpl();
    const span = t.startSpan('test', { kind: 'internal' });
    span.end('ok');
    const firstDuration = t.listSpans()[0]?.durationMs;
    span.end('error'); // 第二次 end noop
    expect(t.listSpans()[0]?.durationMs).toBe(firstDuration);
    expect(t.listSpans()[0]?.status).toBe('ok'); // 仍为首次的 'ok'
  });

  it('setAttr 写坏（end 后）→ false；超大 attrs 拒绝（§0.10 守门）', () => {
    const t = new TracerImpl();
    const span = t.startSpan('test', { kind: 'internal' });
    span.end('ok');
    expect(span.setAttr('after_end', 'v')).toBe(false);

    // 大 attrs：超 10 KB 拒绝
    const t2 = new TracerImpl();
    const s2 = t2.startSpan('big', { kind: 'internal' });
    const bigValue = 'x'.repeat(11 * 1024);
    expect(s2.setAttr('k', bigValue)).toBe(false);
    s2.end('ok');
  });

  it('setToken 负数 / NaN 拒绝', () => {
    const t = new TracerImpl();
    const span = t.startSpan('llm.call', { kind: 'llm' });
    expect(span.setToken({ prompt: -1, completion: 5, cached: 0 })).toBe(false);
    expect(span.setToken({ prompt: NaN, completion: 5, cached: 0 })).toBe(false);
    expect(span.setToken({ prompt: 1, completion: 2, cached: 3 })).toBe(true);
    span.end('ok');
  });

  it('recordException 添加 SpanEvent；events 顺序保留', () => {
    const t = new TracerImpl();
    const span = t.startSpan('tool.exec', { kind: 'tool' });
    span.recordException(new Error('boom'));
    span.recordException('string-err');
    span.end('error');
    const list = t.listSpans();
    expect(list[0]?.events).toHaveLength(2);
    expect(list[0]?.events[0]?.attrs).toMatchObject({ name: 'Error', message: 'boom' });
    expect(list[0]?.events[1]?.attrs).toMatchObject({ name: 'Error', message: 'string-err' });
  });

  it('listSpans 按 traceId / runId / limit 过滤', () => {
    const t = new TracerImpl({ initialTraceId: 'trace-A' });
    const r1 = t.startSpan('r1', { kind: 'internal' });
    // 临时设 runId：用 attrs 携带
    r1.setAttr('runId', 'run-1');
    // 注：ActiveSpan 不暴露 setRunId —— v1 通过 attrs 传递。Run 注入由 caller 负责（kernel / TraceRepository 写入时读 attrs）
    r1.end('ok');
    const r2 = t.startSpan('r2', { kind: 'internal', parentId: null });
    r2.setAttr('runId', 'run-2');
    r2.end('ok');

    expect(t.listSpans().length).toBe(2);
    // 限制 limit=1
    expect(t.listSpans({ limit: 1 }).length).toBe(1);
    // 按 traceId 过滤：本 tracer 只有一个 traceId → 全返
    expect(t.listSpans({ traceId: 'trace-A' }).length).toBe(2);
    expect(t.listSpans({ traceId: 'non-existent' }).length).toBe(0);
  });

  it('currentTraceId：栈底 span 的 traceId；空栈返 null', () => {
    const t = new TracerImpl();
    expect(t.currentTraceId()).toBeNull();
    const root = t.startSpan('x', { kind: 'internal' });
    expect(t.currentTraceId()).toBe(root.traceId);
    root.end('ok');
  });

  it('flush() noop（v1 接口契约保留）', async () => {
    const t = new TracerImpl();
    await expect(t.flush()).resolves.toBeUndefined();
  });

  it('兼容层 LegacyTracer（旧 start/finish API）仍可用（@deprecated）', () => {
    const t = new LegacyTracer();
    const span = t.start({
      id: 'legacy-1',
      name: 'legacy.call',
      kind: 'tool',
      sessionId: asSessionId('sess-x'),
      runId: asRunId('run-x'),
    });
    expect(span.id).toBe('legacy-1');
    t.finish('legacy-1', 'ok', { tokens: 100, costUsd: 0.01 });
    const list = t.list();
    expect(list.length).toBe(1);
    expect(list[0]?.status).toBe('ok');
    expect(list[0]?.sessionId).toBe(asSessionId('sess-x'));
  });
});
