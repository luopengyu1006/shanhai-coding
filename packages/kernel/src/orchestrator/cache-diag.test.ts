// §Cache-diag / P4：缓存前缀诊断插桩单元测试。
//   覆盖：
//     1) captureCacheDiag：段 hash / tools hash / 稳定段条数
//     2) diffCacheDiag：段变了 / tools 变了 / 段新增 / 段消失 / 首次（无对比）
//     3) emitCacheDiag：SHANHAI_CACHE_DIAG_FILE 落盘；SHANHAI_CACHE_DIAG=0 关闭
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type CacheDiagSnapshot,
  captureCacheDiag,
  diffCacheDiag,
  emitCacheDiag,
  isCacheDiagEnabled,
} from './cache-diag.ts';

const savedEnv = { ...process.env };

afterEach(() => {
  process.env = { ...savedEnv };
});

describe('cache-diag (§Cache-diag / P4)', () => {
  it('captureCacheDiag 记录各段 hash（截 8 位）+ tools hash + 稳定段条数', () => {
    const snap = captureCacheDiag({
      sections: [
        { name: 'system.core', hash: 'abcdef0123456789', tokens: 300 },
        { name: 'system.capabilities', hash: 'fedcba9876543210', tokens: 120 },
      ],
      toolSchemas: [{ name: 'read_file' }],
      stableMessages: 2,
      prefixHash: '1122334455667788',
    });
    expect(snap.sections).toHaveLength(2);
    expect(snap.sections[0]?.name).toBe('system.core');
    expect(snap.sections[0]?.hash).toBe('abcdef01');
    expect(snap.sections[1]?.tokens).toBe(120);
    expect(snap.toolsCount).toBe(1);
    expect(snap.toolsHash).toHaveLength(8);
    expect(snap.stableMessages).toBe(2);
    expect(snap.prefixHash).toBe('11223344');
  });

  it('diffCacheDiag：段 hash 变化 / tools 变化 / 段新增 / 段消失 都能识别', () => {
    const prev: CacheDiagSnapshot = {
      sections: [
        { name: 'system.core', hash: 'aaaaaaaa', tokens: 300 },
        { name: 'system.capabilities', hash: 'bbbbbbbb', tokens: 120 },
        { name: 'system.project', hash: 'cccccccc', tokens: 50 },
      ],
      toolsHash: 'dddddddd',
      toolsCount: 3,
      stableMessages: 3,
      prefixHash: 'eeeeeeee',
    };
    const cur: CacheDiagSnapshot = {
      sections: [
        { name: 'system.core', hash: 'aaaaaaaa', tokens: 300 },
        // capabilities 变了
        { name: 'system.capabilities', hash: 'ffffffff', tokens: 130 },
        // project 没了
        // session_stable 是新增
        { name: 'system.session_stable', hash: '99999999', tokens: 40 },
      ],
      toolsHash: '11111111', // tools 也变了
      toolsCount: 4,
      stableMessages: 3,
      prefixHash: '22222222',
    };
    const changed = diffCacheDiag(prev, cur);
    expect(changed).toContain('system.capabilities');
    expect(changed).toContain('system.project(removed)');
    expect(changed).toContain('system.session_stable(new)');
    expect(changed).toContain('tools[]');
    expect(changed).not.toContain('system.core');
  });

  it('diffCacheDiag：首次（prev=null）→ 空数组（没有可比对象）', () => {
    const cur = captureCacheDiag({
      sections: [],
      toolSchemas: [],
      stableMessages: 0,
      prefixHash: 'x',
    });
    expect(diffCacheDiag(null, cur)).toEqual([]);
  });

  it('emitCacheDiag：配置了 SHANHAI_CACHE_DIAG_FILE → 追加落盘', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cache-diag-'));
    const file = join(dir, 'cache-diag.log');
    try {
      process.env['SHANHAI_CACHE_DIAG_FILE'] = file;
      emitCacheDiag('{"a":1}');
      emitCacheDiag('{"b":2}');
      expect(existsSync(file)).toBe(true);
      const lines = readFileSync(file, 'utf-8').trim().split('\n');
      expect(lines).toHaveLength(2);
      expect(lines[0]).toBe('{"a":1}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('SHANHAI_CACHE_DIAG=0 → 完全关闭（不落盘）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cache-diag-'));
    const file = join(dir, 'cache-diag.log');
    try {
      process.env['SHANHAI_CACHE_DIAG'] = '0';
      process.env['SHANHAI_CACHE_DIAG_FILE'] = file;
      expect(isCacheDiagEnabled()).toBe(false);
      emitCacheDiag('{"x":1}');
      expect(existsSync(file)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
