import {
  err,
  ok,
  type Result,
  type Tool,
  ToolExecutionError,
  ToolValidationError,
} from '@shanhai/contracts';
import {
  type ArtifactMetaLike,
  collectSections,
  formatAge,
  renderArtifactTable,
  toArtifactRow,
} from './artifact-view.ts';
import { unpackRawArgs } from './fs-tools.ts';
import {
  type ArtifactFindInput,
  type ArtifactFindOutput,
  type ArtifactStatInput,
  type ArtifactStatOutput,
  emptyMeta,
  makeManifest,
  mkToolError,
  withToolError,
} from './manifest.ts';

interface ArtifactStoreLike {
  stat?(id: string, sessionId?: string): Promise<ArtifactMetaLike> | ArtifactMetaLike;
  find?(
    query: Record<string, unknown>,
    sessionId?: string,
  ): Promise<ArtifactMetaLike[]> | ArtifactMetaLike[];
  list?(sessionId?: string): Promise<ArtifactMetaLike[]> | ArtifactMetaLike[];
  activeIds?(sessionId: string): string[];
}

const STATES = new Set(['ok', 'stale', 'partial', 'error', 'pinned']);
const KINDS = new Set(['markdown', 'json', 'csv', 'html', 'code', 'text']);

function storeOf(ctx: { services: { artifacts: unknown } }): ArtifactStoreLike | undefined {
  const s = ctx.services.artifacts as ArtifactStoreLike | undefined;
  return s && typeof s === 'object' ? s : undefined;
}

function isNotFound(e: unknown): boolean {
  return e instanceof Error && e.name === 'ArtifactNotFoundError';
}

function notFoundError(id: string, toolName: string) {
  return err(
    withToolError(
      new ToolExecutionError({ message: `artifact not found: ${id}` }),
      mkToolError({
        toolErrorCode: 'resource_not_found',
        message: `artifact not found: ${id}`,
        retryable: false,
        nextAction: 'Call artifact_list or artifact_find to get a valid id (short alias like a1)',
        suggestedTool: 'artifact_find',
        details: { toolName, artifactId: id },
      }),
    ),
  );
}

function unavailableError(toolName: string) {
  return err(
    withToolError(
      new ToolExecutionError({ message: 'artifact store not provided' }),
      mkToolError({
        toolErrorCode: 'service_unavailable',
        message: 'artifact store service is not assembled in this runtime',
        retryable: false,
        nextAction: 'Artifacts are not trackable here; skip this tool',
        details: { toolName, requiredCapability: 'artifacts' },
      }),
    ),
  );
}

export const artifactStatTool: Tool<ArtifactStatInput, ArtifactStatOutput> = {
  manifest: makeManifest({
    name: 'artifact_stat',
    title: 'Artifact Stat',
    description:
      '读取一个已外部化 artifact 的元数据：类型、token 数、行数、sha8、scope、覆盖范围与段落索引（section map）。不返回正文。',
    whenToUse: '拿到 artifact id 后先 stat，判断要不要读、读哪一段；需要 section 名做精确读取时',
    whenNotToUse: '已知要做全文读取时可直接 artifact_read；纯文本 artifact 无段落索引',
    permission: 'read',
    stages: ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['artifact'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['artifactId'],
      additionalProperties: false,
      properties: {
        artifactId: {
          type: 'string',
          description: 'artifact id 或短别名（artifact_list 返回的 a1 / a2）',
        },
      },
    },
    origin: 'builtin',
    examples: [
      {
        description: '查看某个 grep 结果的段落索引',
        input: { artifactId: 'a3' },
        outputHint: '返回 kind/tokens/sections；sections 可直接作为 artifact_read 的 section',
      },
    ],
    failureRecovery: [
      {
        errorCode: 'E_TOOL_EXECUTION',
        nextAction: 'artifact 不存在时先 artifact_list / artifact_find 取得有效 id',
        suggestedTool: 'artifact_find',
      },
    ],
    requiredCapabilities: ['artifacts'],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = unpackRawArgs(input) as Record<string, unknown>;
    if (typeof i['artifactId'] !== 'string' || i['artifactId'].length === 0)
      return err(new ToolValidationError({ message: 'artifactId required' }));
    return ok({ artifactId: i['artifactId'] });
  },
  async execute(input, ctx): Promise<Result<ArtifactStatOutput>> {
    const store = storeOf(ctx);
    if (!store?.stat) return unavailableError('artifact_stat');
    let meta: ArtifactMetaLike;
    try {
      meta = await Promise.resolve(store.stat(input.artifactId, ctx.sessionId));
    } catch (e) {
      if (isNotFound(e)) return notFoundError(input.artifactId, 'artifact_stat');
      throw e;
    }
    return ok({
      artifactId: meta.artifactId,
      alias: meta.alias,
      kind: meta.kind,
      path: meta.path,
      toolName: meta.toolName,
      source: meta.source,
      scope: meta.scope,
      ...(meta.coverage !== undefined ? { coverage: meta.coverage } : {}),
      // 2026-11-18（附件实测）：粘贴/上传附件的 path 只是原始文件名 —— 模型曾把它
      //   当磁盘路径，read_file/glob/全盘搜索找不到后误报「读不到附件正文」。
      //   对附件来源显式声明存储位置与正确读法。
      ...(meta.source === 'attachment'
        ? {
            note: '用户附件：仅存在于 artifact 存储，path 是原始文件名（文件系统里没有这个文件）。不要 read_file / glob / run_command 找它；正文用 artifact_read(artifactId, section) 读取。',
          }
        : {}),
      tokens: meta.tokens,
      lines: meta.lines,
      bytes: meta.bytes,
      sha8: meta.sha8,
      age: formatAge(Date.now(), meta.mtimeMs),
      state: meta.state,
      sections: collectSections(meta),
      sectionsTruncated: meta.sectionsTruncated || meta.sections.length > 40,
      // 2026-11-18（MiniMax 实测）：给出「读取计划」——它按 120~500 行碎片乱跳读了 6-7 次、
      //   还两次 section+offset 越界空洞；deepseek 同样任务只读 3 次。明确的步长与总次数
      //   能减少盲目试探（单次预算 32k 字符 ≈ 8k tokens）。
      readPlan: buildReadPlan(meta),
      meta: emptyMeta(),
    });
  },
};

/**
 * 2026-11-18：把「多少行 / 单次建议多少行 / 约几次 / 怎么读」算成一句话。
 *   按实测中文 ≈4 字符/token、单次预算 32k 字符（8k tokens）推导每行平均字符数。
 */
function buildReadPlan(meta: ArtifactMetaLike): string {
  const lines = Math.max(1, meta.lines || 1);
  const charsPerLine = Math.max(4, Math.round(((meta.bytes || 0) / lines) * 0.85));
  const linesPerCall = Math.max(20, Math.floor(32_000 / charsPerLine));
  const calls = Math.ceil(lines / linesPerCall);
  if (calls <= 1) {
    return `共 ${lines} 行，单次即可读完：artifact_read {"artifactId":"${meta.alias ?? meta.artifactId}","whole":true}`;
  }
  return (
    `共 ${lines} 行；单次建议约 ${linesPerCall} 行（≈8k tokens），约需 ${calls} 次。` +
    `顺序读：offset=0 → ${linesPerCall} → ${linesPerCall * 2} …（每个 offset 用上一次返回的 endLine，不要跳读）`
  );
}

export const artifactFindTool: Tool<ArtifactFindInput, ArtifactFindOutput> = {
  manifest: makeManifest({
    name: 'artifact_find',
    title: 'Find Artifacts',
    description:
      '按关键词 / 路径前缀 / 状态 / 类型检索已外部化的 artifact，返回紧凑清单表（id|path|tok|scope|age|state）。',
    whenToUse: 'artifact_list 出现 "+N more"、或只记得内容关键词 / 路径前缀时',
    whenNotToUse: '已知 id 时直接 artifact_stat / artifact_read',
    permission: 'read',
    stages: ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['artifact'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '在 path/scope/toolName 中做不区分大小写的子串匹配' },
        pathPrefix: { type: 'string', description: '逻辑路径前缀，如 raw/web/' },
        state: {
          type: 'string',
          enum: ['ok', 'stale', 'partial', 'error', 'pinned'],
          description: '按状态过滤',
        },
        kind: {
          type: 'string',
          enum: ['markdown', 'json', 'csv', 'html', 'code', 'text'],
          description: '按文档类型过滤',
        },
        toolName: { type: 'string', description: '产生该 artifact 的工具名' },
        limit: { type: 'number', minimum: 1, maximum: 100, description: '返回条数上限（默认 20）' },
      },
    },
    origin: 'builtin',
    examples: [
      {
        description: '找所有与 pricing 相关的结果',
        input: { query: 'pricing' },
        outputHint: '返回紧凑清单表；用 id 列作为 artifact_read 的 artifactId',
      },
    ],
    failureRecovery: [
      {
        errorCode: 'E_TOOL_EXECUTION',
        nextAction: '无结果时放宽 query 或去掉 state/kind 过滤',
      },
    ],
    requiredCapabilities: ['artifacts'],
  }),
  validate(input) {
    if (input == null) return ok({});
    if (typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = unpackRawArgs(input) as Record<string, unknown>;
    const out: ArtifactFindInput = {};
    if (i['query'] !== undefined) {
      if (typeof i['query'] !== 'string')
        return err(new ToolValidationError({ message: 'query must be string' }));
      out.query = i['query'];
    }
    if (i['pathPrefix'] !== undefined) {
      if (typeof i['pathPrefix'] !== 'string')
        return err(new ToolValidationError({ message: 'pathPrefix must be string' }));
      out.pathPrefix = i['pathPrefix'];
    }
    if (i['state'] !== undefined) {
      const state = i['state'];
      if (typeof state !== 'string' || !STATES.has(state))
        return err(new ToolValidationError({ message: 'invalid state' }));
      out.state = state;
    }
    if (i['kind'] !== undefined) {
      const kind = i['kind'];
      if (typeof kind !== 'string' || !KINDS.has(kind))
        return err(new ToolValidationError({ message: 'invalid kind' }));
      out.kind = kind;
    }
    if (i['toolName'] !== undefined) {
      if (typeof i['toolName'] !== 'string')
        return err(new ToolValidationError({ message: 'toolName must be string' }));
      out.toolName = i['toolName'];
    }
    if (i['limit'] !== undefined) {
      if (typeof i['limit'] !== 'number')
        return err(new ToolValidationError({ message: 'limit must be number' }));
      out.limit = i['limit'];
    }
    return ok(out);
  },
  async execute(input, ctx): Promise<Result<ArtifactFindOutput>> {
    const store = storeOf(ctx);
    if (!store?.find) return unavailableError('artifact_find');
    const query: Record<string, unknown> = {};
    if (input.query !== undefined) query['text'] = input.query;
    if (input.pathPrefix !== undefined) query['pathPrefix'] = input.pathPrefix;
    if (input.state !== undefined) query['state'] = input.state;
    if (input.kind !== undefined) query['kind'] = input.kind;
    if (input.toolName !== undefined) query['toolName'] = input.toolName;
    const limit = input.limit ?? 20;
    query['limit'] = limit;
    const metas = await Promise.resolve(store.find(query, ctx.sessionId));
    const rendered = renderArtifactTable(metas, {
      hotLimit: limit,
      activeIds: store.activeIds?.(ctx.sessionId) ?? [],
    });
    const rows = metas.map((m) => toArtifactRow(m));
    return ok({
      table: rendered.table,
      matched: metas.length,
      cold: rendered.cold,
      artifacts: rows,
      // ADR-0088：结构化视图（pipeline 剥离后只给 UI；模型仍读上面的紧凑表）
      __view: {
        version: 1,
        tool: 'artifact_find',
        view: {
          kind: 'table',
          columns: [
            { key: 'alias', label: 'id' },
            { key: 'path', label: 'path' },
            { key: 'tokens', label: 'tok', align: 'right' },
            { key: 'scope', label: 'scope' },
            { key: 'age', label: 'age' },
            { key: 'state', label: 'state' },
          ],
          rows: rows.map((r) => ({
            alias: r.alias,
            path: r.path,
            tokens: r.tokens,
            scope: r.scope,
            age: r.age,
            state: r.state,
          })),
        },
      },
      meta: emptyMeta(),
    });
  },
};

export const ALL_ARTIFACT_QUERY_TOOLS: readonly Tool[] = [artifactStatTool, artifactFindTool];
