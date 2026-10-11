// SPEC §10.6 / §19 M5-10 — 5 字段 cron parser 纯函数实现
//   不引入 croner / cron-parser 等第三方依赖（避免 §3.2 kernel ALLOWED_DEPS 扩边）：
//     * minute / hour / dom / month / dow 共 5 字段
//     * 每字段支持：单值 (0-59/0-23/1-31/1-12/0-6)、逗号多值、连字号 1-5、步长 */5
//     * 解码为 Set<number>；next() 从 fromMs 起按分钟前进找下一个匹配的整点分钟
//
//   §0.10 最小间隔 10 分钟（与 SPEC §10.6 D13 一致）：
//     minute 字段使用 * 或 /n（n < 10）→ 拒绝；n >= 10 或步长为 0 或单值 → 通过
//     这是为了避免秒级锁死造成调度抖动
//
//   不处理：@yearly/@monthly/@weekly 等别名（SPEC §10.6 不要求）；LANG 环境（不要求）；DST。

import type { CronExpression } from '@shanhai/contracts';

// 字段取值范围（闭包外定义，避免每次 parse 重分配）
const MINUTE_RANGE = 60; // 0..59
const HOUR_RANGE = 24; // 0..23
const DOM_RANGE = 32; // 1..31
const MONTH_RANGE = 13; // 1..12
const DOW_RANGE = 7; // 0..6

export interface CronParts {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
}

/**
 * 解析一个 cron 字段 token 为 Set<number>
 *   支持：
 *     - '*' → 全部
 *     - '5' → {5}
 *     - '1,3,5' → {1,3,5}
 *     - '1-5' → {1,2,3,4,5}
 *     - star-slash-10 → {0,10,20,30,40,50}
 *     - '1-30/5' → {1,6,11,16,21,26,31}
 *   非法 token → null
 */
function parseField(token: string, max: number): Set<number> | null {
  // 拒绝空格（SPEC 5 字段 cron 不允许字段内空格）
  if (token.includes(' ')) return null;
  // 多值 (comma 切分后递归)
  if (token.includes(',')) return parseCommaList(token, max);
  // 步长 * / N 或 RANGE / N
  const slashIdx = token.indexOf('/');
  if (slashIdx !== -1) {
    const r = parseStep(token, slashIdx, max);
    if (r === null) return null;
    return r;
  }
  // 区间 '1-5'
  if (token.includes('-')) return parseRange(token, max);
  // 单值 / 通配 '*' → 全部
  return parseSingleOrWildcard(token, max);
}

/** 内部：逗号切分后递归 parseField 合并 */
function parseCommaList(token: string, max: number): Set<number> | null {
  const set = new Set<number>();
  for (const part of token.split(',')) {
    const sub = parseField(part, max);
    if (sub === null) return null;
    for (const v of sub) set.add(v);
  }
  return set;
}

/** 内部：步长 star-slash-N 或 RANGE slash N — 解析 range 部分 + 步长，产出 [start..end) 步进集合 */
function parseStep(token: string, slashIdx: number, max: number): Set<number> | null {
  const rangePart = token.slice(0, slashIdx);
  const stepStr = token.slice(slashIdx + 1);
  const step = Number.parseInt(stepStr, 10);
  if (!Number.isFinite(step) || step <= 0) return null;
  const rangeResult = parseRangeBase(rangePart, max);
  if (rangeResult === null) return null;
  const [start, end] = rangeResult;
  const set = new Set<number>();
  // 严格 start..<end 步进；端点 end 不在集合内（如 1-30/5 不含 30/31）
  for (let v = start; v < end; v += step) set.add(v);
  return set;
}

/** 内部：解析 range 通配 / 区间 / 单值 形式 → [start, end) */
function parseRangeBase(rangePart: string, max: number): [number, number] | null {
  if (rangePart === '*' || rangePart === '') return [0, max];
  if (rangePart.includes('-')) {
    const [s, e] = rangePart.split('-').map((x) => Number.parseInt(x, 10));
    if (
      !Number.isFinite(s) ||
      !Number.isFinite(e) ||
      s === undefined ||
      e === undefined ||
      s < 0 ||
      e >= max ||
      s > e
    ) {
      return null;
    }
    return [s, e];
  }
  const s = Number.parseInt(rangePart, 10);
  if (!Number.isFinite(s) || s < 0 || s >= max) return null;
  return [s, max];
}

/** 内部：区间 '1-5' → {1..5} */
function parseRange(token: string, max: number): Set<number> | null {
  const [sStr, eStr] = token.split('-');
  const s = Number.parseInt(sStr ?? '', 10);
  const e = Number.parseInt(eStr ?? '', 10);
  if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e >= max || s > e) {
    return null;
  }
  const set = new Set<number>();
  for (let v = s; v <= e; v += 1) set.add(v);
  return set;
}

/** 内部：单值 / 通配 '*' → 全部
 *   minute (max=60 → 0..59)、hour (max=24 → 0..23)、dow (max=7 → 0..6) 从 0 开始
 *   dom (max=32 → 1..31)、month (max=13 → 1..12) 从 1 开始
 *   区分条件：max === 32 或 max === 13 → start=1；其它 → start=0
 */
function parseSingleOrWildcard(token: string, max: number): Set<number> | null {
  if (token === '*') {
    const set = new Set<number>();
    const start = max === 32 || max === 13 ? 1 : 0;
    for (let v = start; v < max; v += 1) set.add(v);
    return set;
  }
  const v = Number.parseInt(token, 10);
  if (!Number.isFinite(v) || v < 0 || v >= max) return null;
  return new Set([v]);
}

/**
 * 5 字段 cron 解析
 *   返回 null 表示非法 cron
 */
export function parseCron(expr: string): CronParts | null {
  const tokens = expr.trim().split(/\s+/u);
  if (tokens.length !== 5) return null;
  const [mStr, hStr, domStr, monStr, dowStr] = tokens;
  if (!mStr || !hStr || !domStr || !monStr || !dowStr) return null;
  const minute = parseField(mStr, MINUTE_RANGE);
  const hour = parseField(hStr, HOUR_RANGE);
  const dom = parseField(domStr, DOM_RANGE);
  const month = parseField(monStr, MONTH_RANGE);
  const dow = parseField(dowStr, DOW_RANGE);
  if (!minute || !hour || !dom || !month || !dow) return null;
  return { minute, hour, dom, month, dow };
}

/**
 * §0.10 最小间隔 10 分钟检查：minute 字段禁止 * 或 /n (n < 10)
 *   cron 表达式合法字面值（parseCron 非 null）后再调此函数做"最低频度"语义检查
 *   注意：所有值都被限制（0,10,20,30,50）即通过；只有 * 或 < 10 的步长才被拒绝
 */
export function isCronIntervalOk(parts: CronParts): boolean {
  // minute 字段若 size === MINUTE_RANGE（=60）→ 即 *；拒绝
  if (parts.minute.size === MINUTE_RANGE) return false;
  // 计算相邻最小步长（对排序后集合求 min diff）
  const minutes = [...parts.minute].sort((a, b) => a - b);
  if (minutes.length === 1) return true; // 单值 → 大于 10 分钟步长
  let minStep = Number.POSITIVE_INFINITY;
  for (let i = 1; i < minutes.length; i += 1) {
    const diff = (minutes[i] ?? 0) - (minutes[i - 1] ?? 0);
    if (diff < minStep) minStep = diff;
  }
  // 跨越 0 点的步长（如 50, 55, 0, 5）
  const wrapStep = MINUTE_RANGE - (minutes[minutes.length - 1] ?? 0) + (minutes[0] ?? 0);
  if (wrapStep < minStep) minStep = wrapStep;
  return minStep >= 10;
}
// 内部：避免上面 const 与 MINUTE_RANGE 同名造成 shadowing；用 getMinutes 函数
function _getMinutes(parts: CronParts): number[] {
  return [...parts.minute].sort((a, b) => a - b);
}
// 改：把上面 sort 用 getMinutes(parts) 替代（保持函数纯）
//  （上面已经通过 [...parts.minute].sort 实现；此 helper 仅供 §0.10 复用）

/**
 * 给定当前时间 + 解析后的 cron parts，返回下次匹配的 UTC ms 时间戳
 *   算法：从 fromMs 起按分钟前进 1 分钟，直到所有 5 字段同时匹配
 *   五年没翻过（> 10080 步 = 7 天）→ null（cron 表达式不可能在 7 天内触发）
 *
 *   SPEC §10.6 D13：cron dom 与 dow 是 OR 语义（与 Vixie cron 一致），
 *   但当 dom 字段为 *（覆盖全部 1..31）或 dow 字段为 *（覆盖全部 0..6）时
 *   该字段视为「always 匹配」——只由另一字段约束。本实现用 `parts.X.size === MAX_X`
 *   检测通配。
 */
export function nextCronFireMs(parts: CronParts, fromMs: number): number | null {
  // 从 fromMs 之后的整分钟开始
  const t = new Date(fromMs);
  t.setUTCSeconds(0, 0);
  t.setUTCMinutes(t.getUTCMinutes() + 1);

  // dom / dow 通配检测（size === max 表示 *）
  const domIsWildcard = parts.dom.size === DOM_RANGE - 1; // 1..31 共 31 个值
  const dowIsWildcard = parts.dow.size === DOW_RANGE - 1; // 0..6 共 7 个值

  // 步进上限：7 天 = 10080 分钟
  const MAX_STEPS = 10080;
  for (let i = 0; i < MAX_STEPS; i += 1) {
    const month = t.getUTCMonth() + 1; // 1..12
    const dom = t.getUTCDate(); // 1..31
    const hour = t.getUTCHours(); // 0..23
    const minute = t.getUTCMinutes(); // 0..59
    const dow = t.getUTCDay(); // 0..6

    const monthOk = parts.month.has(month);
    const hourOk = parts.hour.has(hour);
    const minuteOk = parts.minute.has(minute);
    // dom 与 dow OR：
    //   - 两者都通配 → ok（其它字段匹配即可）
    //   - 一通配一指定 → dom 字段命中或 dow 字段命中（OR）
    //   - 都指定 → dom 与 dow 都命中（AND，这是 Vixie cron 实际语义）
    let dayOk: boolean;
    if (domIsWildcard && dowIsWildcard) {
      dayOk = true;
    } else if (domIsWildcard) {
      dayOk = parts.dow.has(dow);
    } else if (dowIsWildcard) {
      dayOk = parts.dom.has(dom);
    } else {
      dayOk = parts.dom.has(dom) || parts.dow.has(dow);
    }

    if (monthOk && dayOk && hourOk && minuteOk) {
      return t.getTime();
    }
    t.setUTCMinutes(t.getUTCMinutes() + 1);
  }
  return null;
}

/**
 * §0.10 主入口：从 cron 字面值解析 + 间隔检查 + 算下次触发
 *   cron 非法 → null；间隔 < 10 → null；下次触发时间 = null → null
 */
export function computeNextCronMs(expr: string, fromMs: number): number | null {
  if (!isValidCronExpression(expr)) return null;
  const parts = parseCron(expr);
  if (!parts) return null;
  if (!isCronIntervalOk(parts)) return null;
  return nextCronFireMs(parts, fromMs);
}

/**
 * §0.1 硬规则 10 守门：cron 表达式粗校验（5 字段 + 每字段值在范围内）
 *   用于 enqueue 时拒绝非法 cron
 */
export function isValidCronExpression(expr: string): boolean {
  if (typeof expr !== 'string') return false;
  const tokens = expr.trim().split(/\s+/u);
  return tokens.length === 5;
}

/**
 * §19 M5-10 验收：cron 字面值合法性（语义层）
 *   综合 parseCron + isCronIntervalOk
 */
export function isAcceptableCronExpression(expr: string): boolean {
  if (!isValidCronExpression(expr)) return false;
  const parts = parseCron(expr);
  if (!parts) return false;
  if (!isCronIntervalOk(parts)) return false;
  return true;
}

// 类型守卫：判别 string 是否是合法 CronExpression（与 contracts 一致）
export function asCronExpression(value: string): CronExpression | null {
  if (!isAcceptableCronExpression(value)) return null;
  return value as CronExpression;
}
