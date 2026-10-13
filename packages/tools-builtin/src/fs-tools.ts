import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  err,
  ok,
  type Result,
  type RipgrepSearchService,
  type Tool,
  ToolExecutionError,
  ToolNotFoundError,
  ToolValidationError,
} from '@shanhai/contracts';
import type { ArtifactListInput, ArtifactListOutput, ArtifactReadInput } from './manifest.ts';
import {
  type ArtifactReadOutput,
  type FileInfoInput,
  type FileInfoOutput,
  type GlobInput,
  type GlobOutput,
  type GrepInput,
  type GrepOutput,
  type ListDirInput,
  type ListDirOutput,
  makeManifest,
  type ReadFileInput,
  type ReadFileOutput,
  type SearchReplaceInput,
  type SearchReplaceOutput,
  type WriteFileInput,
  type WriteFileOutput,
} from './manifest.ts';

function readAfterArgsValidation(input: unknown): Result<ReadFileInput> {
  if (!input || typeof input !== 'object')
    return err(new ToolValidationError({ message: 'invalid input' }));
  const i = input as Record<string, unknown>;
  if (typeof i['path'] !== 'string')
    return err(new ToolValidationError({ message: 'path required' }));
  if (i['offset'] != null && typeof i['offset'] !== 'number')
    return err(new ToolValidationError({ message: 'offset must be number' }));
  if (i['limit'] != null && typeof i['limit'] !== 'number')
    return err(new ToolValidationError({ message: 'limit must be number' }));
  return ok({
    path: i['path'],
    ...(i['offset'] !== undefined ? { offset: i['offset'] as number } : {}),
    ...(i['limit'] !== undefined ? { limit: i['limit'] as number } : {}),
  });
}

function joinLines(text: string, offset: number, limit: number): string {
  const lines = text.split('\n');
  const sliced = lines.slice(offset, offset + limit);
  return sliced.map((line, i) => `${offset + i + 1}\t${line}`).join('\n');
}

export const readFileTool: Tool<ReadFileInput, ReadFileOutput> = {
  manifest: makeManifest({
    name: 'read_file',
    title: 'Read File',
    description: '读取文件内容，自动带行号（cat -n 风格）；大文件按 offset/limit 切片。',
    whenToUse: '需要查看文件内容时',
    whenNotToUse: '二进制文件用 file_info；批量读取或检索用 grep/retrieval_search',
    permission: 'read',
    stages: ['explore', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['fs'],
    concurrencySafe: true,
    cost: { tier: 'low', estOutputBytes: 4096, typicalDurationMs: 20 },
    schema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: '绝对路径' },
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    return readAfterArgsValidation(input);
  },
  async execute(input, ctx): Promise<Result<ReadFileOutput>> {
    const abs = isAbsolute(input.path) ? input.path : resolve(ctx.workspaceRoot, input.path);
    if (!existsSync(abs)) return err(new ToolExecutionError({ message: `not found: ${abs}` }));
    const stat = statSync(abs);
    if (!stat.isFile()) return err(new ToolExecutionError({ message: `not a file: ${abs}` }));
    const text = readFileSync(abs, 'utf-8');
    const offset = input.offset ?? 0;
    const limit = input.limit ?? 2000;
    const content = joinLines(text, offset, limit);
    const totalLines = text.split('\n').length;
    const totalBytes = Buffer.byteLength(text, 'utf-8');
    // 标记该文件已读，后续 write_file 的 read-first 检查可以放行
    markRead(ctx.sessionId, abs);
    return ok({ content, totalLines, totalBytes });
  },
};

// [PROGRESS §83] / ADR-0065 / §34.4.2 L5.1：writeFileReadTracker 改 LRU + 显式
//   session cleanup（消除 OOM 风险）。原实现是模块级 Map<sessionId, Set<path>>，
//   session 关闭后 entry 永驻内存；多 session 长跑时 Map 单调增长直至 OOM。
//   改造：
//   ①每 entry 维护 `lastAccess: number`（ms）；markRead 时刷新。
//   ②entries 数量超过 MAX_TRACKER_ENTRIES（默认 1024）时按 lastAccess 升序
//     淘汰最旧的 25% —— LRU 策略保守（不全清，保留 75% 命中率高的 session）。
//   ③提供 clearReadTracker(sessionId) 显式清理入口；runtime 在 session 关闭
//     时调（§34.4.2 L5.4 多 session 并行 + RuntimePool 退出 hook 是 caller）。
//   ④不改 runtime 装配链（保留原 module-scope Map 形态，最小面）—— §0.1 硬规则 9。
interface TrackerEntry {
  paths: Set<string>;
  lastAccess: number;
}

const MAX_TRACKER_ENTRIES = 1024;
const TRACKER_EVICT_RATIO = 0.25;
const writeFileReadTracker = new Map<string, TrackerEntry>();

export function markRead(sessionId: string, path: string): void {
  const now = Date.now();
  let entry = writeFileReadTracker.get(sessionId);
  if (!entry) {
    // 容量上限：超过 MAX_TRACKER_ENTRIES 触发 LRU 淘汰（最旧 25%）
    if (writeFileReadTracker.size >= MAX_TRACKER_ENTRIES) {
      evictOldestEntries();
    }
    entry = { paths: new Set<string>(), lastAccess: now };
    writeFileReadTracker.set(sessionId, entry);
  } else {
    entry.lastAccess = now;
  }
  entry.paths.add(path);
}

function evictOldestEntries(): void {
  // 按 lastAccess 升序排列，淘汰最旧 25%。§0.1 硬规则 9：保守策略
  //   —— 保留 75%（命中率高的 session），不全清（§6 不静默退化）。
  const evictCount = Math.max(1, Math.floor(writeFileReadTracker.size * TRACKER_EVICT_RATIO));
  const sorted = [...writeFileReadTracker.entries()].sort(
    (a, b) => (a[1].lastAccess ?? 0) - (b[1].lastAccess ?? 0),
  );
  for (let i = 0; i < evictCount && i < sorted.length; i += 1) {
    const key = sorted[i]?.[0];
    if (key !== undefined) writeFileReadTracker.delete(key);
  }
}

export function clearReadTracker(sessionId: string): boolean {
  // §34.4.2 L5.4：runtime 在 session 关闭时调本 API 显式清理。
  //   返回 boolean 提示 caller 是否有 entry（便于 §0.1 硬规则 10 实证）。
  return writeFileReadTracker.delete(sessionId);
}

export function getReadTrackerSize(): number {
  return writeFileReadTracker.size;
}

export const writeFileTool: Tool<WriteFileInput, WriteFileOutput> = {
  manifest: makeManifest({
    name: 'write_file',
    title: 'Write File',
    description: '全量覆写文件。必须先 read_file 同一文件（新建可豁免）。',
    whenToUse: '创建新文件或完整重写时',
    whenNotToUse: '局部修改用 search_replace 或 apply_patch',
    permission: 'write',
    stages: ['implement', 'cleanup'],
    tags: ['fs', 'edit'],
    concurrencySafe: false,
    cost: { tier: 'low', estOutputBytes: 0 },
    schema: {
      type: 'object',
      required: ['path', 'content'],
      properties: { path: { type: 'string' }, content: { type: 'string' } },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['path'] !== 'string')
      return err(new ToolValidationError({ message: 'path required' }));
    if (typeof i['content'] !== 'string')
      return err(new ToolValidationError({ message: 'content required' }));
    return ok({ path: i['path'], content: i['content'] });
  },
  async execute(input, ctx): Promise<Result<WriteFileOutput>> {
    const abs = isAbsolute(input.path) ? input.path : resolve(ctx.workspaceRoot, input.path);
    if (existsSync(abs)) {
      const reads = writeFileReadTracker.get(ctx.sessionId);
      if (!reads?.paths.has(abs)) {
        return err(new ToolExecutionError({ message: `read_file must be called first: ${abs}` }));
      }
    }
    mkdirSyncSafe(dirname(abs));
    writeFileSync(abs, input.content, 'utf-8');
    return ok({
      bytes: Buffer.byteLength(input.content, 'utf-8'),
      lines: input.content.split('\n').length,
    });
  },
};

export const searchReplaceTool: Tool<SearchReplaceInput, SearchReplaceOutput> = {
  manifest: makeManifest({
    name: 'search_replace',
    title: 'Search & Replace',
    description: '将文件中 oldString 唯一匹配（默认）替换为 newString；不做模糊匹配。',
    whenToUse: '局部替换文本时',
    whenNotToUse: '跨文件改动用 apply_patch',
    permission: 'write',
    stages: ['implement', 'cleanup'],
    tags: ['fs', 'edit'],
    concurrencySafe: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['path', 'oldString', 'newString'],
      properties: {
        path: { type: 'string' },
        oldString: { type: 'string' },
        newString: { type: 'string' },
        replaceAll: { type: 'boolean' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (
      typeof i['path'] !== 'string' ||
      typeof i['oldString'] !== 'string' ||
      typeof i['newString'] !== 'string'
    ) {
      return err(new ToolValidationError({ message: 'path/oldString/newString required' }));
    }
    return ok({
      path: i['path'],
      oldString: i['oldString'],
      newString: i['newString'],
      ...(i['replaceAll'] !== undefined ? { replaceAll: i['replaceAll'] as boolean } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<SearchReplaceOutput>> {
    const abs = isAbsolute(input.path) ? input.path : resolve(ctx.workspaceRoot, input.path);
    if (!existsSync(abs)) return err(new ToolExecutionError({ message: `not found: ${abs}` }));
    const original = readFileSync(abs, 'utf-8');
    const occurrences = countOccurrences(original, input.oldString);
    if (occurrences === 0)
      return err(new ToolExecutionError({ message: 'oldString not found in file' }));
    if (!input.replaceAll && occurrences > 1)
      return err(
        new ToolExecutionError({
          message: `oldString matches ${occurrences} times; pass replaceAll=true or refine`,
        }),
      );

    const replaced = input.replaceAll
      ? original.split(input.oldString).join(input.newString)
      : original.replace(input.oldString, input.newString);
    writeFileSync(abs, replaced, 'utf-8');
    const replacements = input.replaceAll ? occurrences : 1;
    const diff = renderSimpleDiff(input.oldString, input.newString);
    return ok({ replacements, diffPreview: diff });
  },
};

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let n = 0;
  let from = 0;
  while (true) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) break;
    n += 1;
    from = idx + needle.length;
  }
  return n;
}

function renderSimpleDiff(oldStr: string, newStr: string): string {
  const oldLines = oldStr.split('\n');
  const newLines = newStr.split('\n');
  const parts: string[] = [];
  for (const l of oldLines) parts.push(`- ${l}`);
  for (const l of newLines) parts.push(`+ ${l}`);
  return parts.join('\n');
}

export const listDirTool: Tool<ListDirInput, ListDirOutput> = {
  manifest: makeManifest({
    name: 'list_dir',
    title: 'List Directory',
    description: '列目录内容，支持 ignore glob 与深度限制。',
    whenToUse: '需要看目录结构时',
    permission: 'read',
    stages: ['explore', 'cleanup'],
    tags: ['fs'],
    concurrencySafe: true,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string' },
        depth: { type: 'number' },
        ignore: { type: 'array', items: { type: 'string' } },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['path'] !== 'string')
      return err(new ToolValidationError({ message: 'path required' }));
    return ok({
      path: i['path'],
      ...(i['depth'] !== undefined ? { depth: i['depth'] as number } : {}),
      ...(i['ignore'] !== undefined ? { ignore: i['ignore'] as string[] } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<ListDirOutput>> {
    const abs = isAbsolute(input.path) ? input.path : resolve(ctx.workspaceRoot, input.path);
    if (!existsSync(abs)) return err(new ToolExecutionError({ message: `not found: ${abs}` }));
    const depth = input.depth ?? 1;
    const ignore = new Set(input.ignore ?? ['node_modules', 'dist', '.git']);
    const entries: ListDirOutput['entries'] = [];
    // §filesystem §list_dir：depth=N 严格表示「列到第 N 层目录内容」。
    //   - depth=1: 只列 root 直接子项
    //   - depth=2: root 子项 + 它们的 1 层子目录
    //   之前实现是 depth=N 实际返回 N+1 层（root + N 层递归），与 LLM 直觉不符。
    //   改为：先列当层所有 entry，然后仅当 curDepth < depth 时才递归。
    walkDir(abs, depth, ignore, entries, 1);
    return ok({ entries });
  },
};

function walkDir(
  p: string,
  maxDepth: number,
  ignore: Set<string>,
  out: ListDirOutput['entries'],
  curDepth: number,
): void {
  if (curDepth > maxDepth) return;
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(p, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (ignore.has(e.name)) continue;
    const full = join(p, e.name);
    try {
      const st = statSync(full);
      out.push({ path: full, type: e.isDirectory() ? 'dir' : 'file', size: st.size });
      if (e.isDirectory() && curDepth < maxDepth) {
        walkDir(full, maxDepth, ignore, out, curDepth + 1);
      }
    } catch {
      // skip
    }
  }
}

export const globTool: Tool<GlobInput, GlobOutput> = {
  manifest: makeManifest({
    name: 'glob',
    title: 'Glob Files',
    description: '按 glob 模式查找文件，按 mtime 排序。',
    whenToUse: '按文件模式搜索时',
    permission: 'read',
    stages: ['explore', 'cleanup'],
    tags: ['fs'],
    concurrencySafe: true,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['pattern'],
      properties: { pattern: { type: 'string' }, path: { type: 'string' } },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['pattern'] !== 'string')
      return err(new ToolValidationError({ message: 'pattern required' }));
    return {
      ok: true,
      value: {
        pattern: i['pattern'] as string,
        ...(typeof i['path'] === 'string' ? { path: i['path'] as string } : {}),
      },
    };
  },
  async execute(input, ctx): Promise<Result<GlobOutput>> {
    const path = input.path ?? ctx.workspaceRoot;
    const base = isAbsolute(path) ? path : resolve(ctx.workspaceRoot, path);
    const re = globToRegExp(input.pattern);
    const out: GlobOutput['files'] = [];
    collectMatches(base, 6, new Set(['node_modules', 'dist', '.git']), re, out);
    out.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return ok({ files: out });
  },
};

function collectMatches(
  p: string,
  maxDepth: number,
  ignore: Set<string>,
  re: RegExp,
  out: GlobOutput['files'],
  depth = 0,
): void {
  if (depth > maxDepth) return;
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(p, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (ignore.has(e.name)) continue;
    const full = join(p, e.name);
    if (e.isFile()) collectGlobMatch(full, re, out);
    else if (e.isDirectory()) collectMatches(full, maxDepth, ignore, re, out, depth + 1);
  }
}

function collectGlobMatch(full: string, re: RegExp, out: GlobOutput['files']): void {
  // glob 模式以 / 为分隔符书写，Windows 上 join() 产出反斜杠，需先归一化再匹配
  if (!re.test(full.replace(/\\/g, '/'))) return;
  try {
    out.push({ path: full, mtimeMs: statSync(full).mtimeMs });
  } catch {
    /* skip */
  }
}

function globToRegExp(glob: string): RegExp {
  const pattern = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE::')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/::DOUBLE::/g, '.*');
  return new RegExp(`(^|/)${pattern}$`);
}

export const grepTool: Tool<GrepInput, GrepOutput> = {
  manifest: makeManifest({
    name: 'grep',
    title: 'Grep (ripgrep)',
    description: 'ripgrep 封装：支持 pattern / path / glob / case-insensitive / max-results。',
    whenToUse: '在大量文件中查找模式时',
    whenNotToUse: '结构性搜索用 codeintel_*，纯语义召回用 retrieval_search',
    permission: 'read',
    stages: ['explore', 'verify'],
    tags: ['search'],
    concurrencySafe: true,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['pattern'],
      properties: {
        pattern: { type: 'string' },
        path: { type: 'string' },
        glob: { type: 'string' },
        caseInsensitive: { type: 'boolean' },
        maxResults: { type: 'number' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['pattern'] !== 'string')
      return err(new ToolValidationError({ message: 'pattern required' }));
    return ok({
      pattern: i['pattern'],
      ...(i['path'] !== undefined ? { path: i['path'] as string } : {}),
      ...(i['glob'] !== undefined ? { glob: i['glob'] as string } : {}),
      ...(i['caseInsensitive'] !== undefined
        ? { caseInsensitive: i['caseInsensitive'] as boolean }
        : {}),
      ...(i['maxResults'] !== undefined ? { maxResults: i['maxResults'] as number } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<GrepOutput>> {
    const rg: RipgrepSearchService | undefined = ctx.services.retrieval;
    if (!rg) {
      return err(new ToolNotFoundError({ message: 'retrieval service not provided' }));
    }
    const base = isAbsolute(input.path ?? ctx.workspaceRoot)
      ? (input.path ?? ctx.workspaceRoot)
      : resolve(ctx.workspaceRoot, input.path ?? '');
    const hits = await rg.search({
      pattern: input.pattern,
      paths: [base],
      ...(input.glob !== undefined ? { glob: [input.glob] } : {}),
      ...(input.caseInsensitive !== undefined ? { caseInsensitive: input.caseInsensitive } : {}),
      maxResults: input.maxResults ?? 50,
    });
    return ok({ hits, totalHits: hits.length });
  },
};

export const fileInfoTool: Tool<FileInfoInput, FileInfoOutput> = {
  manifest: makeManifest({
    name: 'file_info',
    title: 'File Info',
    description: '返回文件大小、mtime、是否二进制、行数、编码。',
    whenToUse: '需要快速判断文件元信息时',
    permission: 'read',
    stages: ['explore'],
    tags: ['fs'],
    concurrencySafe: true,
    cost: { tier: 'low' },
    schema: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['path'] !== 'string')
      return err(new ToolValidationError({ message: 'path required' }));
    return ok({ path: i['path'] });
  },
  async execute(input, ctx): Promise<Result<FileInfoOutput>> {
    const abs = isAbsolute(input.path) ? input.path : resolve(ctx.workspaceRoot, input.path);
    if (!existsSync(abs)) return err(new ToolExecutionError({ message: `not found: ${abs}` }));
    const st = statSync(abs);
    const buf = readFileSync(abs);
    let isBinary = false;
    for (let i = 0; i < Math.min(buf.length, 1024); i += 1) {
      if (buf[i] === 0) {
        isBinary = true;
        break;
      }
    }
    const lines = isBinary ? 0 : buf.toString('utf-8').split('\n').length;
    return ok({ size: st.size, mtimeMs: st.mtimeMs, isBinary, lines, encoding: 'utf-8' });
  },
};

export const artifactReadTool: Tool<ArtifactReadInput, ArtifactReadOutput> = {
  manifest: makeManifest({
    name: 'artifact_read',
    title: 'Read Artifact',
    description: '按 offset/limit 取回外部化的工具结果；永不外部化自身输出。',
    whenToUse: '上下文被外部化的 tool_result 需要取回原文时',
    permission: 'read',
    stages: ['explore', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['artifact'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['artifactId'],
      properties: {
        artifactId: { type: 'string' },
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['artifactId'] !== 'string')
      return err(new ToolValidationError({ message: 'artifactId required' }));
    return ok({
      artifactId: i['artifactId'],
      ...(i['offset'] !== undefined ? { offset: i['offset'] as number } : {}),
      ...(i['limit'] !== undefined ? { limit: i['limit'] as number } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<ArtifactReadOutput>> {
    const artifacts = ctx.services.artifacts as
      | {
          get(id: string, range?: { offset: number; limit: number }): Promise<string>;
        }
      | undefined;
    if (!artifacts) return err(new ToolExecutionError({ message: 'artifact store not provided' }));
    const content = await artifacts.get(
      input.artifactId,
      input.offset != null && input.limit != null
        ? { offset: input.offset, limit: input.limit }
        : undefined,
    );
    return ok({ content, totalLines: content.split('\n').length });
  },
};

export const artifactListTool: Tool<ArtifactListInput, ArtifactListOutput> = {
  manifest: makeManifest({
    name: 'artifact_list',
    title: 'List Artifacts',
    description: '列出本会话已外部化的 artifacts。',
    whenToUse: '需要回顾已外部化的内容时',
    permission: 'read',
    stages: ['explore', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['artifact'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: { type: 'object', properties: { sessionId: { type: 'string' } } },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    return {
      ok: true,
      value: {
        ...(typeof i['sessionId'] === 'string' ? { sessionId: i['sessionId'] as string } : {}),
      },
    };
  },
  async execute(_input): Promise<Result<ArtifactListOutput>> {
    return ok({ artifacts: [] });
  },
};

function mkdirSyncSafe(p: string): void {
  if (!p) return;
  const dir = dirname(p);
  if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
}

export function getReadTracker(): Map<string, TrackerEntry> {
  return writeFileReadTracker;
}

// ─── .run 便利方法：补默认实现供测试直接调用 ───
//   Tool 接口把 run 设为可选；tests/*.ts 调用 tool.run(input, ctx) 时
//   此处通过 Object.assign 注入默认实现（委托给 execute）。
function _attachRun<I, O>(tool: Tool<I, O>): Tool<I, O> {
  (
    tool as unknown as {
      run: (
        input: unknown,
        ctx: import('@shanhai/contracts').ToolExecutionContext,
      ) => Promise<import('@shanhai/contracts').ToolResult<O>>;
    }
  ).run = function (
    this: Tool<I, O>,
    input: unknown,
    ctx: import('@shanhai/contracts').ToolExecutionContext,
  ) {
    const v = this.validate(input);
    if (!v.ok) return Promise.resolve(v as unknown as import('@shanhai/contracts').ToolResult<O>);
    return this.execute(v.value, ctx);
  };
  return tool;
}
