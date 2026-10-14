import { describe, expect, it } from 'vitest';
import { cryptoRandomId, DEV_FAKE_REPLY, makeMessage } from './useShanhaiActions.ts';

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
