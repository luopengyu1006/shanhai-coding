// A-1 / ADR-0022：tools-builtin 的 grepTool 经 ctx.services.retrieval 注入 lexical 检索能力。
//   本文件把 @shanhai/retrieval 的 RipgrepAdapter 包成 RipgrepSearchService（contracts 最小面接口）。
//   与 B-02 的 WorkingMemoryServiceHandle 同型策略（接口最小化、绝不退回占位）。
//
//   设计与 B-02 同型理由：
//     ① §3.2 防循环：tools-builtin 不直接依赖 @shanhai/kernel；检索亦走接口契约，
//        runtime（M1-21）负责把 retrieval 的 RipgrepAdapter 桥接为该接口挂上。
//     ② 单元测试可注入 InMemoryRipgrepSearchService（无需 spawn ripgrep）。
//     ③ grepTool 对 rg 的调用语义稳定（pattern/paths/glob/caseInsensitive/maxResults）。

import type {
  RipgrepSearchHit,
  RipgrepSearchOptions,
  RipgrepSearchResult,
  RipgrepSearchService,
  RipgrepSearchStats,
} from '@shanhai/contracts';
import {
  RetrievalInternalError,
  RgNotFoundError,
  RgVersionIncompatibleError,
} from '@shanhai/contracts';
import type { RgAdapter, RgAdapterFactory, RgHit, RgSearchOpts } from '@shanhai/retrieval';
import { RG_ADAPTER_FACTORY } from '@shanhai/retrieval';

export interface RipgrepSearchAdapterOptions {
  /**
   * 检索适配器工厂；缺省 = RG_ADAPTER_FACTORY（真实 spawn ripgrep）。
   * 单元测试可注入伪工厂，避免 spawn。
   */
  factory?: RgAdapterFactory;
  /** 直接注入已构造的 RgAdapter；优先于 factory.create() */
  adapter?: RgAdapter;
  /** 默认 cwd；缺省 process.cwd() */
  defaultCwd?: string;
  /**
   * ripgrep 定位失败或调用抛错时，是否把 ShanhaiError 透传出去。
   * 缺省 false：吞 ShanhaiError 改为空数组（grepTool 期望"无命中 = 空数组"语义）。
   *   仅当调用方明确希望区分"无命中"与"rg 不可用"时设为 true。
   */
  propagateErrors?: boolean;
}

/**
 * 把 RgAdapter 包成 RipgrepSearchService：
 *   - search 接收最小面参数，委托给 RgAdapter.search；
 *   - 流式 AsyncIterable<RgHit> 折叠为 Array<RipgrepSearchHit>；
 *   - 默认 cwd 注入；glob/caseInsensitive/fixedStrings/maxResults 全透传；
 *   - ShanhaiError 处理见 RipgrepSearchAdapterOptions.propagateErrors。
 */
export class RipgrepSearchAdapter implements RipgrepSearchService {
  private readonly adapter: RgAdapter;
  private readonly defaultCwd: string;
  private readonly propagateErrors: boolean;

  constructor(
    adapter: RgAdapter,
    opts: Pick<RipgrepSearchAdapterOptions, 'defaultCwd' | 'propagateErrors'> = {},
  ) {
    this.adapter = adapter;
    this.defaultCwd = opts.defaultCwd ?? process.cwd();
    this.propagateErrors = opts.propagateErrors === true;
  }

  async search(opts: RipgrepSearchOptions): Promise<RipgrepSearchResult> {
    const offset = Math.max(0, opts.offset ?? 0);
    const limit = opts.maxResults;
    // summary 统计在 generator finally 里回调，用 holder 承接
    const holder: { stats: RipgrepSearchStats | undefined } = { stats: undefined };
    const rgOpts: RgSearchOpts = {
      pattern: opts.pattern,
      paths: opts.paths,
      ...(opts.glob !== undefined ? { glob: opts.glob } : {}),
      ...(opts.caseInsensitive === true ? { caseInsensitive: true } : {}),
      // 多取 1 条用于判定 hasMore（offset 不消耗 maxResults）
      ...(limit !== undefined ? { maxResults: offset + limit + 1 } : {}),
      cwd: opts.cwd ?? this.defaultCwd,
      ...(opts.fixedStrings === true ? { fixedStrings: true } : {}),
      ...(opts.contextLines !== undefined ? { contextLines: opts.contextLines } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      onStats: (s) => {
        holder.stats = s;
      },
    };
    let iter: AsyncIterable<RgHit>;
    try {
      iter = await this.adapter.search(rgOpts);
    } catch (e) {
      // RgNotFoundError / RgVersionIncompatibleError / RetrievalInternalError
      // 默认吞为「无结果」，让 grepTool 与"无命中"语义对齐；
      // 调用方需要区分「无命中」与「rg 不可用」时显式 propagateErrors=true。
      if (this.propagateErrors) throw e;
      return { hits: [], hasMore: false };
    }

    const hits: RipgrepSearchHit[] = [];
    let skipped = 0;
    let returned = 0;
    let overflow = false;
    try {
      for await (const hit of iter) {
        if (hit.isContext === true) {
          // offset 之前命中的上下文一并丢弃；落到当前页后保留上下文行
          if (skipped >= offset) hits.push({ ...hit });
          continue;
        }
        if (skipped < offset) {
          skipped += 1;
          continue;
        }
        if (limit !== undefined && returned >= limit) {
          overflow = true;
          break;
        }
        hits.push({ ...hit });
        returned += 1;
      }
    } catch (e) {
      if (this.propagateErrors) throw e;
      // 流式消费中途失败（典型为退出码 ≥2）——已收集的部分保留，
      //   但为符合 grepTool「无命中 = 空数组」语义，整段丢弃。
      return { hits: [], hasMore: false };
    }

    const stats = holder.stats;
    let hasMore = overflow;
    if (!hasMore && stats?.complete === true && stats.matchedLines !== undefined) {
      hasMore = offset + returned < stats.matchedLines;
    }
    return {
      hits,
      ...(stats !== undefined ? { stats } : {}),
      hasMore,
    };
  }
}

export interface CreateRipgrepSearchAdapterOptions extends RipgrepSearchAdapterOptions {}

/**
 * 一行装配（与 B-02 createWorkingMemoryServiceHandle 同型）：
 *   runtime（M1-21/A-1）调用 createRipgrepSearchService() 拿到 RipgrepSearchService，
 *   挂到 ctx.services.retrieval。
 */
export function createRipgrepSearchService(
  opts: CreateRipgrepSearchAdapterOptions = {},
): RipgrepSearchService {
  const adapter = opts.adapter ?? opts.factory?.create() ?? RG_ADAPTER_FACTORY.create();
  return new RipgrepSearchAdapter(adapter, opts);
}

/**
 * 预热：在 bootstrap 早期异步触发 locate + 探测版本，
 *   把"首次 grep 调用被 locate 阻塞"的尾延迟摊到启动期。
 *   调用失败不回退（运行时 grep 调用仍会再次 locate / 抛错）。
 */
export async function warmupRipgrepSearch(handle: RipgrepSearchService): Promise<void> {
  await handle.search({ pattern: '__shanhai_warmup_no_match__', paths: ['.'], maxResults: 1 });
}

/**
 * InMemoryRipgrepSearchService —— 单元测试替身。
 *   与 grepTool 的契约一致（不依赖 RgAdapter 真实 spawn）；
 *   接受一个同步预设数组，每个 hit 必须以绝对路径或与 paths 中任意项前缀匹配，
 *   否则忽略（模拟 ripgrep 只搜指定路径）。
 */
export class InMemoryRipgrepSearchService implements RipgrepSearchService {
  private readonly allHits: RipgrepSearchHit[];

  constructor(hits: RipgrepSearchHit[]) {
    this.allHits = hits;
  }

  async search(opts: RipgrepSearchOptions): Promise<RipgrepSearchResult> {
    const offset = Math.max(0, opts.offset ?? 0);
    const limit = opts.maxResults;
    const matched: RipgrepSearchHit[] = [];
    for (const hit of this.allHits) {
      if (!opts.paths.some((p) => hit.file.startsWith(p))) continue;
      if (
        hit.isContext !== true &&
        !matchesPattern(
          hit.text,
          opts.pattern,
          opts.caseInsensitive === true,
          opts.fixedStrings === true,
        )
      ) {
        continue;
      }
      matched.push(hit);
    }
    const page =
      limit !== undefined ? matched.slice(offset, offset + limit) : matched.slice(offset);
    const totalMatches = matched.filter((h) => h.isContext !== true);
    const stats: RipgrepSearchStats = {
      complete: true,
      matchedLines: totalMatches.length,
      matchedFiles: new Set(totalMatches.map((h) => h.file)).size,
    };
    return {
      hits: page.map((h) => ({ ...h })),
      stats,
      hasMore: offset + page.filter((h) => h.isContext !== true).length < totalMatches.length,
    };
  }
}

function matchesPattern(
  text: string,
  pattern: string,
  caseInsensitive: boolean,
  fixedStrings: boolean,
): boolean {
  if (fixedStrings) {
    return caseInsensitive
      ? text.toLowerCase().includes(pattern.toLowerCase())
      : text.includes(pattern);
  }
  try {
    const re = new RegExp(pattern, caseInsensitive ? 'i' : '');
    return re.test(text);
  } catch {
    // 无效正则：模拟 ripgrep 抛 RetrievalInternalError；为单元测试替身，按"无命中"处理
    return false;
  }
}

// Re-export ShanhaiError 类供上层做 isConfigInvalidError 等细化判定
export { RetrievalInternalError, RgNotFoundError, RgVersionIncompatibleError };
