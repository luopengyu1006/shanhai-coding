/**
 * §34.4.2 Phase 4 P0 L5.2 — deriveProjectKeyId 单测
 *
 * 覆盖：
 *   1) 同一路径 → 同 hash（不变量基础）
 *   2) 相对路径与绝对路径一致（path.resolve 兜底）
 *   3) `..` / `.` 归一化
 *   4) 大小写敏感性（POSIX 区分 / Windows 不区分）—— 通过 mockPlatform
 *   5) 末尾分隔符归一化
 *   6) hash 长度固定 16 hex
 *   7) brand 类型正确性（编译期保证 + 运行时等值检查）
 *   8) 边界：cwd / 空字符串 / 长路径
 *
 * §0.1 hard rule 9：所有断言在 Windows + POSIX 都能跑（用 cwd-相对
 *   路径避开 drive letter 干扰，用 mockPlatform 隔离大小写规则差异）。
 */

import { resolve } from 'node:path';
import type { ProjectKeyId } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deriveProjectKeyId, normalizeWorkspaceRoot } from './project-key.ts';

describe('normalizeWorkspaceRoot', () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  function mockPlatform(p: NodeJS.Platform): void {
    Object.defineProperty(process, 'platform', { value: p, configurable: true });
  }

  it('绝对路径与相对路径产生相同归一化结果', () => {
    mockPlatform('linux');
    const rel = './shanhai';
    const abs = resolve(rel);
    expect(normalizeWorkspaceRoot(rel)).toBe(normalizeWorkspaceRoot(abs));
  });

  it('解析 `..` 与 `.`', () => {
    mockPlatform('linux');
    // 用 cwd-相对路径，确保 POSIX / Windows 都归一化到同一结果
    const messy = normalizeWorkspaceRoot(resolve('./a/../b/./c'));
    const clean = normalizeWorkspaceRoot(resolve('./b/c'));
    expect(messy).toBe(clean);
  });

  it('去掉末尾分隔符', () => {
    mockPlatform('linux');
    const base = resolve('foo').replace(/\\/g, '/');
    expect(normalizeWorkspaceRoot(`${base}/`)).toBe(base);
  });

  it('POSIX 保留大小写', () => {
    mockPlatform('linux');
    const upper = normalizeWorkspaceRoot(resolve('./Foo'));
    const lower = normalizeWorkspaceRoot(resolve('./foo'));
    expect(upper).not.toBe(lower);
  });

  it('Windows 大小写不敏感 → 全部小写 + 分隔符统一 /', () => {
    mockPlatform('win32');
    const upper = normalizeWorkspaceRoot('C:\\Repo\\Foo');
    const lower = normalizeWorkspaceRoot('c:\\repo\\foo');
    expect(upper).toBe(lower);
    expect(upper).toBe('c:/repo/foo');
  });
});

describe('deriveProjectKeyId', () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  function mockPlatform(p: NodeJS.Platform): void {
    Object.defineProperty(process, 'platform', { value: p, configurable: true });
  }

  it('稳定：同一输入 → 同一 hash', () => {
    mockPlatform('linux');
    const a = deriveProjectKeyId(resolve('shanhai'));
    const b = deriveProjectKeyId(resolve('shanhai'));
    expect(a).toBe(b);
  });

  it('相对路径与绝对路径产生同 hash', () => {
    mockPlatform('linux');
    const absolute = deriveProjectKeyId(resolve('shanhai'));
    const relative = deriveProjectKeyId('./shanhai');
    expect(absolute).toBe(relative);
  });

  it('hash 长度固定 16 hex chars', () => {
    mockPlatform('linux');
    const id = deriveProjectKeyId(resolve('shanhai'));
    expect(id).toHaveLength(16);
    expect(id).toMatch(/^[0-9a-f]{16}$/);
  });

  it('不同路径 → 不同 hash（碰撞概率 ~10⁻¹⁹）', () => {
    mockPlatform('linux');
    const a = deriveProjectKeyId(resolve('foo'));
    const b = deriveProjectKeyId(resolve('bar'));
    expect(a).not.toBe(b);
  });

  it('Windows 大小写不敏感 → 同 hash', () => {
    mockPlatform('win32');
    const upper = deriveProjectKeyId('C:\\Repo\\Foo');
    const lower = deriveProjectKeyId('c:\\repo\\foo');
    expect(upper).toBe(lower);
  });

  it('POSIX 大小写敏感 → 不同 hash', () => {
    mockPlatform('linux');
    const upper = deriveProjectKeyId(resolve('Foo'));
    const lower = deriveProjectKeyId(resolve('foo'));
    expect(upper).not.toBe(lower);
  });

  it('末尾分隔符归一化', () => {
    mockPlatform('linux');
    const base = resolve('foo');
    const withSlash = deriveProjectKeyId(`${base}/`);
    const noSlash = deriveProjectKeyId(base);
    expect(withSlash).toBe(noSlash);
  });

  it('`..` / `.` 解析后与已归一化路径一致', () => {
    mockPlatform('linux');
    const messy = deriveProjectKeyId(resolve('./a/../b/./c'));
    const clean = deriveProjectKeyId(resolve('./b/c'));
    expect(messy).toBe(clean);
  });

  it('空字符串兜底为 cwd（path.resolve 行为）', () => {
    mockPlatform('linux');
    const fromEmpty = deriveProjectKeyId('');
    const fromCwd = deriveProjectKeyId(process.cwd());
    expect(fromEmpty).toBe(fromCwd);
  });

  it('长路径（500 字符）也能稳定 hash', () => {
    mockPlatform('linux');
    const long = resolve(`shanhai-${'a'.repeat(500)}`);
    const id = deriveProjectKeyId(long);
    expect(id).toHaveLength(16);
    expect(deriveProjectKeyId(long)).toBe(id);
  });

  it('brand 类型：返回值是 ProjectKeyId', () => {
    mockPlatform('linux');
    const id = deriveProjectKeyId(resolve('shanhai'));
    // 编译期已经过 brand 类型检查；运行时再做一次 cast 保证下游 caller 能用
    const typed: ProjectKeyId = id;
    expect(typed).toBe(id);
  });
});
