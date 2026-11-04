/**
 * §Cache-diag / P4：缓存前缀诊断插桩。
 *
 * 背景（2026-11-03 在 MiniMax-M3 上实测到的行为）：
 *   provider 侧是 OpenAI 式「自动前缀缓存」——缓存单元 = 整个请求
 *   （tools + system + history + 当前消息），按**内容**匹配。
 *   证据：usage_record 里 cached(N+1) ≈ prompt(N)（见 docs/ADR-0085 §cache-diag）。
 *
 *   由此推出两个事实：
 *   1) provider 的缓存单元 ≠ 我们设的「稳定 system 段」；
 *      cached / cacheable 可以 > 1（实测 485%），拿它算「前缀命中率」没有意义。
 *   2) 只要请求**最开头**的一段内容变了，后面全部作废。
 *      实测断链时 cached 只剩 ~130~190 token —— 分叉点远在稳定段内部。
 *
 * 本模块只回答一个问题：**那一轮到底哪一段变了？**
 *   每次 LLM 请求落一条 JSON 到 <dataDir>/cache-diag.log：
 *     - 每个 system 段（core / capabilities / project / session_stable / ...）的 hash
 *     - tools schema 的 hash
 *     - 稳定前缀整体 hash
 *     - 与**上一次请求**相比哪些段变了（changed）
 *   断链那一轮看 changed 即可定位到具体段，无需再猜。
 *
 * 开关：
 *   - SHANHAI_CACHE_DIAG=0      → 完全关闭（不写文件、不打 console）
 *   - SHANHAI_CACHE_DIAG=1      → 额外打 console（排障时用；默认不打）
 *   - SHANHAI_CACHE_DIAG_FILE   → 诊断日志落盘路径（runtime bootstrap 默认设成
 *                                 <dataDir>/cache-diag.log）
 */

import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** 单个 system 段的快照（hash 来自 PromptBuilder.section() 的 sha256Hex(text)） */
export interface CacheDiagSectionSnapshot {
  name: string;
  hash: string;
  tokens: number;
}

/** 一次 LLM 请求的「请求前缀构成」快照 */
export interface CacheDiagSnapshot {
  sections: CacheDiagSectionSnapshot[];
  /** tools schema 列表的 hash（tools 走 body.tools 单独下发，不在 messages 里，
   *  但 provider 侧的缓存前缀包含它 —— 工具集一变就可能整条链作废） */
  toolsHash: string;
  toolsCount: number;
  /** 稳定 system 段占多少条 message（= breakpoint[0] + 1） */
  stableMessages: number;
  /** 稳定前缀整体 hash（PromptBuilder.cachePrefixHash） */
  prefixHash: string;
}

/** 诊断日志体积上限（超了清空重来；诊断日志不需要保留历史） */
const MAX_DIAG_BYTES = 4 * 1024 * 1024;

export function sha8(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 8);
}

/** 是否开启诊断（默认开；SHANHAI_CACHE_DIAG=0 关闭） */
export function isCacheDiagEnabled(): boolean {
  return process.env['SHANHAI_CACHE_DIAG'] !== '0';
}

/**
 * 采集一次请求的前缀快照。
 * @param sections system.* 段的 name / text / hash / tokens
 * @param toolSchemas 下发给 provider 的 tools schema 列表
 */
export function captureCacheDiag(input: {
  sections: ReadonlyArray<{ name: string; hash: string; tokens: number }>;
  toolSchemas: unknown;
  stableMessages: number;
  prefixHash: string;
}): CacheDiagSnapshot {
  return {
    sections: input.sections.map((s) => ({
      name: s.name,
      hash: s.hash.slice(0, 8),
      tokens: s.tokens,
    })),
    toolsHash: sha8(JSON.stringify(input.toolSchemas ?? [])),
    toolsCount: Array.isArray(input.toolSchemas) ? input.toolSchemas.length : 0,
    stableMessages: input.stableMessages,
    prefixHash: input.prefixHash.slice(0, 8),
  };
}

/**
 * 与上一次请求的快照对比，返回「变了的部分」。
 *   - 段名：system.core / system.capabilities / ...
 *   - `tools[]`：tools schema 变了
 *   - `xxx(new)` / `xxx(removed)`：段新增 / 消失
 * prev 为 null（进程内第一次请求）→ 返回空数组。
 */
export function diffCacheDiag(prev: CacheDiagSnapshot | null, cur: CacheDiagSnapshot): string[] {
  if (prev === null) return [];
  const changed: string[] = [];
  const prevMap = new Map(prev.sections.map((s) => [s.name, s.hash]));
  for (const s of cur.sections) {
    const p = prevMap.get(s.name);
    if (p === undefined) {
      changed.push(`${s.name}(new)`);
      continue;
    }
    if (p !== s.hash) changed.push(s.name);
    prevMap.delete(s.name);
  }
  for (const name of prevMap.keys()) changed.push(`${name}(removed)`);
  if (prev.toolsHash !== cur.toolsHash) changed.push('tools[]');
  return changed;
}

/** 写一条诊断行：落文件（若配置了路径）+ 打 console。失败不影响主流程。 */
export function emitCacheDiag(line: string): void {
  if (!isCacheDiagEnabled()) return;
  const file = process.env['SHANHAI_CACHE_DIAG_FILE'];
  if (file !== undefined && file.length > 0) {
    try {
      mkdirSync(dirname(file), { recursive: true });
      try {
        if (statSync(file).size > MAX_DIAG_BYTES) writeFileSync(file, '');
      } catch {
        /* 文件不存在 → 首次写入 */
      }
      appendFileSync(file, `${line}\n`);
    } catch {
      /* 诊断失败不影响主流程 */
    }
  }
  // console 输出仅在显式 SHANHAI_CACHE_DIAG=1 时开启（默认静默，避免刷屏）。
  // biome-ignore lint/suspicious/noConsole: 排障时需要看控制台；默认不开
  if (process.env['SHANHAI_CACHE_DIAG'] === '1') console.log(`[cache-diag] ${line}`);
}
