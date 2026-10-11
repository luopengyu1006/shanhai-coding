// §19 M5-10 / §10.6 — cron 解析 + 调度纯函数单测
//   覆盖：合法 / 非法 / 间隔 / next 计算（基于固定 fromMs）

import { describe, expect, it } from 'vitest';
import {
  asCronExpression,
  type CronParts,
  computeNextCronMs,
  isAcceptableCronExpression,
  isCronIntervalOk,
  nextCronFireMs,
  parseCron,
} from './cron.ts';

describe('§19 M5-10 cron parser', () => {
  describe('parseCron', () => {
    it('5 字段全 * → 各字段全覆盖', () => {
      const p = parseCron('* * * * *');
      expect(p).not.toBeNull();
      expect(p?.minute.size).toBe(60);
      expect(p?.hour.size).toBe(24);
      expect(p?.dom.size).toBe(31);
      expect(p?.month.size).toBe(12);
      expect(p?.dow.size).toBe(7);
    });

    it('逗号多值', () => {
      const p = parseCron('0,30 * * * *');
      expect(p?.minute).toEqual(new Set([0, 30]));
    });

    it('区间 1-5', () => {
      const p = parseCron('1-5 * * * *');
      expect(p?.minute).toEqual(new Set([1, 2, 3, 4, 5]));
    });

    it('步长 * / 10 → 0/10/20/30/40/50', () => {
      const p = parseCron('*/10 * * * *');
      expect(p?.minute).toEqual(new Set([0, 10, 20, 30, 40, 50]));
    });

    it('步长范围 1-30/5', () => {
      const p = parseCron('1-30/5 * * * *');
      expect(p?.minute).toEqual(new Set([1, 6, 11, 16, 21, 26]));
    });

    it('字段数 ≠ 5 → null', () => {
      expect(parseCron('* * *')).toBeNull();
      expect(parseCron('* * * * * *')).toBeNull();
    });

    it('越界值 → null', () => {
      expect(parseCron('60 * * * *')).toBeNull(); // minute 超 0..59
      expect(parseCron('0 24 * * *')).toBeNull(); // hour=24 超 0..23
      expect(parseCron('0 * 32 * *')).toBeNull(); // dom 超 1..31
      expect(parseCron('0 * * 13 *')).toBeNull(); // month=13 超 1..12
      expect(parseCron('0 * * * 7')).toBeNull(); // dow=7 超 0..6
    });

    it('字段内含空格 → null', () => {
      expect(parseCron('0  30 * * *')).toBeNull();
    });
  });

  describe('isCronIntervalOk（§0.10 最小 10 分钟）', () => {
    it('* 通配 → 拒绝', () => {
      const p = parseCron('* * * * *') as CronParts;
      expect(isCronIntervalOk(p)).toBe(false);
    });

    it('*/5 步长 5 分钟 → 拒绝', () => {
      const p = parseCron('*/5 * * * *') as CronParts;
      expect(isCronIntervalOk(p)).toBe(false);
    });

    it('*/10 步长 10 分钟 → 通过', () => {
      const p = parseCron('*/10 * * * *') as CronParts;
      expect(isCronIntervalOk(p)).toBe(true);
    });

    it('单值 0 → 通过（> 10 分钟步长）', () => {
      const p = parseCron('0 * * * *') as CronParts;
      expect(isCronIntervalOk(p)).toBe(true);
    });

    it('跨 0 点：50, 55, 0, 5 步长 5 分钟 → 拒绝', () => {
      const p = parseCron('50,55,0,5 * * * *') as CronParts;
      expect(isCronIntervalOk(p)).toBe(false);
    });
  });

  describe('nextCronFireMs', () => {
    it('每分钟 → 下一次整点分钟', () => {
      // §0.10 上限：*/10 是 §0.10 合法的；这里只为 next 计算逻辑测试用
      // §0.10 不能用 */1，但我们直接构造 parts（绕过 isCronIntervalOk）来测 next
      const parts = parseCron('*/5 * * * *') as CronParts;
      const result = nextCronFireMs(parts, Date.UTC(2026, 9, 11, 14, 30, 0));
      expect(result).toBe(Date.UTC(2026, 9, 11, 14, 35, 0));
    });

    it('单值 0,30 → 下一个 0 或 30', () => {
      const parts = parseCron('0,30 * * * *') as CronParts;
      expect(nextCronFireMs(parts, Date.UTC(2026, 9, 11, 14, 0, 0))).toBe(
        Date.UTC(2026, 9, 11, 14, 30, 0),
      );
      expect(nextCronFireMs(parts, Date.UTC(2026, 9, 11, 14, 15, 0))).toBe(
        Date.UTC(2026, 9, 11, 14, 30, 0),
      );
      expect(nextCronFireMs(parts, Date.UTC(2026, 9, 11, 14, 30, 0))).toBe(
        Date.UTC(2026, 9, 11, 15, 0, 0),
      );
    });

    it('每天 03:00 → 下次匹配 03:00', () => {
      const parts = parseCron('0 3 * * *') as CronParts;
      expect(nextCronFireMs(parts, Date.UTC(2026, 9, 11, 2, 0, 0))).toBe(
        Date.UTC(2026, 9, 11, 3, 0, 0),
      );
      expect(nextCronFireMs(parts, Date.UTC(2026, 9, 11, 3, 0, 0))).toBe(
        Date.UTC(2026, 9, 12, 3, 0, 0),
      );
    });
  });

  describe('computeNextCronMs（§0.10 守门 + next 一步）', () => {
    it('合法 + 间隔 ≥ 10 → 数字', () => {
      const result = computeNextCronMs('0 * * * *', Date.UTC(2026, 9, 11, 14, 30, 0));
      expect(result).toBe(Date.UTC(2026, 9, 11, 15, 0, 0));
    });

    it('非法 cron → null', () => {
      expect(computeNextCronMs('not a cron', 0)).toBeNull();
    });

    it('间隔 < 10 → null', () => {
      expect(computeNextCronMs('*/5 * * * *', 0)).toBeNull();
    });
  });

  describe('isAcceptableCronExpression 守门', () => {
    it('合法 + 间隔 ≥ 10 → true', () => {
      expect(isAcceptableCronExpression('0 * * * *')).toBe(true);
    });
    it('合法 + 间隔 < 10 → false', () => {
      expect(isAcceptableCronExpression('*/5 * * * *')).toBe(false);
    });
    it('非法 → false', () => {
      expect(isAcceptableCronExpression('foo bar baz qux')).toBe(false);
    });
  });

  describe('asCronExpression 类型守卫', () => {
    it('合法 → 非 null', () => {
      expect(asCronExpression('0 0 * * *')).not.toBeNull();
    });
    it('非法 / < 10 分钟 → null', () => {
      expect(asCronExpression('*/5 * * * *')).toBeNull();
      expect(asCronExpression('bad')).toBeNull();
    });
  });
});
