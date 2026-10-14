import { describe, expect, it } from 'vitest';
import {
  buildHistoryForSend,
  cryptoRandomId,
  DEV_FAKE_REPLY,
  makeMessage,
} from './useShanhaiActions.ts';

describe('useShanhaiActions helpers', () => {
  it('cryptoRandomId 返回 16 字符 hex', () => {
    const id = cryptoRandomId();
    expect(id).toMatch(/^[0-9a-f]{16}$/);
  });

  it('makeMessage 构造正确的 message 形状', () => {
    const m = makeMessage('user', '你好');
    expect(m.role).toBe('user');
    expect(m.text).toBe('你好');
    expect(m.id).toMatch(/^user-[0-9a-f]{16}$/);
    expect(typeof m.timestamp).toBe('string');
  });

  it('DEV_FAKE_REPLY 对「你好」返回包含「烛龙」+「dev mock」', () => {
    const r = DEV_FAKE_REPLY('你好');
    expect(r).toContain('烛龙');
    expect(r.toLowerCase()).toContain('dev mock');
  });

  it('DEV_FAKE_REPLY 对任意文本回一段说明', () => {
    const r = DEV_FAKE_REPLY('随便问个东西');
    expect(r.length).toBeGreaterThan(0);
    expect(r).toContain('烛龙');
  });

  it('DEV_FAKE_REPLY 对空文本返回空字符串', () => {
    expect(DEV_FAKE_REPLY('')).toBe('');
    expect(DEV_FAKE_REPLY('   ')).toBe('');
  });

  it('DEV_FAKE_REPLY 识别 hello/hi/hey', () => {
    expect(DEV_FAKE_REPLY('hello')).toContain('hello');
    expect(DEV_FAKE_REPLY('Hi!')).toMatch(/hi[!.]?/i);
  });
});

describe('buildHistoryForSend — §Bug-fix history 拼装', () => {
  it('空输入 → 空数组', () => {
    expect(buildHistoryForSend(undefined, undefined)).toEqual([]);
    expect(buildHistoryForSend([], [])).toEqual([]);
  });

  it('仅 user 消息 → 直接转 user turn', () => {
    const out = buildHistoryForSend(
      [{ id: 'u1', role: 'user', text: '你好', timestamp: '2026-10-14T01:00:00.000Z' }],
      [],
    );
    expect(out).toEqual([{ role: 'user', content: '你好' }]);
  });

  it('system 消息转成 system turn', () => {
    const out = buildHistoryForSend(
      [{ id: 's1', role: 'system', text: 'dev-mock', timestamp: '2026-10-14T01:00:00.000Z' }],
      [],
    );
    expect(out).toEqual([{ role: 'system', content: 'dev-mock' }]);
  });

  it('user 消息 + 已完成 assistant run 按时间交错合并', () => {
    const out = buildHistoryForSend(
      [
        { id: 'u1', role: 'user', text: '第一问', timestamp: '2026-10-14T01:00:00.000Z' },
        { id: 'u2', role: 'user', text: '第二问', timestamp: '2026-10-14T01:00:02.000Z' },
      ],
      [
        { text: '第一答', startedAt: '2026-10-14T01:00:01.000Z' },
        { text: '第二答', startedAt: '2026-10-14T01:00:03.000Z' },
      ],
    );
    expect(out).toEqual([
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: '第一答' },
      { role: 'user', content: '第二问' },
      { role: 'assistant', content: '第二答' },
    ]);
  });

  it('空文本的 assistant run 被丢弃（streaming 残留）', () => {
    const out = buildHistoryForSend(
      [{ id: 'u1', role: 'user', text: 'hi', timestamp: '2026-10-14T01:00:00.000Z' }],
      [
        { text: '', startedAt: '2026-10-14T01:00:01.000Z' },
        { text: 'real answer', startedAt: '2026-10-14T01:00:02.000Z' },
      ],
    );
    expect(out).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'real answer' },
    ]);
  });

  it('同时间戳时 user 先于 assistant', () => {
    const out = buildHistoryForSend(
      [{ id: 'u1', role: 'user', text: 'u', timestamp: '2026-10-14T01:00:00.000Z' }],
      [{ text: 'a', startedAt: '2026-10-14T01:00:00.000Z' }],
    );
    expect(out).toEqual([
      { role: 'user', content: 'u' },
      { role: 'assistant', content: 'a' },
    ]);
  });
});
