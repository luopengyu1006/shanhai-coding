import { describe, expect, it } from 'vitest';
import { stripAnsi, terminalSnapshotTail } from './ansi.ts';

describe('stripAnsi (ADR-0094)', () => {
  it('strips CSI color / cursor sequences', () => {
    expect(stripAnsi('\u001b[31mred\u001b[0m plain')).toBe('red plain');
    expect(stripAnsi('\u001b[2J\u001b[Hcleared')).toBe('cleared');
    expect(stripAnsi('a\u001b[1;33mbold\u001b[0mb')).toBe('aboldb');
  });

  it('strips OSC title sequences (BEL and ST terminated)', () => {
    expect(stripAnsi('\u001b]0;title\u0007body')).toBe('body');
    expect(stripAnsi('\u001b]0;title\u001b\\body')).toBe('body');
  });

  it('converts CRLF, drops lone CR, keeps LF and TAB, strips other C0', () => {
    expect(stripAnsi('a\r\nb')).toBe('a\nb');
    expect(stripAnsi('a\rb')).toBe('ab');
    expect(stripAnsi('a\u0007b')).toBe('ab');
    expect(stripAnsi('a\tb')).toBe('a\tb');
  });

  it('collapses 3+ blank lines to one', () => {
    expect(stripAnsi('x\n\n\n\ny')).toBe('x\n\ny');
  });

  it('keeps CJK text intact', () => {
    expect(stripAnsi('\u001b[32m中文输出\u001b[0m，无转义')).toBe('中文输出，无转义');
  });
});

describe('terminalSnapshotTail (ADR-0094)', () => {
  it('returns whole text when under limit', () => {
    expect(terminalSnapshotTail('abc', 100)).toBe('abc');
  });

  it('trims to the tail and starts on a line boundary', () => {
    const text = 'one\ntwo\nthree\nfour';
    const tail = terminalSnapshotTail(text, 8);
    // 尾部 8 字符落在 'three' 行中 → 扩到该行行首（单行扩展，预算语义）；
    //   更早的行（two）超出尾部范围，不纳入。
    expect(tail.startsWith('three')).toBe(true);
    expect(tail).toBe('three\nfour');
  });

  it('strips ansi before trimming', () => {
    const text = '\u001b[31mline1\u001b[0m\nline2';
    expect(terminalSnapshotTail(text, 100)).toBe('line1\nline2');
  });
});
