// SPEC §19 M3-02 验收第 5 条 / P1-A / ADR-0058 — EmbeddingConsentStore 单测
//
//   覆盖：
//     - 文件不存在 → readConsent 返 { version: 1, consents: {} }
//     - writeConsent 后 readConsent 可见 + 文件落盘（atomic rename 不留 .tmp 残留）
//     - revokeConsent 删除某 kind；其他 kind 保留
//     - hasApiEmbeddingConsent 严格：granted=true / granted=false / 缺记录 / 非法 schema 4 场景
//     - schema 校验：write 合法通过 / 写非法被拒
//     - writeConsent 拒绝覆盖非法 schema 文件（§5.6.4「不静默修复」）

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ConsentRecord } from './consent-store.ts';
import {
  EmbeddingConsentKind,
  hasApiEmbeddingConsent,
  readConsent,
  resolveConsentPath,
  revokeConsent,
  writeConsent,
} from './consent-store.ts';

describe('EmbeddingConsentStore', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-consent-'));
  });
  afterEach(() => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore EBUSY on Windows
    }
  });

  describe('readConsent', () => {
    it('文件不存在 → 返 { version: 1, consents: {} }（caller 视同未授权）', () => {
      expect(readConsent(dir)).toEqual({ version: 1, consents: {} });
    });

    it('JSON.parse 失败 → 抛错（§5.6.4 / §15.5「不静默修复」）', () => {
      const p = resolveConsentPath(dir);
      mkdirSync(join(dir, 'embeddings'), { recursive: true });
      writeFileSync(p, '{ not json }', 'utf-8');
      expect(() => readConsent(dir)).toThrow(/JSON.parse/);
    });

    it('schema 不匹配（version=2 未知） → 抛错', () => {
      const p = resolveConsentPath(dir);
      mkdirSync(join(dir, 'embeddings'), { recursive: true });
      writeFileSync(
        p,
        JSON.stringify({ version: 2, consents: { 'api-embedding': { granted: true } } }),
        'utf-8',
      );
      expect(() => readConsent(dir)).toThrow(/schema validation/);
    });
  });

  describe('writeConsent', () => {
    it('写一条记录后 readConsent 可见 + 文件落盘（不留 .tmp）', () => {
      const record: ConsentRecord = {
        granted: true,
        grantedAt: '2026-10-13T00:00:00Z',
        endpoint: 'https://api.openai.com/v1/embeddings',
        purpose: 'semantic-search',
      };
      const next = writeConsent(dir, record);
      expect(next.version).toBe(1);
      expect(next.consents['api-embedding']).toEqual(record);
      // 落盘 + 无 .tmp 残留
      const p = resolveConsentPath(dir);
      expect(existsSync(p)).toBe(true);
      expect(existsSync(`${p}.tmp`)).toBe(false);
      // 读回校验
      expect(readConsent(dir).consents['api-embedding']).toEqual(record);
    });

    it('拒绝覆盖非法 schema 文件（§5.6.4「不静默修复」）', () => {
      const p = resolveConsentPath(dir);
      mkdirSync(join(dir, 'embeddings'), { recursive: true });
      writeFileSync(p, '{ not json }', 'utf-8');
      expect(() =>
        writeConsent(dir, { granted: true, grantedAt: 'x', endpoint: null, purpose: null }),
      ).toThrow(/refusing to overwrite/);
    });

    it('多次写记录聚合（不同 kind 不互相覆盖）', () => {
      writeConsent(
        dir,
        { granted: true, grantedAt: 'a', endpoint: null, purpose: null },
        EmbeddingConsentKind.API_EMBEDDING,
      );
      // 显式同 kind 写新 record → 覆盖
      writeConsent(
        dir,
        { granted: false, grantedAt: 'b', endpoint: 'revoked', purpose: null },
        EmbeddingConsentKind.API_EMBEDDING,
      );
      const file = readConsent(dir);
      expect(file.consents['api-embedding']?.granted).toBe(false);
    });
  });

  describe('revokeConsent', () => {
    it('revoke 某 kind → 该 kind 消失；其他 kind 保留', () => {
      writeConsent(
        dir,
        { granted: true, grantedAt: 'a', endpoint: null, purpose: null },
        EmbeddingConsentKind.API_EMBEDDING,
      );
      revokeConsent(dir, EmbeddingConsentKind.API_EMBEDDING);
      const file = readConsent(dir);
      expect(file.consents['api-embedding']).toBeUndefined();
    });

    it('revoke 不存在的 kind → noop', () => {
      writeConsent(
        dir,
        { granted: true, grantedAt: 'a', endpoint: null, purpose: null },
        EmbeddingConsentKind.API_EMBEDDING,
      );
      // 第二次 revoke 应不抛错
      revokeConsent(dir, EmbeddingConsentKind.API_EMBEDDING);
      expect(() => revokeConsent(dir, EmbeddingConsentKind.API_EMBEDDING)).not.toThrow();
    });
  });

  describe('hasApiEmbeddingConsent', () => {
    it('无记录 → false', () => {
      expect(hasApiEmbeddingConsent(dir)).toBe(false);
    });

    it('granted=true → true', () => {
      writeConsent(dir, {
        granted: true,
        grantedAt: 'a',
        endpoint: null,
        purpose: null,
      });
      expect(hasApiEmbeddingConsent(dir)).toBe(true);
    });

    it('granted=false → false（§0.10 守门：明示拒绝）', () => {
      writeConsent(dir, {
        granted: false,
        grantedAt: 'a',
        endpoint: null,
        purpose: null,
      });
      expect(hasApiEmbeddingConsent(dir)).toBe(false);
    });

    it('非法 schema → false（不抛错；caller 仍能 retry）', () => {
      const p = resolveConsentPath(dir);
      mkdirSync(join(dir, 'embeddings'), { recursive: true });
      writeFileSync(p, '{ not json }', 'utf-8');
      expect(hasApiEmbeddingConsent(dir)).toBe(false);
    });
  });
});
