import { describe, expect, it } from 'vitest';
import { checkBoundaries } from './check-boundaries.js';

// QQ-0005(b) 裁决（2026-09-26，ADR-0015）：Eval runner 迁出 telemetry、进驻顶层 eval/ 项目，
// telemetry ↔ kernel 真循环消除；retrieval 测试文件改用本地测试替身，retrieval → providers 消除。
// 棘轮基线清零：任何新违规立即失败。历史上曾锁定 13 条已知违规（见 FIX-15 前的版本）。
const KNOWN_VIOLATIONS: readonly string[] = [];

function actual(): string[] {
  return checkBoundaries().map((v) => `${v.kind} | ${v.pkg} | ${v.message}`);
}

describe('check-boundaries', () => {
  it('不出现 §3.2 白名单之外的新违规', () => {
    const known = new Set(KNOWN_VIOLATIONS);
    expect(actual().filter((v) => !known.has(v))).toEqual([]);
  });

  it('违规总数只减不增（棘轮）', () => {
    expect(actual().length).toBeLessThanOrEqual(KNOWN_VIOLATIONS.length);
  });

  it('基线清单不含已修好的陈旧条目（修完须同步删减）', () => {
    const live = new Set(actual());
    expect(KNOWN_VIOLATIONS.filter((v) => !live.has(v))).toEqual([]);
  });

  it('renderer 依赖 contracts 之外任何内部包即为严重缺陷（§3.2）', () => {
    expect(actual().filter((v) => v.includes(' | renderer | '))).toEqual([]);
  });
});
