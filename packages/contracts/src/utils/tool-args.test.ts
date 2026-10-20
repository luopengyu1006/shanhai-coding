import { describe, expect, it } from 'vitest';
import {
  appendToolArgsFragment,
  extractCompleteJsonObject,
  parseToolArgsText,
  unpackRawArgs,
} from './tool-args.ts';

describe('appendToolArgsFragment', () => {
  it('appends standard incremental fragments', () => {
    let buffer = '';
    for (const fragment of ['{"comm', 'and":', '"ls"', '}']) {
      buffer = appendToolArgsFragment(buffer, fragment).next;
    }
    expect(JSON.parse(buffer)).toEqual({ command: 'ls' });
  });

  it('replaces cumulative snapshots instead of appending them', () => {
    const snapshots = ['{"command": "ls', '{"command": "ls -la', '{"command": "ls -la"}'];
    let buffer = '';
    const emitted: string[] = [];
    for (const snapshot of snapshots) {
      const step = appendToolArgsFragment(buffer, snapshot);
      buffer = step.next;
      emitted.push(step.emitted);
    }
    expect(JSON.parse(buffer)).toEqual({ command: 'ls -la' });
    expect(emitted).toEqual(['{"command": "ls', ' -la', '"}']);
  });

  it('ignores duplicated snapshots', () => {
    const step = appendToolArgsFragment('{"a":1}', '{"a":1}');
    expect(step.next).toBe('{"a":1}');
    expect(step.emitted).toBe('');
  });
});

describe('parseToolArgsText', () => {
  it('parses standard JSON', () => {
    expect(parseToolArgsText('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
  });

  it('treats empty input as no-arg object', () => {
    expect(parseToolArgsText('   ')).toEqual({ ok: true, value: {} });
  });

  it('recovers the last complete object from cumulative fragments', () => {
    const raw = '{"a":1{"a":1, "b":2{"a":1, "b":2, "c":3}';
    expect(parseToolArgsText(raw)).toEqual({ ok: true, value: { a: 1, b: 2, c: 3 } });
  });

  it('recovers when escaped quotes desynchronise string state', () => {
    // 真实 MiniMax 分片：第一片在字符串中间被截断，第二片重发累积快照。
    const raw =
      '{"command": "cd /d \\"d:/repo' +
      '{"command": "cd /d \\"d:/repo\\" && tar tf src.tar 2>/dev/null | grep -i \\"X\\" | head -20"}';
    const parsed = parseToolArgsText(raw);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value).toEqual({
        command: 'cd /d "d:/repo" && tar tf src.tar 2>/dev/null | grep -i "X" | head -20',
      });
    }
  });

  it('extractCompleteJsonObject returns null for unparseable input', () => {
    expect(extractCompleteJsonObject('not json at all')).toEqual({ ok: false });
  });

  it('repairs a stream truncated before the final closing brace', () => {
    expect(parseToolArgsText('{"command": "ls -la"')).toEqual({
      ok: true,
      value: { command: 'ls -la' },
    });
  });
});

describe('unpackRawArgs', () => {
  it('unpacks a __raw envelope', () => {
    expect(unpackRawArgs({ __raw: '{"command":"ls"}' })).toEqual({ command: 'ls' });
  });

  it('prefers explicit top-level fields over __raw', () => {
    expect(unpackRawArgs({ __raw: '{"command":"ls"}', command: 'pwd' })).toEqual({
      command: 'pwd',
    });
  });

  it('leaves non-envelope input untouched', () => {
    const input = { command: 'ls' };
    expect(unpackRawArgs(input)).toBe(input);
  });

  it('keeps the envelope when raw cannot be parsed', () => {
    const input = { __raw: '{{{' };
    expect(unpackRawArgs(input)).toBe(input);
  });

  it('unwraps nested object / string envelopes (multi-layer __raw)', () => {
    // 真实日志形态：{"__raw": {"__raw": "{\"command\": \"ls -la\""}（最后一个 } 被截断）
    const raw = '{"__raw": {"__raw": "{\\"command\\": \\"ls -la\\""}';
    expect(unpackRawArgs({ __raw: raw })).toEqual({ command: 'ls -la' });
  });
});
