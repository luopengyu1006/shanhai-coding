// A-2 / ADR-0023：retrieval_search 工具（§19 M3-05）
//   本卡只交付 semantic 单通道路径；lexical / syntax 通道由 A-3 / 后续卡按 §8.3 RRF
//   三通道融合接入（届时把 retrieval_search 的实现从「单通道」升级为「三通道 RRF」，
//   工具面签名保持不变）。当前实现按「最小可用」原则：调用 ctx.services.semantic，
//   缺则按 §0.4 显式抛错。
//
// §19 M3-04 验收「查询『登录校验』能命中 `verifyCredentials`」的语义能力由真实 embedding 后端
//   提供（本地 ONNX 通道 M6-04 接真后即可）；当前 mock / hash 后端仅保证装配链路通，
//   不保证召回质量。

import {
  err,
  ok,
  type Result,
  type SemanticSearchService,
  type Tool,
  ToolNotFoundError,
  ToolValidationError,
} from '@shanhai/contracts';
import type { RetrievalSearchInput, RetrievalSearchOutput } from './manifest.ts';
import { emptyMeta, makeManifest } from './manifest.ts';

export const retrievalSearchTool: Tool<RetrievalSearchInput, RetrievalSearchOutput> = {
  manifest: makeManifest({
    name: 'retrieval_search',
    title: 'Retrieval Search (semantic)',
    description:
      '语义通道检索：query → embedding → 向量后端 KNN。返回 topK 命中（id / filePath / lineRange / snippet / score）。',
    whenToUse: '需要跨语言 / 同义实现召回时（如『登录校验』能命中 `verifyCredentials`）',
    whenNotToUse:
      '精确文件名 / 字面量匹配用 grep；结构化符号用 codeintel_*；语义通道未装配或 dim 不一致时本工具显式抛错',
    permission: 'read',
    stages: ['explore', 'implement', 'verify'],
    tags: ['search', 'semantic'],
    concurrencySafe: true,
    // P1-8：当前实现只走 semantic 通道，未装配 semantic 时必然失败 → 声明为硬依赖
    requiredCapabilities: ['semantic'],
    cost: { tier: 'medium' },
    schema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: '自然语言查询（中文 / 英文 / 混合）' },
        topK: { type: 'number', description: '返回命中上限；缺省 10' },
        minScore: { type: 'number', description: '§8.3 最小相似度阈值' },
        projectKey: { type: 'string', description: '项目键；缺省用 ctx 工作区' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['query'] !== 'string' || i['query'].trim() === '') {
      return err(new ToolValidationError({ message: 'query required (non-empty string)' }));
    }
    return ok({
      query: i['query'] as string,
      ...(i['topK'] !== undefined ? { topK: i['topK'] as number } : {}),
      ...(i['minScore'] !== undefined ? { minScore: i['minScore'] as number } : {}),
      ...(i['projectKey'] !== undefined ? { projectKey: i['projectKey'] as string } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<RetrievalSearchOutput>> {
    const semantic: SemanticSearchService | undefined = ctx.services.semantic;
    if (!semantic) {
      return err(
        new ToolNotFoundError({
          message: 'semantic service not provided (runtime M1-21 not assembled)',
        }),
      );
    }
    // §5.6.4 退化语义：channel enabled=false 时返空 + 标记状态，由 UI / 上层决定是否告警
    if (!semantic.enabled) {
      return ok({ hits: [], totalHits: 0, channelEnabled: false, meta: emptyMeta() });
    }
    const topK = input.topK ?? 10;
    const opts: { query: string; topK: number; minScore?: number } = { query: input.query, topK };
    if (input.minScore !== undefined) opts.minScore = input.minScore;
    const hits = await semantic.search(opts);
    return ok({
      hits: hits.map((h) => ({
        id: h.id,
        filePath: h.filePath,
        startLine: h.startLine,
        endLine: h.endLine,
        snippet: h.snippet,
        score: h.score,
      })),
      totalHits: hits.length,
      channelEnabled: true,
      meta: emptyMeta(),
    });
  },
};
