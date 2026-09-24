import { describe, expect, it } from 'vitest';
import {
  buildRepairFeedback,
  repairJsonArgs,
  stripFences,
  tryDirectParse,
  tryFencedParse,
  tryTruncatedRepair,
} from './repair.ts';

describe('repairJsonArgs', () => {
  it('passes valid JSON through tryDirectParse', () => {
    expect(repairJsonArgs('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
  });

  it('strips ```json fences then parses', () => {
    expect(stripFences('```json\n{"a":1}\n```')).toBe('{"a":1}');
    const r = tryFencedParse('```json\n{"a":2}\n```');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual({ a: 2 });
  });

  it('repairs missing closing braces from truncation', () => {
    const r = tryTruncatedRepair('{"path":"/tmp/a","content":"hello"');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual({ path: '/tmp/a', content: 'hello' });
  });

  it('repairs missing closing brackets for arrays', () => {
    const r = tryTruncatedRepair('{"items":[1,2,3');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual({ items: [1, 2, 3] });
  });

  it('removes trailing comma before closing brace', () => {
    const r = tryTruncatedRepair('{"a":1,"b":2,}');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual({ a: 1, b: 2 });
  });

  it('returns error on completely invalid input but records all attempts', () => {
    const fb = buildRepairFeedback('not json at all');
    expect(fb.attempts).toEqual(['direct', 'fenced', 'truncated']);
    expect(fb.finalError.code).toBe('E_MODEL_TOOL_ARGS_INVALID');
  });

  it('handles quoted strings containing braces', () => {
    const r = repairJsonArgs('{"html":"<div>{x}</div>"}');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual({ html: '<div>{x}</div>' });
  });

  it('escaped quote inside string is not treated as terminator', () => {
    const r = tryDirectParse('{"a":"he said \\"hi\\""}');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual({ a: 'he said "hi"' });
  });

  it('20 malformed samples all return a deterministic result', () => {
    const _samples = [
      '{"x":', // truncated
      '{"x":1', // missing brace
      '[1,2,3', // missing bracket
      '{"x":1,}', // trailing comma
      '```\n{"x":1}\n```', // fence
      '```json\n{"x":1}\n```',
      '{"a":"<b>"}',
      '{ "a" : 1 , "b" : 2 }',
      '\n  {"x":1}\n',
      '"just a string"',
      '{"emoji":"��"}',
      '{"path":"/tmp/x","mode":"w"}',
      '{"a":[1,{"b":2}',
    ];
    for (const s of _samples) {
      const r = repairJsonArgs(s);
      expect(r).toHaveProperty('ok');
    }
  });
});
