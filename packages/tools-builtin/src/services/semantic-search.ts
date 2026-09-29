// A-2 / ADR-0023：tools-builtin 的 retrieval_search 工具经 ctx.services.semantic 注入 semantic
//   通道能力。本文件把 @shanhai/retrieval 的 SemanticChannelSource（已包含 §5.6.4 dim mismatch /
//   后端缺失降级）包成 SemanticSearchService（contracts 最小面接口）。
//   与 A-1 / B-02 同型策略（接口最小化、绝不退回占位）。
//
//   设计要点：
//     ① §3.2 防循环：tools-builtin 不直接依赖 @shanhai/kernel；通过 @shanhai/retrieval 间接复用
//        SemanticChannelSource，runtime（M1-21）负责装配语义通道三件套
//        （EmbeddingBackend + VectorBackend + SemanticChannelSource）。
//     ② 单元测试可注入 InMemorySemanticSearchService（无需 embedding / vector backend）。
//     ③ ChannelSource.fetch 返回 error=never；本 adapter 把 ShanhaiError 透传给 retrieval_search
//        工具，按 §0.4 显式抛错（与 A-1 grepTool 同型：默认「无命中 = 空数组」语义 + 调用方
//        propagateErrors 控制）。

import type {
  ChannelSource,
  EmbeddingBackend,
  SemanticSearchHit,
  SemanticSearchOptions,
  SemanticSearchService,
  VectorBackend,
  VectorSearchHit,
} from '@shanhai/contracts';
import { RetrievalInternalError, ShanhaiError } from '@shanhai/contracts';
import {
  reconcileSemanticEnabledFromDimensionTriple,
  type SemanticChannelSource,
  tryCreateSemanticSource,
} from '@shanhai/retrieval';

export interface SemanticSearchAdapterOptions {
  /**
   * §5.6.4 通道状态决策依赖：与已落库向量索引的三向校验（stored vs expected）。
   *   缺省不过三向校验，channel 默认 enabled。
   */
  storedTriple?: { backend: string; model: string; dims: number } | null;
  /**
   * 期望 embedding 三向：调用方传入时与 storedTriple 做 §5.6.4 校验。
   */
  expectedTriple?: { backend: 'api' | 'local'; model: string; dims: number };
  /**
   * semantic channel 后端缺失 / dim mismatch 时，是否把 ShanhaiError 透传出去。
   * 缺省 false：吞错返空数组（与 ChannelSource.fetch 的 error=never 契约一致，
   *   retrieval_search 工具按 §0.4 显式抛错由 ToolValidationError 处理）。
   */
  propagateErrors?: boolean;
}

/**
 * 把 SemanticChannelSource 包成 SemanticSearchService：
 *   - search 接收最小面参数（query / topK / minScore），委托给 SemanticChannelSource.fetch；
 *   - 把 ChannelSource 返回的 (id, VectorSearchHit payload) 列表转成 SemanticSearchHit
 *     （用 metadata 补 filePath / startLine / endLine / snippet；缺则退化为「id-only」形态）；
 *   - 通过 reconcileSemanticEnabledFromDimensionTriple 在构造时跑三向校验并 setEnabled。
 */
export class SemanticSearchAdapter implements SemanticSearchService {
  readonly enabled: boolean;
  private readonly source: SemanticChannelSource;
  private readonly propagateErrors: boolean;
  private readonly expectedTriple:
    | { backend: 'api' | 'local'; model: string; dims: number }
    | undefined;

  constructor(source: SemanticChannelSource, opts: SemanticSearchAdapterOptions = {}) {
    this.source = source;
    this.propagateErrors = opts.propagateErrors === true;
    this.expectedTriple = opts.expectedTriple;
    // §5.6.4 三向校验（如有期望三向）
    if (opts.expectedTriple !== undefined) {
      reconcileSemanticEnabledFromDimensionTriple(
        this.source,
        opts.storedTriple ?? null,
        opts.expectedTriple,
      );
    }
    this.enabled = this.source.enabled;
  }

  async search(opts: SemanticSearchOptions): Promise<SemanticSearchHit[]> {
    if (!this.enabled) return [];
    const topK = opts.topK ?? 10;
    let r: Awaited<ReturnType<ChannelSource['fetch']>>;
    try {
      r = await this.source.fetch(opts.query, topK);
    } catch (e) {
      if (this.propagateErrors && e instanceof ShanhaiError) throw e;
      return [];
    }
    const items = r.ok ? r.value : [];
    const minScore = opts.minScore;
    const out: SemanticSearchHit[] = [];
    for (const it of items) {
      const hit = toSemanticSearchHit(it.id, it.payload);
      if (minScore !== undefined && hit.score < minScore) continue;
      out.push(hit);
      if (out.length >= topK) break;
    }
    return out;
  }
}

function toSemanticSearchHit(id: string, payload: unknown): SemanticSearchHit {
  // payload 是 VectorSearchHit（§5.6.6 落库约定：metadata 含 filePath / startLine / endLine / snippet）。
  // §M3-01 sqlite-vec metadata = unknown 的限制：metadata 是 JSON 化的 Record<string, unknown>，
  //   这里做强类型收紧（缺则退化）。
  const p = payload as VectorSearchHit | undefined;
  const meta = (p?.metadata ?? {}) as {
    filePath?: string;
    startLine?: number;
    endLine?: number;
    snippet?: string;
  };
  return {
    id,
    filePath: meta.filePath ?? '',
    startLine: meta.startLine ?? 0,
    endLine: meta.endLine ?? 0,
    snippet: meta.snippet ?? '',
    score: p?.score ?? 0,
  };
}

export interface CreateSemanticSearchServiceOptions extends SemanticSearchAdapterOptions {
  projectKey: string;
  embedding: EmbeddingBackend;
  vector: VectorBackend;
}

/**
 * 一行装配（与 A-1 createRipgrepSearchService / B-02 createWorkingMemoryServiceHandle 同型）：
 *   runtime（M1-21 / A-2）调用 createSemanticSearchService 拿到 SemanticSearchService，
 *   挂到 ctx.services.semantic。
 *
 *   行为：
 *     - 任何依赖缺失（embedding / vector / expected dims）→ 返回「channel disabled」的
 *       SemanticSearchAdapter（按 §5.6.4 / §18.3 降级语义）；
 *     - 调用方传入 propagateErrors: true 时把 ShanhaiError 透传给工具，工具按 §0.4 显式抛错；
 *     - 默认 propagateErrors: false 时按空数组返回（与 ChannelSource.fetch error=never 一致）。
 */
export function createSemanticSearchService(
  opts: CreateSemanticSearchServiceOptions,
): SemanticSearchService {
  // §3.2 DI / §5.6.4 降级：依赖任一缺失 → 直接返 disabled，不让 ChannelSource 在 spec 访问上抛错
  if (!opts.embedding || !opts.vector) {
    return new DisabledSemanticSearchService();
  }
  const source = tryCreateSemanticSource(
    {
      embedding: opts.embedding,
      embeddingSpec: opts.embedding.spec,
      vector: opts.vector,
    },
    opts.projectKey,
  );
  if (source === null) {
    return new DisabledSemanticSearchService();
  }
  return new SemanticSearchAdapter(source, opts);
}

class DisabledSemanticSearchService implements SemanticSearchService {
  readonly enabled = false;
  async search(_opts: SemanticSearchOptions): Promise<SemanticSearchHit[]> {
    return [];
  }
}

/**
 * 预热：在 bootstrap 早期异步触发一次空查询（maxResults=1）走通 locate + 探测路径，
 *   把"首次检索被 locate 阻塞"的尾延迟摊到启动期。
 *   disabled 状态或抛错时不重试。
 */
export async function warmupSemanticSearch(handle: SemanticSearchService): Promise<void> {
  if (!handle.enabled) return;
  try {
    await handle.search({ query: '__shanhai_warmup_no_match__', topK: 1 });
  } catch (e) {
    if (!(e instanceof ShanhaiError) && !(e instanceof RetrievalInternalError)) throw e;
    void e;
  }
}

/**
 * InMemorySemanticSearchService —— 单元测试替身。
 *   与 retrieval_search 工具契约一致（不依赖真实 embedding / vector backend）；
 *   接受预设的 hit 列表；search 按 query 简单子串匹配过滤（取子串包含 query 的大小写不敏感
 *   匹配，模拟语义近似）。
 */
export class InMemorySemanticSearchService implements SemanticSearchService {
  readonly enabled: boolean;
  private readonly allHits: SemanticSearchHit[];

  constructor(hits: SemanticSearchHit[], opts: { enabled?: boolean } = {}) {
    this.allHits = hits;
    this.enabled = opts.enabled ?? true;
  }

  async search(opts: SemanticSearchOptions): Promise<SemanticSearchHit[]> {
    if (!this.enabled) return [];
    const q = opts.query.trim().toLowerCase();
    const topK = opts.topK ?? 10;
    const minScore = opts.minScore;
    const out: SemanticSearchHit[] = [];
    for (const hit of this.allHits) {
      if (q !== '') {
        const inSnippet = hit.snippet.toLowerCase().includes(q);
        const inFile = hit.filePath.toLowerCase().includes(q);
        if (!inSnippet && !inFile) continue;
      }
      if (minScore !== undefined && hit.score < minScore) continue;
      out.push(hit);
      if (out.length >= topK) break;
    }
    return out;
  }
}
