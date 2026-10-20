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
  type ToolOutputMeta,
  ToolValidationError,
} from '@shanhai/contracts';
import { sha256Hex } from '@shanhai/contracts/utils/sha256';
import type { ArtifactListInput, ArtifactListOutput, ArtifactReadInput } from './manifest.ts';
import {
  type ArtifactReadOutput,
  emptyMeta,
  type FileInfoInput,
  type FileInfoOutput,
  type GlobInput,
  type GlobOutput,
  type GrepInput,
  type GrepOutput,
  globPatternSchema,
  grepPatternSchema,
  type ListDirInput,
  type ListDirOutput,
  makeManifest,
  mkToolError,
  pathSchema,
  type ReadFileInput,
  type ReadFileOutput,
  type SearchReplaceInput,
  type SearchReplaceOutput,
  truncatedMeta,
  type WriteFileInput,
  type WriteFileOutput,
  withToolError,
} from './manifest.ts';

/** sha256 hex 前 16 字符：足以抗碰撞，且短到可以贴回模型。 */
function shortHash(content: string): string {
  return sha256Hex(content).slice(0, 16);
}

/**
 * §19 M5-?：LLM / 非规范 OpenAI 网关把整个 tool args 对象塞进字符串字段
 *   （常见 `__raw` / `_raw` / `raw`），导致每个工具 validate 都看不到业务字段
 *   （path / oldString / pattern 等）而报 required 错。
 *   实测 tool-calls.log（read_file / list_dir / write_file 都命中）：
 *     {"__raw":"{\"path\": \"...\"{\"path\": \"...完整 JSON...\", ...}"}
 *   —— `_raw` 字符串本身嵌了第二段完整 JSON（流式拼接前段截断 + 后段续上）。
 *   标准 JSON.parse 失败；这里再走一次最外层完整对象提取（对每个 `{` 位置
 *   往后扩展找能 parse 的最短 `{...}`，多候选选最长）。
 *
 *   把该预处理抽成共享 helper，所有 builtin tool 的 validate 都先调它一遍。
 *   不抽出来就在 N 个工具里重复 N 次，是浪费。
 */

/**
 * 输入是 object 时尝试从 `__raw` / `_raw` / `raw` / `_args` / `argsRaw` 字符串里
 *   抽出真正的 args object。不是对象 / 没有上述字段 / 抽不出来 → 返 input 原样。
 */
export function unpackRawArgs(input: unknown): Record<string, unknown> | unknown {
  if (!input || typeof input !== 'object') return input;
  const i = input as Record<string, unknown>;
  // 先看 input 自己就有 path 等业务字段 —— LLM 偶尔把整包塞 `__raw` *并且*
  //   同时在顶层放 path（兜底不需要重写），这种情况直接返 input。
  const raw = pickRawString(i);
  if (typeof raw !== 'string' || raw.length === 0) return input;
  const parsed = parseRawArgs(raw);
  if (parsed && typeof parsed === 'object') {
    return parsed as Record<string, unknown>;
  }
  return input;
}

function pickRawString(i: Record<string, unknown>): unknown {
  const candidates = ['__raw', '_raw', 'raw', '_args', 'argsRaw'];
  for (const k of candidates) {
    const v = i[k];
    if (typeof v === 'string') return v;
  }
  return undefined;
}

function parseRawArgs(raw: string): unknown | null {
  try {
    const p = JSON.parse(raw);
    if (p && typeof p === 'object') return p;
    return null;
  } catch {
    const extracted = extractOutermostJsonObject(raw);
    if (extracted && typeof extracted === 'object') return extracted;
    return null;
  }
}

function extractOutermostJsonObject(raw: string): unknown | null {
  const openPositions: number[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '{') openPositions.push(i);
  }
  let best: { value: unknown; len: number } | null = null;
  for (const start of openPositions) {
    let parsed: unknown = null;
    let parsedEnd = -1;
    let anySuccess = false;
    for (let end = start + 1; end < raw.length; end += 1) {
      if (raw[end] !== '}') continue;
      try {
        const candidate = raw.slice(start, end + 1);
        parsed = JSON.parse(candidate) as unknown;
        parsedEnd = end;
        anySuccess = true;
        break;
      } catch {
        // skip
      }
    }
    if (anySuccess) {
      const len = parsedEnd - start + 1;
      if (best === null || len > best.len) {
        best = { value: parsed, len };
      }
    }
  }
  return best?.value ?? null;
}

// §19 M5-?：read_file validate —— 先 unpackRawArgs 还原真实 args，再走原校验。
function readAfterArgsValidation(input: unknown): Result<ReadFileInput> {
  if (!input || typeof input !== 'object')
    return err(new ToolValidationError({ message: 'invalid input' }));
  const i = unpackRawArgs(input) as Record<string, unknown>;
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
    description:
      '读取文件内容，自动带行号（cat -n 风格）；大文件按 offset/limit 切片；返回 contentHash 供后续编辑工具冲突检测。',
    whenToUse: '需要查看文件内容、获取目标文本、获取 contentHash 时',
    whenNotToUse:
      '二进制文件用 file_info；批量读取或检索用 grep / retrieval_search；只看目录结构用 list_dir / glob',
    permission: 'read',
    stages: ['explore', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['fs'],
    concurrencySafe: true,
    cost: { tier: 'low', estOutputBytes: 4096, typicalDurationMs: 20 },
    schema: {
      type: 'object',
      required: ['path'],
      additionalProperties: false,
      properties: {
        path: pathSchema({ fileOnly: true, description: '要读取的文件绝对路径' }),
        offset: { type: 'number', minimum: 0, description: '起始行（0-based，默认 0）' },
        limit: {
          type: 'number',
          minimum: 1,
          maximum: 50000,
          description: '最多读取多少行（默认 2000；> 2000 行请用 offset/limit 分页）',
        },
      },
    },
    origin: 'builtin',
    examples: [
      {
        description: '看一段配置文件前 50 行',
        input: { path: '/repo/tsconfig.json', offset: 0, limit: 50 },
        outputHint: '返回带行号的文本与 contentHash（用于后续 write_file 校验）',
      },
      {
        description: '读 > 2000 行的大文件：offset/limit 分页',
        input: { path: '/repo/src/large.ts', offset: 0, limit: 500 },
        outputHint: 'meta.truncated=true 表示还有更多行',
      },
    ],
    failureRecovery: [
      {
        errorCode: 'E_TOOL_EXECUTION',
        nextAction: '检查路径是否正确，或先用 list_dir / glob 确认文件存在',
      },
    ],
    conflictsWith: ['grep', 'retrieval_search'],
  }),
  validate(input) {
    return readAfterArgsValidation(input);
  },
  async execute(input, ctx): Promise<Result<ReadFileOutput>> {
    const abs = isAbsolute(input.path) ? input.path : resolve(ctx.workspaceRoot, input.path);
    if (!existsSync(abs)) {
      return err(
        withToolError(
          new ToolExecutionError({ message: `not found: ${abs}` }),
          mkToolError({
            toolErrorCode: 'resource_not_found',
            message: `file not found: ${abs}`,
            retryable: false,
            nextAction: 'Run list_dir or glob on the parent path to verify the file exists',
            suggestedTool: 'list_dir',
            details: { path: abs },
          }),
        ),
      );
    }
    const stat = statSync(abs);
    if (!stat.isFile()) {
      return err(
        withToolError(
          new ToolExecutionError({ message: `not a file: ${abs}` }),
          mkToolError({
            toolErrorCode: 'invalid_input',
            message: `path is not a regular file: ${abs}`,
            retryable: false,
            nextAction: 'Use list_dir to enumerate children instead',
            suggestedTool: 'list_dir',
            details: { path: abs, isDirectory: stat.isDirectory() },
          }),
        ),
      );
    }
    const text = readFileSync(abs, 'utf-8');
    const offset = input.offset ?? 0;
    const limit = input.limit ?? 2000;
    const totalLines = text.split('\n').length;
    const totalBytes = Buffer.byteLength(text, 'utf-8');
    const content = joinLines(text, offset, limit);
    const contentHash = shortHash(text);
    // 标记该文件已读，后续 write_file / search_replace 的 precondition 检查可以放行。
    //   同时记录本次切片，gate 才能区分「翻页读」与「重复读同一段」。
    markRead(ctx.sessionId, abs, contentHash, { slice: { offset, limit }, runId: ctx.runId });
    // 切片（offset+limit）时认为「结果被截断」，模型应知道还有更多行可取
    const returnedLines = content === '' ? 0 : content.split('\n').length;
    const truncated = returnedLines < totalLines;
    const meta = truncated
      ? truncatedMeta({
          totalItems: totalLines,
          returnedItems: returnedLines,
          nextAction: 'Pass offset/limit to read additional lines',
        })
      : emptyMeta();
    return ok({ content, totalLines, totalBytes, contentHash, meta });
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
//
// §19 M5-?：tracker 升级为「path → contentHash」，write_file / search_replace 据此
//   做真正的 conflict 检测（不再只检查是否调用过 read_file）。模型若在 read_file 之后
//   外部 linter/formatter 改了内容，hash 不匹配则报 conflict，避免静默覆盖。
interface TrackerEntry {
  hashes: Map<string, string>;
  lastAccess: number;
  // ADR-0085 修正：gate 判断「重复读」时需要的上下文。
  //   slices：read_file 最近一次读的切片（offset/limit），用于区分「翻页读另一段」与
  //           「重复读同一段」；缺省表示没读过（或最近一次是写）。
  //   afterWrite：最近一次记录来自写工具（write_file / search_replace / read_and_edit）。
  //           写后允许再读一次做确认，不做重复读拦截。
  //   runs：最近一次记录所属的 runId —— 重复读只在同一个 run 内拦截；
  //           新一轮对话（新 run）里模型可能因为上下文压缩丢失了旧内容，需要放行。
  slices: Map<string, { offset: number; limit: number }>;
  afterWrite: Set<string>;
  runs: Map<string, string>;
}

/** markRead 的可选上下文；缺省 = 只记录 hash（兼容旧调用方）。 */
export interface MarkReadMeta {
  /** read_file 本次读取的切片 */
  slice?: { offset: number; limit: number };
  /** true 表示本次记录来自写工具（写后允许再读一次） */
  fromWrite?: boolean;
  /** 本次工具调用所属 run */
  runId?: string;
}

/** gate 查询用的已读状态快照。 */
export interface ReadState {
  hash: string;
  slice?: { offset: number; limit: number };
  afterWrite: boolean;
  runId?: string;
}

const MAX_TRACKER_ENTRIES = 1024;
const TRACKER_EVICT_RATIO = 0.25;
const writeFileReadTracker = new Map<string, TrackerEntry>();

/**
 * 记录 sessionId 读过 path，并保存文件 contentHash。
 * 返回保存的 hash（便于调用方贴回 WriteFileOutput / SearchReplaceOutput）。
 */
export function markRead(sessionId: string, path: string, hash: string, meta?: MarkReadMeta): void {
  const now = Date.now();
  let entry = writeFileReadTracker.get(sessionId);
  if (!entry) {
    // 容量上限：超过 MAX_TRACKER_ENTRIES 触发 LRU 淘汰（最旧 25%）
    if (writeFileReadTracker.size >= MAX_TRACKER_ENTRIES) {
      evictOldestEntries();
    }
    entry = {
      hashes: new Map<string, string>(),
      lastAccess: now,
      slices: new Map(),
      afterWrite: new Set(),
      runs: new Map(),
    };
    writeFileReadTracker.set(sessionId, entry);
  } else {
    entry.lastAccess = now;
  }
  entry.hashes.set(path, hash);
  if (meta?.runId !== undefined) entry.runs.set(path, meta.runId);
  if (meta?.fromWrite === true) {
    // 写工具：内容已变，切片范围失效；标记「写后待确认」
    entry.slices.delete(path);
    entry.afterWrite.add(path);
  } else if (meta?.slice !== undefined) {
    entry.slices.set(path, meta.slice);
    entry.afterWrite.delete(path);
  }
}

/**
 * 查询 sessionId 在 path 处的已读状态（hash + 最近读取切片 + 是否刚写过）。
 * precondition-gate 判断「这次 read 是否真的重复」时使用。
 */
export function getReadState(sessionId: string, path: string): ReadState | undefined {
  const entry = writeFileReadTracker.get(sessionId);
  const hash = entry?.hashes.get(path);
  if (hash === undefined) return undefined;
  const slice = entry?.slices.get(path);
  const runId = entry?.runs.get(path);
  return {
    hash,
    ...(slice !== undefined ? { slice } : {}),
    afterWrite: entry?.afterWrite.has(path) ?? false,
    ...(runId !== undefined ? { runId } : {}),
  };
}

/**
 * 查询 sessionId 在 path 处的已读 hash；未读返回 undefined。
 * write_file / search_replace 校验前置条件时使用。
 */
export function getReadHash(sessionId: string, path: string): string | undefined {
  return writeFileReadTracker.get(sessionId)?.hashes.get(path);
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
    description:
      '全量覆写文件。覆写已存在文件前必须先 read_file（拿到 contentHash）。可选 expectedContentHash 用于检测外部修改导致的覆盖冲突。',
    whenToUse: '创建新文件或完整重写时',
    whenNotToUse: '局部修改用 search_replace；多文件结构化改动用 apply_patch',
    permission: 'write',
    stages: ['implement', 'cleanup'],
    tags: ['fs', 'edit'],
    concurrencySafe: false,
    cost: { tier: 'low', estOutputBytes: 0 },
    schema: {
      type: 'object',
      required: ['path', 'content'],
      additionalProperties: false,
      properties: {
        path: pathSchema({ fileOnly: true, description: '目标文件绝对路径（新建或覆写）' }),
        content: {
          type: 'string',
          description: '完整的新文件内容（不接受省略号 / 「...同上」）',
        },
        expectedContentHash: {
          type: 'string',
          pattern: '^[0-9a-f]{16}$',
          description:
            '可选：read_file 返回的 contentHash（16 hex）。提供后工具会校验磁盘是否一致；不一致则报 conflict。',
        },
      },
    },
    origin: 'builtin',
    examples: [
      {
        description: '新建文件（无需 expectedContentHash）',
        input: { path: '/repo/src/util.ts', content: 'export const x = 1;\n' },
        outputHint: '返回 contentHash；可保留以便后续 search_replace 校验',
      },
      {
        description: '覆写已有文件（带冲突检测）',
        input: {
          path: '/repo/src/util.ts',
          content: 'export const x = 2;\n',
          expectedContentHash: 'ab12cd34ef567890',
        },
      },
    ],
    failureRecovery: [
      {
        errorCode: 'E_TOOL_EXECUTION',
        nextAction: '若错误信息包含 "must read_file first"：先调用 read_file 再写',
      },
      {
        errorCode: 'E_TOOL_EXECUTION',
        nextAction: '若错误信息包含 "content changed since read"：重新 read_file 拿最新 hash 再写',
      },
    ],
    conflictsWith: ['search_replace', 'apply_patch'],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = unpackRawArgs(input) as Record<string, unknown>;
    if (typeof i['path'] !== 'string')
      return err(new ToolValidationError({ message: 'path required' }));
    if (typeof i['content'] !== 'string')
      return err(new ToolValidationError({ message: 'content required' }));
    return ok({
      path: i['path'],
      content: i['content'],
      ...(typeof i['expectedContentHash'] === 'string'
        ? { expectedContentHash: i['expectedContentHash'] as string }
        : {}),
    });
  },
  async execute(input, ctx): Promise<Result<WriteFileOutput>> {
    const abs = isAbsolute(input.path) ? input.path : resolve(ctx.workspaceRoot, input.path);
    if (existsSync(abs)) {
      const recorded = getReadHash(ctx.sessionId, abs);
      if (recorded === undefined) {
        return err(
          withToolError(
            new ToolExecutionError({ message: `read_file must be called first: ${abs}` }),
            mkToolError({
              toolErrorCode: 'precondition_failed',
              message: `read_file must be called first: ${abs}`,
              retryable: false,
              nextAction: 'Call read_file on the same path, then retry write_file',
              suggestedTool: 'read_file',
              details: { path: abs },
            }),
          ),
        );
      }
      if (input.expectedContentHash !== undefined) {
        // 模型把 read_file 拿到的 hash 带过来了：再读一次磁盘比对。
        //   若磁盘 hash 不匹配（外部修改），拒绝覆盖。
        const onDisk = shortHash(readFileSync(abs, 'utf-8'));
        if (input.expectedContentHash !== onDisk) {
          return err(
            withToolError(
              new ToolExecutionError({
                message: `content changed since read (expected=${input.expectedContentHash}, on-disk=${onDisk})`,
              }),
              mkToolError({
                toolErrorCode: 'conflict',
                message: 'file changed since last read; refusing to overwrite blindly',
                retryable: false,
                nextAction: 'Call read_file again to refresh contentHash, then retry write_file',
                suggestedTool: 'read_file',
                details: {
                  path: abs,
                  expectedContentHash: input.expectedContentHash,
                  onDiskHash: onDisk,
                },
              }),
            ),
          );
        }
      }
    }
    mkdirSyncSafe(dirname(abs));
    writeFileSync(abs, input.content, 'utf-8');
    const newHash = shortHash(input.content);
    markRead(ctx.sessionId, abs, newHash, { fromWrite: true, runId: ctx.runId });
    return ok({
      bytes: Buffer.byteLength(input.content, 'utf-8'),
      lines: input.content.split('\n').length,
      contentHash: newHash,
      meta: emptyMeta(),
    });
  },
};

export const searchReplaceTool: Tool<SearchReplaceInput, SearchReplaceOutput> = {
  manifest: makeManifest({
    name: 'search_replace',
    title: 'Search & Replace',
    description:
      '将文件中 oldString 唯一匹配（默认）替换为 newString；不做模糊匹配。找不到时给出最相似行候选。建议先 read_file 拿到 expectedContentHash 防冲突。',
    whenToUse: '局部替换已知文本时',
    whenNotToUse: '跨文件改动用 apply_patch；整文件重写用 write_file',
    permission: 'write',
    stages: ['implement', 'cleanup'],
    tags: ['fs', 'edit'],
    concurrencySafe: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['path', 'oldString', 'newString'],
      additionalProperties: false,
      properties: {
        path: pathSchema({ fileOnly: true, description: '目标文件绝对路径' }),
        oldString: {
          type: 'string',
          minLength: 1,
          description:
            '要被替换的精确文本（区分大小写、空白、引号）；建议包含至少一行上下文以保证不会误匹配；含跨行时也用 \\n',
        },
        newString: {
          type: 'string',
          description: '替换后的精确文本',
        },
        replaceAll: {
          type: 'boolean',
          description: 'true 表示替换所有匹配（默认 false 要求唯一匹配）',
        },
        expectedContentHash: {
          type: 'string',
          pattern: '^[0-9a-f]{16}$',
          description: '可选：read_file 返回的 contentHash（16 hex），用于检测外部修改',
        },
      },
    },
    origin: 'builtin',
    examples: [
      {
        description: '改一个函数名（唯一匹配）',
        input: {
          path: '/repo/src/util.ts',
          oldString: 'function foo() {',
          newString: 'function fooV2() {',
        },
      },
      {
        description: '替换全部出现的 import 关键字',
        input: {
          path: '/repo/src/util.ts',
          oldString: 'lodash',
          newString: 'lodash-es',
          replaceAll: true,
        },
      },
    ],
    failureRecovery: [
      {
        errorCode: 'E_TOOL_EXECUTION',
        nextAction: '若错误信息包含 "must read_file first"：先 read_file，再 search_replace',
      },
      {
        errorCode: 'E_TOOL_EXECUTION',
        nextAction: '若错误信息包含 "oldString not found"：根据 suggestions 修正 oldString 后重试',
      },
      {
        errorCode: 'E_TOOL_EXECUTION',
        nextAction: '若错误信息包含 "matches N times"：补 replaceAll=true 或扩大 oldString 上下文',
      },
    ],
    conflictsWith: ['write_file', 'apply_patch'],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = unpackRawArgs(input) as Record<string, unknown>;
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
      ...(typeof i['expectedContentHash'] === 'string'
        ? { expectedContentHash: i['expectedContentHash'] as string }
        : {}),
    });
  },
  async execute(input, ctx): Promise<Result<SearchReplaceOutput>> {
    const abs = isAbsolute(input.path) ? input.path : resolve(ctx.workspaceRoot, input.path);
    if (!existsSync(abs)) {
      return err(
        withToolError(
          new ToolExecutionError({ message: `not found: ${abs}` }),
          mkToolError({
            toolErrorCode: 'resource_not_found',
            message: `file not found: ${abs}`,
            retryable: false,
            nextAction: 'Use list_dir or glob to find a similar path',
            suggestedTool: 'list_dir',
            details: { path: abs },
          }),
        ),
      );
    }
    // 写前必须先 read_file（与 write_file 同根：避免未读覆盖）
    const recorded = getReadHash(ctx.sessionId, abs);
    if (recorded === undefined) {
      return err(
        withToolError(
          new ToolExecutionError({ message: `read_file must be called first: ${abs}` }),
          mkToolError({
            toolErrorCode: 'precondition_failed',
            message: `read_file must be called first: ${abs}`,
            retryable: false,
            nextAction: 'Call read_file on the same path, then retry search_replace',
            suggestedTool: 'read_file',
            details: { path: abs },
          }),
        ),
      );
    }
    const original = readFileSync(abs, 'utf-8');
    const onDiskHash = shortHash(original);
    if (input.expectedContentHash !== undefined && input.expectedContentHash !== onDiskHash) {
      return err(
        withToolError(
          new ToolExecutionError({
            message: `content changed since read (expected=${input.expectedContentHash}, on-disk=${onDiskHash})`,
          }),
          mkToolError({
            toolErrorCode: 'conflict',
            message: 'file changed since last read; refusing to replace blindly',
            retryable: false,
            nextAction: 'Call read_file to refresh contentHash, then retry',
            suggestedTool: 'read_file',
            details: {
              path: abs,
              expectedContentHash: input.expectedContentHash,
              onDiskHash,
            },
          }),
        ),
      );
    }
    const occurrences = countOccurrences(original, input.oldString);
    if (occurrences === 0) {
      const lines = original.split('\n');
      const target = input.oldString.split('\n').slice(0, 3);
      const suggestions = suggestSimilarLines(lines, target);
      return err(
        withToolError(
          new ToolExecutionError({ message: 'oldString not found in file' }),
          mkToolError({
            toolErrorCode: 'rejected',
            message: 'oldString not found in file',
            retryable: false,
            nextAction: suggestions.length
              ? 'Adjust oldString to match one of the suggested lines, then retry'
              : 'Re-read the file and copy the exact oldString from read_file output',
            suggestedTool: 'read_file',
            details: {
              path: abs,
              oldStringLength: input.oldString.length,
              suggestions,
            },
          }),
        ),
      );
    }
    if (!input.replaceAll && occurrences > 1) {
      return err(
        withToolError(
          new ToolExecutionError({
            message: `oldString matches ${occurrences} times; pass replaceAll=true or refine`,
          }),
          mkToolError({
            toolErrorCode: 'rejected',
            message: `oldString matches ${occurrences} times; refine or set replaceAll=true`,
            retryable: false,
            nextAction:
              'Either pass replaceAll=true, or include more surrounding lines in oldString to make it unique',
            details: { path: abs, occurrences },
          }),
        ),
      );
    }

    const replaced = input.replaceAll
      ? original.split(input.oldString).join(input.newString)
      : original.replace(input.oldString, input.newString);
    writeFileSync(abs, replaced, 'utf-8');
    const newHash = shortHash(replaced);
    markRead(ctx.sessionId, abs, newHash, { fromWrite: true, runId: ctx.runId });
    const replacements = input.replaceAll ? occurrences : 1;
    const diff = renderSimpleDiff(input.oldString, input.newString);
    return ok({
      replacements,
      diffPreview: diff,
      contentHash: newHash,
      meta: emptyMeta(),
    });
  },
};

/** 复用 apply-patch.suggestHunk 思路：按行匹配，给出最多 5 条最相似候选。 */
function suggestSimilarLines(
  lines: string[],
  target: string[],
): Array<{ line: number; snippet: string; similarity: number }> {
  if (target.length === 0) return [];
  const targetStr = target.join('\n');
  const out: Array<{ line: number; snippet: string; similarity: number }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const window = lines.slice(i, i + target.length).join('\n');
    const sim = simpleSimilarity(window, targetStr);
    if (sim > 0.4) {
      out.push({ line: i + 1, snippet: lines[i] ?? '', similarity: sim });
      if (out.length >= 5) break;
    }
  }
  return out;
}

function simpleSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const la = new Set(a.split(/\s+/).filter((x) => x.length > 0));
  const lb = new Set(b.split(/\s+/).filter((x) => x.length > 0));
  let inter = 0;
  for (const x of la) if (lb.has(x)) inter += 1;
  return inter / Math.max(1, la.size + lb.size - inter);
}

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
    description:
      '列目录内容（depth=N 严格表示「列到第 N 层」），支持 ignore glob 与深度限制。节点过多时会标 truncated。',
    whenToUse: '需要看目录结构时（一般先于 glob / grep）',
    whenNotToUse: '按模式找文件用 glob；按内容搜用 grep',
    permission: 'read',
    stages: ['explore', 'cleanup'],
    tags: ['fs'],
    concurrencySafe: true,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['path'],
      additionalProperties: false,
      properties: {
        path: pathSchema({ description: '目录绝对路径（不是文件）' }),
        depth: {
          type: 'number',
          minimum: 1,
          maximum: 8,
          description: '列到第 N 层（默认 1；最大 8）',
        },
        ignore: {
          type: 'array',
          items: { type: 'string' },
          description: '要忽略的子目录/文件名 glob（默认 node_modules, dist, .git）',
        },
      },
    },
    origin: 'builtin',
    examples: [
      {
        description: '看仓库根目录一层',
        input: { path: '/repo', depth: 1 },
      },
    ],
    conflictsWith: ['glob', 'read_file'],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = unpackRawArgs(input) as Record<string, unknown>;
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
    if (!existsSync(abs)) {
      return err(
        withToolError(
          new ToolExecutionError({ message: `not found: ${abs}` }),
          mkToolError({
            toolErrorCode: 'resource_not_found',
            message: `directory not found: ${abs}`,
            retryable: false,
            nextAction: 'Verify path; check workspaceRoot',
            details: { path: abs },
          }),
        ),
      );
    }
    const depth = Math.min(input.depth ?? 1, 8);
    const ignore = new Set(input.ignore ?? ['node_modules', 'dist', '.git']);
    const entries: ListDirOutput['entries'] = [];
    // §filesystem §list_dir：depth=N 严格表示「列到第 N 层目录内容」。
    //   - depth=1: 只列 root 直接子项
    //   - depth=2: root 子项 + 它们的 1 层子目录
    //   之前实现是 depth=N 实际返回 N+1 层（root + N 层递归），与 LLM 直觉不符。
    //   改为：先列当层所有 entry，然后仅当 curDepth < depth 时才递归。
    walkDir(abs, depth, ignore, entries, 1);
    // 大量 entries 时模型容易误以为「看完了」——加 truncated 提示
    const HARD_CAP = 5_000;
    const totalItems = entries.length;
    if (entries.length > HARD_CAP) {
      entries.length = HARD_CAP;
      return ok({
        entries,
        meta: truncatedMeta({
          totalItems,
          returnedItems: HARD_CAP,
          nextAction:
            'Narrow the path / lower depth / add ignore patterns; or use glob with a specific pattern',
        }),
      });
    }
    return ok({ entries, meta: emptyMeta() });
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
    description: '按 glob 模式查找文件，按 mtime 降序。命中过多时会标 truncated。',
    whenToUse: '按文件名 / 路径模式搜索（区别于 grep：按内容搜）',
    whenNotToUse: '按内容搜用 grep / retrieval_search；看目录树用 list_dir',
    permission: 'read',
    stages: ['explore', 'cleanup'],
    tags: ['fs'],
    concurrencySafe: true,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['pattern'],
      additionalProperties: false,
      properties: {
        pattern: globPatternSchema(),
        path: pathSchema({ description: '搜索根目录（默认 workspaceRoot）' }),
      },
    },
    origin: 'builtin',
    examples: [
      {
        description: '找所有测试文件',
        input: { pattern: '**/*.test.ts' },
      },
      {
        description: '在 src 下找具体模块',
        input: { pattern: 'src/auth/**/*.ts', path: '/repo' },
      },
    ],
    conflictsWith: ['list_dir', 'grep'],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = unpackRawArgs(input) as Record<string, unknown>;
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
    const HARD_CAP = 1_000;
    const totalItems = out.length;
    if (out.length > HARD_CAP) {
      out.length = HARD_CAP;
      return ok({
        files: out,
        meta: truncatedMeta({
          totalItems,
          returnedItems: HARD_CAP,
          nextAction:
            'Tighten the pattern (e.g. add directory prefix, narrower extension); or raise HARD_CAP by splitting',
        }),
      });
    }
    return ok({ files: out, meta: emptyMeta() });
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
    description:
      'ripgrep 封装：按内容搜索；支持 pattern / path / glob / case-insensitive / maxResults。缺 maxResults 时按 50 截断。',
    whenToUse: '在大量文件中按内容（regex / 字面）搜索模式',
    whenNotToUse:
      '按文件名用 glob；按符号 / 类型 / 定义用 codeintel_*；按语义召回用 retrieval_search',
    permission: 'read',
    stages: ['explore', 'verify'],
    tags: ['search'],
    concurrencySafe: true,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['pattern'],
      additionalProperties: false,
      properties: {
        pattern: grepPatternSchema(),
        path: pathSchema({ description: '搜索根目录（默认 workspaceRoot）' }),
        glob: {
          type: 'string',
          description: '文件 glob 过滤，如 "*.ts"（传给 --glob）',
        },
        caseInsensitive: { type: 'boolean', description: '忽略大小写（默认 false）' },
        maxResults: {
          type: 'number',
          minimum: 1,
          maximum: 10000,
          description: '最多返回多少命中（默认 50；最多 10000）',
        },
      },
    },
    origin: 'builtin',
    examples: [
      {
        description: '找使用某函数的文件',
        input: { pattern: 'verifyCredentials\\(', path: '/repo', glob: '*.ts' },
      },
    ],
    failureRecovery: [
      {
        errorCode: 'E_TOOL_NOT_FOUND',
        nextAction:
          'grep 需要 ripgrep 服务；如果 runtime 没装 ripgrep，尝试 retrieval_search 或 codeintel_symbols',
        suggestedTool: 'retrieval_search',
      },
    ],
    requiredCapabilities: ['retrieval'],
    conflictsWith: ['retrieval_search'],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = unpackRawArgs(input) as Record<string, unknown>;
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
      return err(
        withToolError(
          new ToolNotFoundError({ message: 'retrieval service not provided' }),
          mkToolError({
            toolErrorCode: 'service_unavailable',
            message:
              'ripgrep (retrieval) service is not assembled; install ripgrep or use a different search tool',
            retryable: false,
            nextAction:
              'If retrieval_search is available, try that. Otherwise ask the user to enable ripgrep in runtime settings',
            suggestedTool: 'retrieval_search',
            details: { requiredCapability: 'retrieval' },
          }),
        ),
      );
    }
    const base = isAbsolute(input.path ?? ctx.workspaceRoot)
      ? (input.path ?? ctx.workspaceRoot)
      : resolve(ctx.workspaceRoot, input.path ?? '');
    const maxResults = input.maxResults ?? 50;
    const hits = await rg.search({
      pattern: input.pattern,
      paths: [base],
      ...(input.glob !== undefined ? { glob: [input.glob] } : {}),
      ...(input.caseInsensitive !== undefined ? { caseInsensitive: input.caseInsensitive } : {}),
      maxResults,
    });
    const truncated = hits.length >= maxResults;
    const meta = truncated
      ? truncatedMeta({
          totalItems: hits.length,
          returnedItems: hits.length,
          nextAction: 'Raise maxResults, or narrow path / pattern',
        })
      : emptyMeta();
    return ok({ hits, totalHits: hits.length, meta });
  },
};

export const fileInfoTool: Tool<FileInfoInput, FileInfoOutput> = {
  manifest: makeManifest({
    name: 'file_info',
    title: 'File Info',
    description: '返回文件大小、mtime、是否二进制、行数、编码。不读全文。',
    whenToUse: '需要快速判断文件元信息时（决定要不要 read_file / 当二进制处理）',
    whenNotToUse: '要读内容请用 read_file',
    permission: 'read',
    stages: ['explore'],
    tags: ['fs'],
    concurrencySafe: true,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['path'],
      additionalProperties: false,
      properties: {
        path: pathSchema({ fileOnly: true, description: '文件绝对路径' }),
      },
    },
    origin: 'builtin',
    examples: [{ description: '看一个文件多大、是不是二进制', input: { path: '/repo/icon.png' } }],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = unpackRawArgs(input) as Record<string, unknown>;
    if (typeof i['path'] !== 'string')
      return err(new ToolValidationError({ message: 'path required' }));
    return ok({ path: i['path'] });
  },
  async execute(input, ctx): Promise<Result<FileInfoOutput>> {
    const abs = isAbsolute(input.path) ? input.path : resolve(ctx.workspaceRoot, input.path);
    if (!existsSync(abs)) {
      return err(
        withToolError(
          new ToolExecutionError({ message: `not found: ${abs}` }),
          mkToolError({
            toolErrorCode: 'resource_not_found',
            message: `file not found: ${abs}`,
            retryable: false,
            nextAction: 'Use list_dir / glob to verify path',
            details: { path: abs },
          }),
        ),
      );
    }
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
    return ok({
      size: st.size,
      mtimeMs: st.mtimeMs,
      isBinary,
      lines,
      encoding: 'utf-8',
      meta: emptyMeta(),
    });
  },
};

export const artifactReadTool: Tool<ArtifactReadInput, ArtifactReadOutput> = {
  manifest: makeManifest({
    name: 'artifact_read',
    title: 'Read Artifact',
    description:
      '按 offset/limit 取回外部化的工具结果；永不外部化自身输出。需要 artifact store 服务（runtime M5-18 装配）。',
    whenToUse: '上下文被外部化的 tool_result 需要取回原文时',
    whenNotToUse: '不需要取回原文就别调',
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
        artifactId: { type: 'string', description: '其他工具返回的 artifact id' },
        offset: { type: 'number', description: '起始行（0-based）' },
        limit: { type: 'number', description: '最多取多少行' },
      },
    },
    origin: 'builtin',
    examples: [
      {
        description: '取回被外部化的命令输出前 200 行',
        input: { artifactId: 'arb_xxxxx', offset: 0, limit: 200 },
      },
    ],
    failureRecovery: [
      {
        errorCode: 'E_TOOL_EXECUTION',
        nextAction: '若 "artifact store not provided"：该工具在当前 runtime 不可用',
      },
    ],
    requiredCapabilities: ['artifacts'],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = unpackRawArgs(input) as Record<string, unknown>;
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
    if (!artifacts) {
      return err(
        withToolError(
          new ToolExecutionError({ message: 'artifact store not provided' }),
          mkToolError({
            toolErrorCode: 'service_unavailable',
            message: 'artifact store service is not assembled in this runtime',
            retryable: false,
            nextAction:
              'Cannot retrieve externalized content; the tool that produced it is unusable here',
            details: { requiredCapability: 'artifacts' },
          }),
        ),
      );
    }
    const content = await artifacts.get(
      input.artifactId,
      input.offset != null && input.limit != null
        ? { offset: input.offset, limit: input.limit }
        : undefined,
    );
    return ok({ content, totalLines: content.split('\n').length, meta: emptyMeta() });
  },
};

export const artifactListTool: Tool<ArtifactListInput, ArtifactListOutput> = {
  manifest: makeManifest({
    name: 'artifact_list',
    title: 'List Artifacts',
    description: '列出本会话已外部化的 artifacts。',
    whenToUse: '需要回顾已外部化的内容时',
    whenNotToUse: '尚未产生 artifact 时调它没用',
    permission: 'read',
    stages: ['explore', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['artifact'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      properties: { sessionId: { type: 'string', description: '可选；不传则当前会话' } },
    },
    origin: 'builtin',
    requiredCapabilities: ['artifacts'],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = unpackRawArgs(input) as Record<string, unknown>;
    return {
      ok: true,
      value: {
        ...(typeof i['sessionId'] === 'string' ? { sessionId: i['sessionId'] as string } : {}),
      },
    };
  },
  async execute(_input, ctx): Promise<Result<ArtifactListOutput>> {
    const artifacts = ctx.services.artifacts as
      | { list(): Promise<ArtifactListOutput['artifacts']> }
      | undefined;
    if (!artifacts) {
      return err(
        withToolError(
          new ToolExecutionError({ message: 'artifact store not provided' }),
          mkToolError({
            toolErrorCode: 'service_unavailable',
            message: 'artifact store service is not assembled',
            retryable: false,
            nextAction: 'Artifacts are not trackable in this runtime; skip this tool',
            details: { requiredCapability: 'artifacts' },
          }),
        ),
      );
    }
    const list = await artifacts.list();
    return ok({ artifacts: list, meta: emptyMeta() });
  },
};

function mkdirSyncSafe(p: string): void {
  if (!p) return;
  const dir = dirname(p);
  if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
}

// ───────────────────────────────────────────────────────────────────────────────
// §19 M5-?：read_and_edit —— 合并 read_file + search_replace，避免 read-first 报错
//   模型只需要一次调用就能「读 + 替换」；toolError 在 oldString 不存在时给 suggestions。
// ───────────────────────────────────────────────────────────────────────────────

export interface ReadAndEditInput {
  path: string;
  oldString: string;
  newString: string;
  replaceAll?: boolean;
}

export interface ReadAndEditOutput {
  /** 替换前的文件内容快照，方便模型回滚/对比 */
  beforeContent: string;
  /** 替换后落到磁盘的内容 */
  afterContent: string;
  /** 替换次数 */
  replacements: number;
  /** 新内容 hash，供后续 search_replace / write_file 冲突检测 */
  contentHash: string;
  meta: ToolOutputMeta;
}

export const readAndEditTool: Tool<ReadAndEditInput, ReadAndEditOutput> = {
  manifest: makeManifest({
    name: 'read_and_edit',
    title: 'Read and Edit',
    description:
      '「读 + search_replace」一次完成：工具先 read_file 拿到当前内容，再在内存中执行 search_replace，校验冲突，最后写盘。模型只需要一次调用、不会触发 precondition_failed。',
    whenToUse:
      '需要改文件但还不确定当前内容（不知道 oldString 是什么）；同一文件有多处要改；想减少 round-trip。',
    whenNotToUse: '完全新建文件（用 write_file）；改动已知精确文本（用 search_replace 单调用）。',
    permission: 'write',
    stages: ['implement', 'cleanup'],
    tags: ['fs', 'edit', 'shortcut'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['path', 'oldString', 'newString'],
      additionalProperties: false,
      properties: {
        path: pathSchema({ fileOnly: true, description: '目标文件绝对路径' }),
        oldString: {
          type: 'string',
          minLength: 1,
          description: '要被替换的精确文本（区分大小写、空白）',
        },
        newString: { type: 'string', description: '替换后的精确文本' },
        replaceAll: { type: 'boolean', description: 'true 替换全部匹配（默认 false 要求唯一）' },
      },
    },
    origin: 'builtin',
    examples: [
      {
        description: '修一个函数名（一次调用搞定）',
        input: {
          path: '/repo/src/util.ts',
          oldString: 'function foo() {',
          newString: 'function fooV2() {',
        },
      },
    ],
    failureRecovery: [
      {
        errorCode: 'E_TOOL_EXECUTION',
        nextAction:
          '若 oldString 找不到：缩小范围 / 用更长的 oldString（含上下文）；若 expectedContentHash 不匹配：已自动重读，无需重试',
      },
    ],
    conflictsWith: ['read_file', 'search_replace', 'write_file'],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = unpackRawArgs(input) as Record<string, unknown>;
    if (typeof i['path'] !== 'string')
      return err(new ToolValidationError({ message: 'path required' }));
    if (typeof i['oldString'] !== 'string')
      return err(new ToolValidationError({ message: 'oldString required' }));
    if (typeof i['newString'] !== 'string')
      return err(new ToolValidationError({ message: 'newString required' }));
    return ok({
      path: i['path'],
      oldString: i['oldString'],
      newString: i['newString'],
      ...(typeof i['replaceAll'] === 'boolean' ? { replaceAll: i['replaceAll'] } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<ReadAndEditOutput>> {
    const abs = isAbsolute(input.path) ? input.path : resolve(ctx.workspaceRoot, input.path);
    if (!existsSync(abs)) {
      return err(
        withToolError(
          new ToolExecutionError({ message: `not found: ${abs}` }),
          mkToolError({
            toolErrorCode: 'resource_not_found',
            message: `file not found: ${abs}`,
            retryable: false,
            nextAction: 'Run list_dir or glob on the parent path',
            suggestedTool: 'list_dir',
            details: { path: abs },
          }),
        ),
      );
    }
    const beforeContent = readFileSync(abs, 'utf-8');
    const occurrences = countOccurrences(beforeContent, input.oldString);
    if (occurrences === 0) {
      const lines = beforeContent.split('\n');
      const target = input.oldString.split('\n').slice(0, 3);
      const suggestions = suggestSimilarLines(lines, target);
      return err(
        withToolError(
          new ToolExecutionError({ message: 'oldString not found in file' }),
          mkToolError({
            toolErrorCode: 'rejected',
            message: 'oldString not found in file',
            retryable: false,
            nextAction: suggestions.length
              ? 'Adjust oldString to match one of the suggested lines, then retry'
              : 'Re-read the file and copy the exact oldString from read_file output',
            suggestedTool: 'read_file',
            details: { path: abs, oldStringLength: input.oldString.length, suggestions },
          }),
        ),
      );
    }
    if (!input.replaceAll && occurrences > 1) {
      return err(
        withToolError(
          new ToolExecutionError({
            message: `oldString matches ${occurrences} times; pass replaceAll=true or refine`,
          }),
          mkToolError({
            toolErrorCode: 'rejected',
            message: `oldString matches ${occurrences} times; refine or set replaceAll=true`,
            retryable: false,
            nextAction:
              'Either pass replaceAll=true, or include more surrounding lines in oldString',
            details: { path: abs, occurrences },
          }),
        ),
      );
    }
    const afterContent = input.replaceAll
      ? beforeContent.split(input.oldString).join(input.newString)
      : beforeContent.replace(input.oldString, input.newString);
    writeFileSync(abs, afterContent, 'utf-8');
    const newHash = shortHash(afterContent);
    markRead(ctx.sessionId, abs, newHash, { fromWrite: true, runId: ctx.runId });
    return ok({
      beforeContent,
      afterContent,
      replacements: input.replaceAll ? occurrences : 1,
      contentHash: newHash,
      meta: emptyMeta(),
    });
  },
};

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
