// §19 M4-09 修复 — Skills 激活 / 禁用状态持久化单测
//
//   覆盖：
//     1) SkillStateStore 内存语义（激活 / 禁用 / 禁用优先）
//     2) <dataDir>/skills.json 读写往返
//     3) 非法文件 / 缺失文件 → 兜底空状态（不抛）
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  defaultSkillStateFile,
  normalizeSkillStateFile,
  readSkillStateAt,
  resolveSkillStatePath,
  SkillStateStore,
  writeSkillStateAt,
} from './skill-state.ts';

describe('SkillStateStore · 内存语义', () => {
  it('默认状态：既未激活也未禁用', () => {
    const s = new SkillStateStore();
    expect(s.isActivated('review')).toBe(false);
    expect(s.isDisabled('review')).toBe(false);
  });

  it('setActivated(true) → isActivated 为 true', () => {
    const s = new SkillStateStore();
    s.setActivated('review', true);
    expect(s.isActivated('review')).toBe(true);
    expect(s.hasActivatedFlag('review')).toBe(true);
  });

  it('setActivated(false) → 取消激活', () => {
    const s = new SkillStateStore();
    s.setActivated('review', true);
    s.setActivated('review', false);
    expect(s.isActivated('review')).toBe(false);
  });

  it('禁用优先于激活：setDisabled(true) 同时清掉激活标记', () => {
    const s = new SkillStateStore();
    s.setActivated('review', true);
    s.setDisabled('review', true);
    expect(s.isDisabled('review')).toBe(true);
    expect(s.isActivated('review')).toBe(false);
    expect(s.hasActivatedFlag('review')).toBe(false);
  });

  it('已禁用的 skill 不能被直接激活（no-op）', () => {
    const s = new SkillStateStore();
    s.setDisabled('review', true);
    s.setActivated('review', true);
    expect(s.isActivated('review')).toBe(false);
  });

  it('解除禁用 → 恢复为「未激活」（不自动激活）', () => {
    const s = new SkillStateStore();
    s.setDisabled('review', true);
    s.setDisabled('review', false);
    expect(s.isDisabled('review')).toBe(false);
    expect(s.isActivated('review')).toBe(false);
  });

  it('toFile 输出排序后的名单', () => {
    const s = new SkillStateStore();
    s.setActivated('b', true);
    s.setActivated('a', true);
    s.setDisabled('z', true);
    expect(s.toFile()).toEqual({
      version: 1,
      activated: ['a', 'b'],
      disabled: ['z'],
    });
  });
});

describe('normalizeSkillStateFile · 宽松归一', () => {
  it('null / 非对象 → 空状态', () => {
    expect(normalizeSkillStateFile(null)).toEqual(defaultSkillStateFile());
    expect(normalizeSkillStateFile('nope')).toEqual(defaultSkillStateFile());
  });

  it('非字符串元素被丢弃', () => {
    const r = normalizeSkillStateFile({ activated: ['a', 1, null, '  b  '], disabled: [] });
    expect(r.activated).toEqual(['a', 'b']);
  });

  it('重复项去重', () => {
    const r = normalizeSkillStateFile({ activated: ['a', 'a'], disabled: ['d', 'd'] });
    expect(r.activated).toEqual(['a']);
    expect(r.disabled).toEqual(['d']);
  });
});

describe('skills.json 持久化', () => {
  it('路径约定：<dataDir>/skills.json', () => {
    expect(resolveSkillStatePath('/data')).toBe(join('/data', 'skills.json'));
  });

  it('写入 → 读取往返一致', () => {
    const dir = mkdtempSync(join(tmpdir(), 'skills-state-'));
    try {
      writeSkillStateAt(dir, { version: 1, activated: ['review'], disabled: ['commit'] });
      const read = readSkillStateAt(dir);
      expect(read.activated).toEqual(['review']);
      expect(read.disabled).toEqual(['commit']);
      // 落盘文件可读
      const raw = JSON.parse(readFileSync(join(dir, 'skills.json'), 'utf-8')) as unknown;
      expect(raw).toMatchObject({ version: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('文件不存在 → 空状态（不抛）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'skills-state-'));
    try {
      expect(readSkillStateAt(dir)).toEqual(defaultSkillStateFile());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('文件损坏（非法 JSON）→ 空状态（不抛）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'skills-state-'));
    try {
      writeFileSync(join(dir, 'skills.json'), '{ not json', 'utf-8');
      expect(readSkillStateAt(dir)).toEqual(defaultSkillStateFile());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('写盘失败不抛（目录不可写）', () => {
    // 用一个「文件」当 dataDir → mkdirSync 会失败
    const dir = mkdtempSync(join(tmpdir(), 'skills-state-'));
    try {
      const filePath = join(dir, 'not-a-dir');
      writeFileSync(filePath, 'x', 'utf-8');
      expect(() =>
        writeSkillStateAt(filePath, { version: 1, activated: ['a'], disabled: [] }),
      ).not.toThrow();
      expect(existsSync(filePath)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
