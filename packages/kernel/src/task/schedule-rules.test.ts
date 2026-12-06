// §10.6 v2 — 定时任务规则引擎单测
//   覆盖：规则规范化 / 六种规则的首个目标 / 到期补投语义 / 时区与 DST / cron Vixie 语义

import type { ScheduleRule } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  canonicalizeCron,
  computeFirstTarget,
  describeRule,
  isValidTimeZone,
  MIN_EVERY_SECONDS,
  normalizeRule,
  parseCronExpression,
  parseLocalTime,
  resolveOccurrence,
  ScheduleRuleError,
  zonedParts,
  zonedTimeToUtc,
} from './schedule-rules.ts';

const UTC = 'UTC';

/** 2026-03-10T00:00:00Z */
const T0 = Date.UTC(2026, 2, 10, 0, 0, 0);

describe('time zone helpers', () => {
  it('validates IANA zones', () => {
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('Asia/Shanghai')).toBe(true);
    expect(isValidTimeZone('America/New_York')).toBe(true);
    expect(isValidTimeZone('Not/AZone')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
    expect(isValidTimeZone(' UTC')).toBe(false);
  });

  it('projects an instant into the target zone', () => {
    const p = zonedParts(T0, 'Asia/Shanghai');
    expect(p.year).toBe(2026);
    expect(p.month).toBe(3);
    expect(p.day).toBe(10);
    expect(p.hour).toBe(8); // UTC+8
    expect(p.minute).toBe(0);
  });

  it('round-trips local wall time to UTC', () => {
    const ms = zonedTimeToUtc(
      { year: 2026, month: 3, day: 10, hour: 9, minute: 30, second: 0 },
      'Asia/Shanghai',
    );
    expect(new Date(ms).toISOString()).toBe('2026-03-10T01:30:00.000Z');
  });

  it('handles US DST spring-forward gap (02:30 does not exist on 2026-03-08)', () => {
    // 2026-03-08 02:30 America/New_York 落在 DST 空洞 → 顺延到空洞之后
    const ms = zonedTimeToUtc(
      { year: 2026, month: 3, day: 8, hour: 2, minute: 30, second: 0 },
      'America/New_York',
    );
    const back = zonedParts(ms, 'America/New_York');
    expect(back.day).toBe(8);
    // 顺延后仍是 03:00 之前的某个合法瞬间（不早于请求的本地时刻）
    expect(back.hour).toBeGreaterThanOrEqual(3);
  });

  it('picks the earlier instant on DST fall-back overlap', () => {
    // 2026-11-01 01:30 America/New_York 出现两次 → 取较早（EDT, UTC-4）
    const ms = zonedTimeToUtc(
      { year: 2026, month: 11, day: 1, hour: 1, minute: 30, second: 0 },
      'America/New_York',
    );
    expect(new Date(ms).toISOString()).toBe('2026-11-01T05:30:00.000Z');
  });
});

describe('parseLocalTime', () => {
  it('accepts HH:mm and HH:mm:ss', () => {
    expect(parseLocalTime('09:30')).toEqual({ hour: 9, minute: 30, second: 0 });
    expect(parseLocalTime('23:59:58')).toEqual({ hour: 23, minute: 59, second: 58 });
    expect(parseLocalTime('09:30:00.123')).toEqual({ hour: 9, minute: 30, second: 0 });
  });

  it('rejects malformed / out-of-range', () => {
    for (const bad of ['9', '24:00', '09:60', '09:30:60', 'abc', '']) {
      expect(() => parseLocalTime(bad)).toThrow(ScheduleRuleError);
    }
  });
});

describe('cron parsing', () => {
  it('parses standard 5-field expressions', () => {
    const spec = parseCronExpression('*/15 9-17 * * 1-5');
    expect([...spec.minute.values]).toEqual([0, 15, 30, 45]);
    expect([...spec.hour.values]).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect(spec.dom.star).toBe(true);
    expect(spec.dow.star).toBe(false);
    expect([...spec.dow.values]).toEqual([1, 2, 3, 4, 5]);
  });

  it('supports lists, ranges with steps and single values', () => {
    // 步长区间用 minute 字段（hour 最大 23，写 1-30 会越界）
    const spec = parseCronExpression('0,30 1-23/5 1 1 0');
    expect([...spec.minute.values]).toEqual([0, 30]);
    expect([...spec.hour.values]).toEqual([1, 6, 11, 16, 21]);
    expect([...spec.dom.values]).toEqual([1]);
  });

  it('applies a step range on the minute field', () => {
    const spec = parseCronExpression('1-30/5 * * * *');
    expect([...spec.minute.values]).toEqual([1, 6, 11, 16, 21, 26]);
  });

  it('rejects wrong field count and out-of-range values', () => {
    for (const bad of [
      '* * *',
      '* * * * * *',
      '60 * * * *',
      '0 24 * * *',
      '0 * 32 * *',
      '0 * * 13 *',
      '0 * * * 7',
    ]) {
      expect(() => parseCronExpression(bad)).toThrow(ScheduleRuleError);
    }
  });

  it('rejects inverted ranges, empty list elements and bad steps', () => {
    for (const bad of ['5-1 * * * *', '0 1,,2 * * *', '*/0 * * * *', 'x * * * *']) {
      expect(() => parseCronExpression(bad)).toThrow(ScheduleRuleError);
    }
  });

  it('canonicalizes whitespace only', () => {
    expect(canonicalizeCron('  0   9  *  *  * ')).toBe('0 9 * * *');
  });
});

describe('normalizeRule', () => {
  it('normalizes local times to HH:mm:ss', () => {
    const rule = normalizeRule({ kind: 'daily', time: '9:05', timeZone: UTC });
    expect(rule).toEqual({ kind: 'daily', time: '09:05:00', timeZone: UTC });
  });

  it('dedupes and sorts weekdays', () => {
    const rule = normalizeRule({
      kind: 'weekly',
      time: '09:00',
      weekdays: [5, 1, 5, 3],
      timeZone: UTC,
    });
    expect(rule.kind === 'weekly' && rule.weekdays).toEqual([1, 3, 5]);
  });

  it('normalizes at to canonical UTC ISO', () => {
    const rule = normalizeRule({ kind: 'at', at: '2026-03-10T09:00:00+08:00' });
    expect(rule.kind === 'at' && rule.at).toBe('2026-03-10T01:00:00.000Z');
  });

  it('enforces the every minimum interval', () => {
    expect(() => normalizeRule({ kind: 'every', everySeconds: MIN_EVERY_SECONDS - 1 })).toThrow(
      ScheduleRuleError,
    );
    expect(normalizeRule({ kind: 'every', everySeconds: MIN_EVERY_SECONDS })).toEqual({
      kind: 'every',
      everySeconds: MIN_EVERY_SECONDS,
    });
  });

  it('requires an explicit valid time zone for wall-clock rules', () => {
    expect(() => normalizeRule({ kind: 'daily', time: '09:00', timeZone: 'Nowhere/Land' })).toThrow(
      ScheduleRuleError,
    );
    expect(() => normalizeRule({ kind: 'cron', expression: '0 9 * * *', timeZone: 'X' })).toThrow(
      ScheduleRuleError,
    );
  });

  it('rejects non-positive after and unparseable at', () => {
    expect(() => normalizeRule({ kind: 'after', afterSeconds: 0 })).toThrow(ScheduleRuleError);
    expect(() => normalizeRule({ kind: 'at', at: 'not-a-date' })).toThrow(ScheduleRuleError);
  });
});

describe('computeFirstTarget', () => {
  it('after → from + delay', () => {
    const ms = computeFirstTarget({ kind: 'after', afterSeconds: 90 }, T0);
    expect(ms).toBe(T0 + 90_000);
  });

  it('at → the rule instant', () => {
    const ms = computeFirstTarget({ kind: 'at', at: '2026-03-10T02:00:00.000Z' }, T0);
    expect(ms).toBe(Date.UTC(2026, 2, 10, 2, 0, 0));
  });

  it('every → from + interval', () => {
    const ms = computeFirstTarget({ kind: 'every', everySeconds: 3600 }, T0);
    expect(ms).toBe(T0 + 3_600_000);
  });

  it('daily → same local day when the target is still ahead', () => {
    // T0 = 2026-03-10T00:00Z = 08:00 Shanghai → 当天 09:00（=01:00Z）仍未来
    const ms = computeFirstTarget({ kind: 'daily', time: '09:00', timeZone: 'Asia/Shanghai' }, T0);
    expect(new Date(ms as number).toISOString()).toBe('2026-03-10T01:00:00.000Z');
  });

  it('daily → rolls to the next local day when today already passed', () => {
    // 上海 08:30 已过 09:00 之前？不——08:30 < 09:00；用 10:00 测：当天 10:00 已过
    const from = T0 + 2 * 3_600_000; // 02:00Z = 10:00 Shanghai
    const ms = computeFirstTarget(
      { kind: 'daily', time: '09:00', timeZone: 'Asia/Shanghai' },
      from,
    );
    expect(new Date(ms as number).toISOString()).toBe('2026-03-11T01:00:00.000Z');
  });

  it('daily → same day when the local time is still ahead', () => {
    const ms = computeFirstTarget({ kind: 'daily', time: '23:00', timeZone: 'Asia/Shanghai' }, T0);
    expect(new Date(ms as number).toISOString()).toBe('2026-03-10T15:00:00.000Z');
  });

  it('weekly → next matching ISO weekday', () => {
    // 2026-03-10 是周二（ISO 2）→ 找周五（ISO 5）09:00 UTC
    const ms = computeFirstTarget(
      { kind: 'weekly', time: '09:00', weekdays: [5], timeZone: UTC },
      T0,
    );
    expect(new Date(ms as number).toISOString()).toBe('2026-03-13T09:00:00.000Z');
  });

  it('weekly → accepts Sunday as ISO 7', () => {
    // 2026-03-10 周二 → 下一个周日是 03-15
    const ms = computeFirstTarget(
      { kind: 'weekly', time: '00:00', weekdays: [7], timeZone: UTC },
      T0,
    );
    expect(new Date(ms as number).toISOString()).toBe('2026-03-15T00:00:00.000Z');
  });

  it('cron → next matching minute', () => {
    const ms = computeFirstTarget({ kind: 'cron', expression: '*/15 * * * *', timeZone: UTC }, T0);
    expect(new Date(ms as number).toISOString()).toBe('2026-03-10T00:15:00.000Z');
  });

  it('cron → Vixie OR semantics when both day fields are restricted', () => {
    // dom=15 OR dow=1(周一)；T0 是周二 03-10 → 命中 03-15（周日? 15 号是周日）
    //   03-15 满足 dom=15；也满足 dow=0? dow 限定为 1（周一）→ 仅 dom 命中即可
    const ms = computeFirstTarget({ kind: 'cron', expression: '0 0 15 * 1', timeZone: UTC }, T0);
    const iso = new Date(ms as number).toISOString();
    expect(iso).toBe('2026-03-15T00:00:00.000Z');
  });

  it('cron → respects the rule time zone', () => {
    // 09:00 Shanghai = 01:00 UTC
    const ms = computeFirstTarget(
      { kind: 'cron', expression: '0 9 * * *', timeZone: 'Asia/Shanghai' },
      T0,
    );
    expect(new Date(ms as number).toISOString()).toBe('2026-03-10T01:00:00.000Z');
  });
});

describe('resolveOccurrence', () => {
  it('one-shot rules end after delivery', () => {
    const occ = resolveOccurrence({ kind: 'after', afterSeconds: 60 }, T0 + 60_000, T0 + 60_000);
    expect(occ).toEqual({ occurrenceAt: T0 + 60_000 });
    expect(occ.nextScheduledAt).toBeUndefined();
  });

  it('every → delivers only the latest due occurrence (no replay storm)', () => {
    // 目标 00:00，间隔 1h，现在 05:30 → 只投递 05:00，下一次 06:00
    const occ = resolveOccurrence({ kind: 'every', everySeconds: 3600 }, T0, T0 + 5.5 * 3_600_000);
    expect(new Date(occ.occurrenceAt).toISOString()).toBe('2026-03-10T05:00:00.000Z');
    expect(new Date(occ.nextScheduledAt as number).toISOString()).toBe('2026-03-10T06:00:00.000Z');
  });

  it('every → exactly on target keeps the anchor', () => {
    const occ = resolveOccurrence({ kind: 'every', everySeconds: 60 }, T0, T0);
    expect(occ.occurrenceAt).toBe(T0);
    expect(occ.nextScheduledAt).toBe(T0 + 60_000);
  });

  it('daily → occurrence is the committed target, next is strictly future', () => {
    const rule: ScheduleRule = { kind: 'daily', time: '09:00', timeZone: UTC };
    const occ = resolveOccurrence(rule, T0 + 9 * 3_600_000, T0 + 9 * 3_600_000);
    expect(new Date(occ.occurrenceAt).toISOString()).toBe('2026-03-10T09:00:00.000Z');
    expect(new Date(occ.nextScheduledAt as number).toISOString()).toBe('2026-03-11T09:00:00.000Z');
  });

  it('daily → long downtime skips missed days instead of replaying them', () => {
    const rule: ScheduleRule = { kind: 'daily', time: '09:00', timeZone: UTC };
    const target = T0 + 9 * 3_600_000;
    const now = target + 5 * 24 * 3_600_000; // 停机 5 天
    const occ = resolveOccurrence(rule, target, now);
    // 本次投递仍记「已提交目标」，但下一次直接跳到未来
    expect(occ.occurrenceAt).toBe(target);
    expect(Date.parse(new Date(occ.nextScheduledAt as number).toISOString())).toBeGreaterThan(now);
  });

  it('cron → next target is the first match strictly after now', () => {
    const rule: ScheduleRule = { kind: 'cron', expression: '0 * * * *', timeZone: UTC };
    const occ = resolveOccurrence(rule, T0, T0 + 30 * 60_000);
    expect(new Date(occ.occurrenceAt).toISOString()).toBe('2026-03-10T00:00:00.000Z');
    expect(new Date(occ.nextScheduledAt as number).toISOString()).toBe('2026-03-10T01:00:00.000Z');
  });
});

describe('describeRule', () => {
  it('renders each rule kind readably', () => {
    expect(describeRule({ kind: 'after', afterSeconds: 3600 })).toContain('1 小时');
    expect(describeRule({ kind: 'every', everySeconds: 86400 })).toContain('1 天');
    expect(describeRule({ kind: 'daily', time: '09:00', timeZone: UTC })).toContain('每天');
    expect(
      describeRule({ kind: 'weekly', time: '09:00', weekdays: [1, 5], timeZone: UTC }),
    ).toContain('周一、周五');
    expect(describeRule({ kind: 'cron', expression: '0 9 * * *', timeZone: UTC })).toContain(
      'cron 0 9 * * *',
    );
  });
});
