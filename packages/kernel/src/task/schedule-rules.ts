// SPEC §10.6 v2 — 定时任务规则引擎（纯函数，无第三方依赖）
//
//   规则类型（参考 DeepSeek Harness packages/schedule）：
//     after  一次性：创建后延迟 N 秒
//     at     一次性：绝对 RFC 3339 时刻
//     every  固定间隔：以「已提交目标」为锚点，每 N 秒一次
//     daily  每天本地时刻 + 显式 IANA 时区
//     weekly 每周指定 ISO 星期 + 本地时刻 + 显式 IANA 时区
//     cron   5 字段 Vixie cron + 显式 IANA 时区
//
//   设计要点：
//     * 时区不靠「猜本机」—— daily / weekly / cron 必须显式给 IANA zone，
//       用 Intl.DateTimeFormat 求该时刻在目标时区的日历分量（DST 感知）
//     * 存储「已提交的下一次目标」（scheduledAt，UTC），调度器只比较时刻；
//       规则语义全部收敛在本文件的两个纯函数：
//         - computeFirstTarget(rule, fromMs)   → 创建 / 改规则时的首个目标
//         - resolveOccurrence(rule, target, nowMs) → 到期后「本次应投递时刻 + 下一次目标」
//     * 补投策略：周期规则只投递「最近一次到期」，不逐条回放（避免重启后风暴）
//
//   §0.10 守门：every 间隔 ≥ 60 秒（与 DSH MIN_EVERY_INTERVAL_SECONDS 一致）；
//   v1 的「cron 最小间隔 10 分钟」在 v2 取消（cron 本身是分钟粒度）。

import type {
  CronRule,
  DailyRule,
  RecurringRule,
  ScheduleRule,
  WeeklyRule,
} from '@shanhai/contracts';

/** every 的最小间隔（秒）。 */
export const MIN_EVERY_SECONDS = 60;

/** cron 搜索上限（本地日历天）。覆盖「每年一次」+ 闰年。 */
const MAX_SEARCH_DAYS = 1500;

/** 规则输入非法（抛给 caller 转 ScheduleResult 错误）。 */
export class ScheduleRuleError extends Error {
  constructor(
    readonly code: 'schedule_invalid_rule' | 'schedule_invalid_input',
    message: string,
  ) {
    super(message);
    this.name = 'ScheduleRuleError';
  }
}

// ─── 时区工具（Intl，DST 感知）──────────────────────────────────────────────

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone);
  if (cached) return cached;
  let f: Intl.DateTimeFormat;
  try {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    });
  } catch {
    throw new ScheduleRuleError(
      'schedule_invalid_rule',
      `unknown time zone: ${JSON.stringify(timeZone)} (expected IANA Area/Location or UTC)`,
    );
  }
  formatterCache.set(timeZone, f);
  return f;
}

/** 校验 IANA 时区名（'UTC' / 'Area/Location'）。 */
export function isValidTimeZone(timeZone: string): boolean {
  if (typeof timeZone !== 'string' || timeZone.trim() !== timeZone || timeZone.length === 0) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/** 某 UTC 时刻在目标时区的日历分量。 */
export interface ZonedParts {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  hour: number; // 0..23
  minute: number; // 0..59
  second: number; // 0..59
  /** 0=周日 … 6=周六（与 Vixie cron dow 一致）。 */
  dow: number;
}

export function zonedParts(epochMs: number, timeZone: string): ZonedParts {
  const parts = formatterFor(timeZone).formatToParts(new Date(epochMs));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  const hour = Number.parseInt(get('hour'), 10);
  return {
    year: Number.parseInt(get('year'), 10),
    month: Number.parseInt(get('month'), 10),
    day: Number.parseInt(get('day'), 10),
    // Intl 在某些实现下会给出 '24' 表示午夜，统一归一到 0
    hour: hour === 24 ? 0 : hour,
    minute: Number.parseInt(get('minute'), 10),
    second: Number.parseInt(get('second'), 10),
    dow: WEEKDAY_INDEX[get('weekday')] ?? 0,
  };
}

/** 该时刻在目标时区的 UTC 偏移（ms）。 */
function zoneOffsetMs(epochMs: number, timeZone: string): number {
  const p = zonedParts(epochMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(epochMs / 1000) * 1000;
}

/**
 * 把「某时区的本地日历时刻」转成 UTC 毫秒。
 *   DST 空洞（该本地时刻不存在）→ 顺延到空洞结束后的同一墙上时刻；
 *   DST 重叠（该本地时刻出现两次）→ 取较早的一次（与 DSH 一致）。
 */
export function zonedTimeToUtc(
  local: { year: number; month: number; day: number; hour: number; minute: number; second: number },
  timeZone: string,
): number {
  const naive = Date.UTC(
    local.year,
    local.month - 1,
    local.day,
    local.hour,
    local.minute,
    local.second,
  );
  // 两次迭代收敛（偏移本身随结果变化）
  let guess = naive - zoneOffsetMs(naive, timeZone);
  guess = naive - zoneOffsetMs(guess, timeZone);
  // 校验：若反解回来的本地时刻对不上，说明落在 DST 空洞里 → 顺延
  const back = zonedParts(guess, timeZone);
  const matches =
    back.year === local.year &&
    back.month === local.month &&
    back.day === local.day &&
    back.hour === local.hour &&
    back.minute === local.minute &&
    back.second === local.second;
  if (matches) return guess;
  // 空洞：按 1 小时步进找到第一个能反解回「不早于请求时刻」的瞬间
  for (let delta = 15 * 60_000; delta <= 3 * 3_600_000; delta += 15 * 60_000) {
    const candidate = guess + delta;
    const cp = zonedParts(candidate, timeZone);
    const candidateLocal = Date.UTC(cp.year, cp.month - 1, cp.day, cp.hour, cp.minute, cp.second);
    if (candidateLocal >= naive) return candidate;
  }
  return guess;
}

// ─── 本地时刻解析 ────────────────────────────────────────────────────────────

export interface LocalTime {
  hour: number;
  minute: number;
  second: number;
}

/** 解析 'HH:mm' / 'HH:mm:ss'（可带 1-3 位小数，忽略）。 */
export function parseLocalTime(text: string): LocalTime {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d{1,3})?$/u.exec(text.trim());
  if (!m) {
    throw new ScheduleRuleError(
      'schedule_invalid_rule',
      `invalid local time ${JSON.stringify(text)} (expected HH:mm or HH:mm:ss)`,
    );
  }
  const hour = Number.parseInt(m[1] as string, 10);
  const minute = Number.parseInt(m[2] as string, 10);
  const second = m[3] === undefined ? 0 : Number.parseInt(m[3], 10);
  if (hour > 23 || minute > 59 || second > 59) {
    throw new ScheduleRuleError(
      'schedule_invalid_rule',
      `local time ${JSON.stringify(text)} is out of range`,
    );
  }
  return { hour, minute, second };
}

// ─── cron 字段解析（5 字段 Vixie 语义）──────────────────────────────────────

interface FieldSpec {
  name: string;
  min: number;
  max: number;
}

const CRON_FIELDS: readonly FieldSpec[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day-of-month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day-of-week', min: 0, max: 6 },
];

export interface CronField {
  values: Set<number>;
  /** 字段原文是否以 `*` 开头（Vixie DOM_STAR / DOW_STAR 判定用）。 */
  star: boolean;
}

export interface CronSpec {
  minute: CronField;
  hour: CronField;
  dom: CronField;
  month: CronField;
  dow: CronField;
}

function parseCronField(raw: string, spec: FieldSpec): CronField {
  const values = new Set<number>();
  const star = raw.startsWith('*');
  // 字段级 fallback：整个字段没有任何元素能匹配上（理论上不会发生，因为每个元素
  //   要么 add 了值、要么已经抛错；这里只是防御性守门）。
  const invalidField = (): never => {
    throw new ScheduleRuleError(
      'schedule_invalid_rule',
      `cron.${spec.name} field ${JSON.stringify(raw)} matched no value`,
    );
  };
  for (const element of raw.split(',')) {
    if (element.length === 0) {
      throw new ScheduleRuleError(
        'schedule_invalid_rule',
        `cron.${spec.name} must not contain an empty list element`,
      );
    }
    const invalid = (): never => {
      throw new ScheduleRuleError(
        'schedule_invalid_rule',
        `cron.${spec.name} element ${JSON.stringify(element)} must be *, a value, a-b, */n, a-b/n, or a comma list of those`,
      );
    };
    if (element === '*') {
      for (let v = spec.min; v <= spec.max; v += 1) values.add(v);
      continue;
    }
    const stepped = /^(\*|\d+-\d+|\d+)\/(\d+)$/u.exec(element);
    const range = /^(\d+)-(\d+)$/u.exec(element);
    const single = /^(\d+)$/u.exec(element);
    const readValue = (text: string): number => {
      const v = Number.parseInt(text, 10);
      if (!Number.isSafeInteger(v) || v < spec.min || v > spec.max) {
        throw new ScheduleRuleError(
          'schedule_invalid_rule',
          `cron.${spec.name} value ${text} is outside ${spec.min}-${spec.max}`,
        );
      }
      return v;
    };
    if (stepped) {
      const step = Number.parseInt(stepped[2] as string, 10);
      if (step < 1) {
        throw new ScheduleRuleError(
          'schedule_invalid_rule',
          `cron.${spec.name} step must be a positive integer`,
        );
      }
      const base = stepped[1] as string;
      const start = base === '*' ? spec.min : readValue(base.split('-')[0] as string);
      const end =
        base === '*'
          ? spec.max
          : base.includes('-')
            ? readValue(base.split('-')[1] as string)
            : start;
      if (start > end) {
        throw new ScheduleRuleError(
          'schedule_invalid_rule',
          `cron.${spec.name} range ${start}-${end} is inverted`,
        );
      }
      for (let v = start; v <= end; v += step) values.add(v);
      continue;
    }
    if (range) {
      const start = readValue(range[1] as string);
      const end = readValue(range[2] as string);
      if (start > end) {
        throw new ScheduleRuleError(
          'schedule_invalid_rule',
          `cron.${spec.name} range ${start}-${end} is inverted`,
        );
      }
      for (let v = start; v <= end; v += 1) values.add(v);
      continue;
    }
    if (single) {
      values.add(readValue(single[1] as string));
      continue;
    }
    invalid();
  }
  if (values.size === 0) invalidField();
  return { values, star };
}

/** 解析 5 字段 cron；非法 → 抛 ScheduleRuleError。 */
export function parseCronExpression(expression: string): CronSpec {
  if (typeof expression !== 'string') {
    throw new ScheduleRuleError('schedule_invalid_rule', 'cron.expression must be a string');
  }
  const tokens = expression.trim().split(/\s+/u);
  if (tokens.length !== 5) {
    throw new ScheduleRuleError(
      'schedule_invalid_rule',
      `cron.expression must have exactly 5 fields (minute hour day-of-month month day-of-week), got ${tokens.length}`,
    );
  }
  const [m, h, dom, mon, dow] = tokens as [string, string, string, string, string];
  return {
    minute: parseCronField(m, CRON_FIELDS[0] as FieldSpec),
    hour: parseCronField(h, CRON_FIELDS[1] as FieldSpec),
    dom: parseCronField(dom, CRON_FIELDS[2] as FieldSpec),
    month: parseCronField(mon, CRON_FIELDS[3] as FieldSpec),
    dow: parseCronField(dow, CRON_FIELDS[4] as FieldSpec),
  };
}

/**
 * 规范化 cron 表达式（空白折叠 + 字段顺序校验），用于「等价规则不重写存储」的比较。
 *   只做字面规范化，不做集合级重编码（保持用户可读的写法）。
 */
export function canonicalizeCron(expression: string): string {
  parseCronExpression(expression);
  return expression.trim().split(/\s+/u).join(' ');
}

/** Vixie 日字段匹配：两者都限定时取 OR，否则由限定的那一个决定。 */
function cronDayMatches(spec: CronSpec, day: number, dow: number): boolean {
  const domOk = spec.dom.values.has(day);
  const dowOk = spec.dow.values.has(dow);
  if (spec.dom.star && spec.dow.star) return true;
  if (spec.dom.star) return dowOk;
  if (spec.dow.star) return domOk;
  return domOk || dowOk;
}

// ─── 下一次目标计算 ──────────────────────────────────────────────────────────

/** 在本地日历上按天推进，求第一个严格晚于 fromMs 的匹配时刻。 */
function nextZonedMatch(
  fromMs: number,
  timeZone: string,
  dayMatches: (p: ZonedParts) => boolean,
  hours: readonly number[],
  minutes: readonly number[],
  seconds: readonly number[],
): number | null {
  // 从 fromMs 所在本地日期的前一天开始扫（跨时区偏移最多 1 天）
  let cursor = fromMs - 24 * 3_600_000;
  for (let day = 0; day <= MAX_SEARCH_DAYS; day += 1) {
    const p = zonedParts(cursor, timeZone);
    if (dayMatches(p)) {
      for (const hour of hours) {
        for (const minute of minutes) {
          for (const second of seconds) {
            const target = zonedTimeToUtc(
              {
                year: p.year,
                month: p.month,
                day: p.day,
                hour,
                minute,
                second,
              },
              timeZone,
            );
            if (target > fromMs) return target;
          }
        }
      }
    }
    // 推进到下一个本地日历日的正午（避开 DST 切换点）
    cursor =
      zonedTimeToUtc(
        { year: p.year, month: p.month, day: p.day, hour: 12, minute: 0, second: 0 },
        timeZone,
      ) +
      24 * 3_600_000;
  }
  return null;
}

function sorted(set: Set<number>): number[] {
  return [...set].sort((a, b) => a - b);
}

function nextCronTarget(rule: CronRule, fromMs: number): number | null {
  const spec = parseCronExpression(rule.expression);
  return nextZonedMatch(
    fromMs,
    rule.timeZone,
    (p) => spec.month.values.has(p.month) && cronDayMatches(spec, p.day, p.dow),
    sorted(spec.hour.values),
    sorted(spec.minute.values),
    [0],
  );
}

function nextDailyTarget(rule: DailyRule, fromMs: number): number | null {
  const t = parseLocalTime(rule.time);
  return nextZonedMatch(fromMs, rule.timeZone, () => true, [t.hour], [t.minute], [t.second]);
}

function nextWeeklyTarget(rule: WeeklyRule, fromMs: number): number | null {
  const t = parseLocalTime(rule.time);
  const iso = new Set(rule.weekdays);
  // ISO 1..7（周一=1）→ cron dow 0..6（周日=0）
  const dows = new Set([...iso].map((d) => (d === 7 ? 0 : d)));
  return nextZonedMatch(
    fromMs,
    rule.timeZone,
    (p) => dows.has(p.dow),
    [t.hour],
    [t.minute],
    [t.second],
  );
}

/** 校验规则并返回规范化后的规则（不合法 → 抛 ScheduleRuleError）。 */
export function normalizeRule(rule: ScheduleRule): ScheduleRule {
  switch (rule.kind) {
    case 'after': {
      if (!Number.isSafeInteger(rule.afterSeconds) || rule.afterSeconds <= 0) {
        throw new ScheduleRuleError(
          'schedule_invalid_rule',
          'after.afterSeconds must be a positive integer',
        );
      }
      return { kind: 'after', afterSeconds: rule.afterSeconds };
    }
    case 'at': {
      const ms = Date.parse(rule.at);
      if (Number.isNaN(ms)) {
        throw new ScheduleRuleError(
          'schedule_invalid_rule',
          `at must be an RFC 3339 date-time, got ${JSON.stringify(rule.at)}`,
        );
      }
      return { kind: 'at', at: new Date(ms).toISOString() };
    }
    case 'every': {
      if (!Number.isSafeInteger(rule.everySeconds) || rule.everySeconds < MIN_EVERY_SECONDS) {
        throw new ScheduleRuleError(
          'schedule_invalid_rule',
          `every.everySeconds must be an integer >= ${MIN_EVERY_SECONDS}`,
        );
      }
      return { kind: 'every', everySeconds: rule.everySeconds };
    }
    case 'daily': {
      if (!isValidTimeZone(rule.timeZone)) {
        throw new ScheduleRuleError(
          'schedule_invalid_rule',
          `daily.timeZone must be an IANA zone, got ${JSON.stringify(rule.timeZone)}`,
        );
      }
      const t = parseLocalTime(rule.time);
      const time = `${pad2(t.hour)}:${pad2(t.minute)}:${pad2(t.second)}`;
      return { kind: 'daily', time, timeZone: rule.timeZone };
    }
    case 'weekly': {
      if (!isValidTimeZone(rule.timeZone)) {
        throw new ScheduleRuleError(
          'schedule_invalid_rule',
          `weekly.timeZone must be an IANA zone, got ${JSON.stringify(rule.timeZone)}`,
        );
      }
      const t = parseLocalTime(rule.time);
      const weekdays = [...new Set(rule.weekdays)].sort((a, b) => a - b);
      if (weekdays.length === 0 || weekdays.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) {
        throw new ScheduleRuleError(
          'schedule_invalid_rule',
          'weekly.weekdays must be ISO weekdays 1 (Monday) through 7 (Sunday)',
        );
      }
      const time = `${pad2(t.hour)}:${pad2(t.minute)}:${pad2(t.second)}`;
      return { kind: 'weekly', time, weekdays, timeZone: rule.timeZone };
    }
    case 'cron': {
      if (!isValidTimeZone(rule.timeZone)) {
        throw new ScheduleRuleError(
          'schedule_invalid_rule',
          `cron.timeZone must be an IANA zone, got ${JSON.stringify(rule.timeZone)}`,
        );
      }
      return {
        kind: 'cron',
        expression: canonicalizeCron(rule.expression),
        timeZone: rule.timeZone,
      };
    }
    default: {
      const _exhaustive: never = rule;
      throw new ScheduleRuleError(
        'schedule_invalid_rule',
        `unknown rule kind: ${JSON.stringify((_exhaustive as { kind?: unknown }).kind)}`,
      );
    }
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 两条规范化规则是否等价（用于「等价改动不重写存储」）。 */
export function rulesEqual(a: ScheduleRule, b: ScheduleRule): boolean {
  return JSON.stringify(normalizeRule(a)) === JSON.stringify(normalizeRule(b));
}

/**
 * 创建 / 改规则时的首个目标：第一个严格晚于 fromMs 的触发时刻。
 *   after → fromMs + afterSeconds
 *   at    → 规则自带时刻（必须晚于 fromMs，否则由 caller 判定是否立即补投）
 *   every → fromMs + everySeconds
 *   daily / weekly / cron → 目标时区下的下一个匹配时刻
 */
export function computeFirstTarget(rule: ScheduleRule, fromMs: number): number | null {
  const normalized = normalizeRule(rule);
  switch (normalized.kind) {
    case 'after':
      return fromMs + normalized.afterSeconds * 1000;
    case 'at':
      return Date.parse(normalized.at);
    case 'every':
      return fromMs + normalized.everySeconds * 1000;
    case 'daily':
      return nextDailyTarget(normalized, fromMs);
    case 'weekly':
      return nextWeeklyTarget(normalized, fromMs);
    case 'cron':
      return nextCronTarget(normalized, fromMs);
  }
}

export interface Occurrence {
  /** 本次应投递的那一次（≤ nowMs 的最近一次到期）。 */
  occurrenceAt: number;
  /** 下一次目标；undefined = 规则已无后续（一次性 / 超出搜索上限）。 */
  nextScheduledAt?: number;
}

/**
 * 到期后的投递决策：给定已提交目标 target 与当前时刻 nowMs（nowMs >= target）。
 *   * 一次性规则 → occurrenceAt = target，无后续
 *   * every     → 只投递最近一次到期，下一次 = occurrence + interval（不逐条回放）
 *   * daily / weekly / cron → occurrence = target（已提交目标即最早未投递那次），
 *     下一次 = 目标时区下第一个严格晚于 nowMs 的匹配时刻
 */
export function resolveOccurrence(rule: ScheduleRule, targetMs: number, nowMs: number): Occurrence {
  const normalized = normalizeRule(rule);
  if (normalized.kind === 'after' || normalized.kind === 'at') {
    return { occurrenceAt: targetMs };
  }
  const recurring = normalized as RecurringRule;
  if (recurring.kind === 'every') {
    const interval = recurring.everySeconds * 1000;
    const steps = Math.max(0, Math.floor((nowMs - targetMs) / interval));
    const occurrenceAt = targetMs + steps * interval;
    return { occurrenceAt, nextScheduledAt: occurrenceAt + interval };
  }
  const next =
    recurring.kind === 'daily'
      ? nextDailyTarget(recurring, nowMs)
      : recurring.kind === 'weekly'
        ? nextWeeklyTarget(recurring, nowMs)
        : nextCronTarget(recurring, nowMs);
  return next === null
    ? { occurrenceAt: targetMs }
    : { occurrenceAt: targetMs, nextScheduledAt: next };
}

/** 规则的人类可读描述（UI / 模型展示）。 */
export function describeRule(rule: ScheduleRule): string {
  const r = normalizeRule(rule);
  switch (r.kind) {
    case 'after':
      return `一次性：${formatDuration(r.afterSeconds)}后`;
    case 'at':
      return `一次性：${r.at}`;
    case 'every':
      return `每 ${formatDuration(r.everySeconds)}`;
    case 'daily':
      return `每天 ${r.time}（${r.timeZone}）`;
    case 'weekly': {
      const names = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'];
      return `每周 ${r.weekdays.map((d) => names[d]).join('、')} ${r.time}（${r.timeZone}）`;
    }
    case 'cron':
      return `cron ${r.expression}（${r.timeZone}）`;
  }
}

function formatDuration(seconds: number): string {
  if (seconds % 86400 === 0) return `${seconds / 86400} 天`;
  if (seconds % 3600 === 0) return `${seconds / 3600} 小时`;
  if (seconds % 60 === 0) return `${seconds / 60} 分钟`;
  return `${seconds} 秒`;
}

/** 供工具层 / IPC 复用：安全地把任意输入解析成规则（失败返回错误而非抛）。 */
export function tryNormalizeRule(
  input: unknown,
): { ok: true; rule: ScheduleRule } | { ok: false; message: string } {
  try {
    if (!input || typeof input !== 'object') {
      return { ok: false, message: 'rule must be an object' };
    }
    return { ok: true, rule: normalizeRule(input as ScheduleRule) };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}
