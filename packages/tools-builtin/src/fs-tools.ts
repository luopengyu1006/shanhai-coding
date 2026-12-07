import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  err,
  ok,
  type Result,
  RetrievalInternalError,
  RgNotFoundError,
  RgVersionIncompatibleError,
  type RipgrepSearchService,
  type ShanhaiError,
  type Tool,
  ToolExecutionError,
  type ToolOutputMeta,
  ToolServiceUnavailableError,
  ToolTimeoutError,
  ToolValidationError,
  unpackRawArgs,
} from '@shanhai/contracts';
import { sha256Hex } from '@shanhai/contracts/utils/sha256';
import { type ArtifactMetaLike, renderArtifactTable, toArtifactRow } from './artifact-view.ts';
import type { ArtifactListInput, ArtifactListOutput, ArtifactReadInput } from './manifest.ts';
import {
  type ArtifactReadOutput,
  emptyMeta,
  type FileInfoInput,
  type FileInfoOutput,
  type GlobInput,
  type GlobOutput,
  type GrepHit,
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
 * 2026-11-18（附件实测）：read_file/edit_file 找不到文件时，把输入反查 artifact 存储。
 *   背景：粘贴/上传附件只存于 ArtifactStore（path 只是原始文件名）；模型会把
 *   ①原始文件名（粘贴文本.txt）②短别名（a1）③完整 artifactId 当路径传给 read_file，
 *   失败后按 glob / 全盘搜索，几轮后被中断并误报「读不到附件」。
 *   查法（两步，任一命中即返回）：
 *     1. 直接把输入当 artifactId/别名 stat 一次 —— 别名路径（"a1"）的精确解；
 *     2. 按 basename 在附件来源里 find —— 文件名/带目录前缀路径的解。
 *   查不到 / 服务不可用返回 null（调用方保持原提示）。
 */
async function findAttachmentNameHint(
  ctx: { services?: { artifacts?: unknown } },
  input: string,
): Promise<{ artifactId: string; name: string } | null> {
  const services = ctx.services as
    | {
        artifacts?: {
          stat?: (id: string, sessionId?: string) => Promise<ArtifactMetaLike> | ArtifactMetaLike;
          find?: (
            query: Record<string, unknown>,
            sessionId?: string,
          ) => Promise<ArtifactMetaLike[]> | ArtifactMetaLike[];
        };
      }
    | undefined;
  const store = services?.artifacts;
  const sessionId = (ctx as { sessionId?: string }).sessionId;

  // 1) 输入本身是 artifactId / 别名（如 "a1"、uuid）——stat 直中。
  //    限定短别名形态与 uuid 形态，避免把任意文件名当 id 白查一次。
  const trimmed = input.trim();
  if (
    typeof store?.stat === 'function' &&
    (/^a\d{1,4}$/iu.test(trimmed) || /^[0-9a-f]{8}-[0-9a-f]{4}/iu.test(trimmed))
  ) {
    try {
      const meta = await Promise.resolve(store.stat(trimmed, sessionId));
      if (meta && typeof meta.artifactId === 'string') {
        return { artifactId: meta.artifactId, name: meta.path || trimmed };
      }
    } catch {
      // 非 id / 别名（应是 ArtifactNotFoundError）→ 走文件名匹配
    }
  }

  // 2) 文件名匹配（basename，支持带目录前缀）。
  const base = input.replace(/[\\/]/gu, '/').split('/').pop() ?? '';
  if (base.length === 0) return null;
  const find = store?.find;
  if (typeof find !== 'function') return null;
  try {
    const metas = await Promise.resolve(find({ text: base, limit: 5 }, sessionId));
    const hit = (Array.isArray(metas) ? metas : []).find(
      (m) =>
        m?.source === 'attachment' &&
        typeof m.path === 'string' &&
        (m.path === base || (m.path ?? '').replace(/[\\/]/gu, '/').endsWith(`/${base}`)),
    );
    if (!hit || typeof hit.artifactId !== 'string') return null;
    return { artifactId: hit.artifactId, name: hit.path };
  } catch {
    return null;
  }
}

/** 统一按 LF 做匹配 / 展示；写回时再用 restoreEol 还原原文件行尾。 */
function toLf(text: string): string {
  return text.includes('\r\n') ? text.replace(/\r\n/g, '\n') : text;
}

function detectEol(text: string): '\r\n' | '\n' {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function restoreEol(text: string, eol: '\r\n' | '\n'): string {
  return eol === '\n' ? text : toLf(text).replace(/\n/g, '\r\n');
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

// NFKC 会把全角标点（：～）归一成半角；再去掉空白，便于给出「差一个字符」的提示。
//   只用于诊断，不参与实际替换，因此可以比精确匹配宽松。
function normalizeForHint(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, '');
}

function findNormalizedLineMatches(
  text: string,
  target: string,
): Array<{ line: number; text: string }> {
  const first = target.split('\n').map(normalizeForHint).find(Boolean);
  if (!first) return [];
  const out: Array<{ line: number; text: string }> = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (normalizeForHint(line).includes(first)) {
      out.push({ line: i + 1, text: line });
      if (out.length >= 5) break;
    }
  }
  return out;
}

interface EditSpec {
  oldString: string;
  newString: string;
  replaceAll: boolean;
}

interface EditHunk {
  startLine: number;
  oldLines: number;
  newLines: number;
  occurrences: number;
  removed: string;
  added: string;
}

type ApplyEditsResult =
  | { ok: true; text: string; replacements: number; hunks: EditHunk[] }
  | {
      ok: false;
      kind: 'not_found' | 'ambiguous' | 'short_replace_all';
      editIndex: number;
      occurrences: number;
      suggestions: Array<{ line: number; snippet: string; similarity: number }>;
      normalizedMatches: Array<{ line: number; text: string }>;
    };

/**
 * 在内存中按顺序应用多处替换；任何一处失败都不写盘（原子性）。
 *   匹配前统一归一化为 LF，避免 Windows CRLF 与模型复制的 LF 对不上。
 */
function applyEditsToText(original: string, edits: EditSpec[]): ApplyEditsResult {
  let working = original;
  let replacements = 0;
  const hunks: EditHunk[] = [];

  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i]!;
    const oldString = toLf(edit.oldString);
    const newString = toLf(edit.newString);
    if (edit.replaceAll && oldString.length < 3) {
      return {
        ok: false,
        kind: 'short_replace_all',
        editIndex: i,
        occurrences: 0,
        suggestions: [],
        normalizedMatches: [],
      };
    }
    const occurrences = countOccurrences(working, oldString);
    if (occurrences === 0) {
      return {
        ok: false,
        kind: 'not_found',
        editIndex: i,
        occurrences: 0,
        suggestions: suggestSimilarLines(working.split('\n'), oldString.split('\n').slice(0, 3)),
        normalizedMatches: findNormalizedLineMatches(working, oldString),
      };
    }
    if (!edit.replaceAll && occurrences > 1) {
      return {
        ok: false,
        kind: 'ambiguous',
        editIndex: i,
        occurrences,
        suggestions: [],
        normalizedMatches: [],
      };
    }
    const firstIndex = working.indexOf(oldString);
    hunks.push({
      startLine: lineNumberAt(working, firstIndex),
      oldLines: oldString.split('\n').length,
      newLines: newString.split('\n').length,
      occurrences: edit.replaceAll ? occurrences : 1,
      removed: oldString,
      added: newString,
    });
    working = edit.replaceAll
      ? working.split(oldString).join(newString)
      : working.replace(oldString, newString);
    replacements += edit.replaceAll ? occurrences : 1;
  }
  return { ok: true, text: working, replacements, hunks };
}

/** 紧凑 diff：每个 edit 一个 hunk，单侧最多 40 行、最多 20 个 hunk。 */
function renderEditHunks(hunks: EditHunk[]): string {
  const shown = hunks.slice(0, 20);
  const body = shown
    .map((h) => {
      const removedLines = h.removed.split('\n');
      const addedLines = h.added.split('\n');
      const removed = removedLines
        .slice(0, 40)
        .map((l) => `- ${l}`)
        .join('\n');
      const added = addedLines
        .slice(0, 40)
        .map((l) => `+ ${l}`)
        .join('\n');
      const clipped = removedLines.length > 40 || addedLines.length > 40 ? '\n...' : '';
      const occ = h.occurrences > 1 ? ` (x${h.occurrences})` : '';
      return `@@ -${h.startLine},${h.oldLines} +${h.startLine},${h.newLines} @@${occ}\n${removed}\n${added}${clipped}`;
    })
    .join('\n');
  return hunks.length > shown.length
    ? `${body}\n... ${hunks.length - shown.length} more edits`
    : body;
}

/** read_file 返回的 contentHash 形态；空串视为「未提供」（模型常见噪声，不能当哈希比较）。 */
const CONTENT_HASH_RE = /^[0-9a-f]{16}$/;

function normalizeExpectedContentHash(
  input: Record<string, unknown>,
): { ok: true; value?: string } | { ok: false; message: string } {
  const raw = input['expectedContentHash'];
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== 'string') {
    return { ok: false, message: 'expectedContentHash must be a 16-char hex string' };
  }
  const value = raw.trim().toLowerCase();
  if (value.length === 0) return { ok: true };
  if (!CONTENT_HASH_RE.test(value)) {
    return {
      ok: false,
      message:
        'expectedContentHash must be a 16-char hex string; omit the field instead of sending an empty/invalid value',
    };
  }
  return { ok: true, value };
}

function conflictError(
  abs: string,
  expected: string,
  onDisk: string,
  source: 'expectedContentHash' | 'readTracker',
): Result<never> {
  const detail =
    source === 'expectedContentHash'
      ? `content changed since read (expected=${expected}, on-disk=${onDisk})`
      : `file changed after your last read (recorded=${expected}, on-disk=${onDisk})`;
  return err(
    withToolError(
      new ToolExecutionError({ message: detail }),
      mkToolError({
        toolErrorCode: 'conflict',
        message: 'file changed since last read; refusing to overwrite blindly',
        retryable: false,
        nextAction: 'Call read_file again to refresh contentHash, then retry',
        suggestedTool: 'read_file',
        details: { path: abs, expectedHash: expected, onDiskHash: onDisk, source },
      }),
    ),
  );
}

function editError(
  abs: string,
  failure: Extract<ApplyEditsResult, { ok: false }>,
  originalRaw: string,
): Result<never> {
  if (failure.kind === 'short_replace_all') {
    return err(
      withToolError(
        new ToolExecutionError({
          message: 'replaceAll requires oldString to contain at least 3 characters',
        }),
        mkToolError({
          toolErrorCode: 'invalid_input',
          message: 'replaceAll with a very short oldString is unsafe',
          retryable: false,
          nextAction:
            'Include at least 3 characters of context in oldString, or set replaceAll=false',
          details: { path: abs, editIndex: failure.editIndex },
        }),
      ),
    );
  }
  if (failure.kind === 'ambiguous') {
    return err(
      withToolError(
        new ToolExecutionError({
          message: `oldString matches ${failure.occurrences} times; pass replaceAll=true or refine`,
        }),
        mkToolError({
          toolErrorCode: 'rejected',
          message: `oldString matches ${failure.occurrences} times; refine or set replaceAll=true`,
          retryable: false,
          nextAction:
            'Either pass replaceAll=true, or include more surrounding lines in oldString to make it unique',
          details: { path: abs, editIndex: failure.editIndex, occurrences: failure.occurrences },
        }),
      ),
    );
  }
  const similar = failure.suggestions.length > 0;
  const normalized = failure.normalizedMatches.length > 0;
  return err(
    withToolError(
      new ToolExecutionError({ message: 'oldString not found in file' }),
      mkToolError({
        toolErrorCode: 'rejected',
        message: 'oldString not found in file',
        retryable: false,
        nextAction: normalized
          ? 'A normalized (NFKC/whitespace) match exists; copy the exact line from read_file output, including punctuation and indentation'
          : similar
            ? 'Adjust oldString to match one of the suggested lines, then retry'
            : 'Re-read the file and copy the exact oldString from read_file output',
        suggestedTool: 'read_file',
        details: {
          path: abs,
          editIndex: failure.editIndex,
          eol: detectEol(originalRaw),
          suggestions: failure.suggestions,
          normalizedMatches: failure.normalizedMatches,
        },
      }),
    ),
  );
}

/**
 * `__raw` 兜底已收敛到 `@shanhai/contracts` 的 `unpackRawArgs`：
 *   - ToolPipeline 在 validate 之前统一解包（所有工具共享）；
 *   - 这里保留 re-export 兼容既有 import（artifact-tools / 单测）。
 */
export { unpackRawArgs } from '@shanhai/contracts';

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
      // 2026-11-18（附件实测）：文件不在磁盘但它可能是用户粘贴/上传的附件
      //   （只存于 artifact 存储，path 只是原始文件名）。反查附件表命中时，
      //   用 artifact_read 指引替换默认的「去 glob / list_dir」——后者会把模型
      //   引向全盘搜索（实测扫了 AppData/Downloads/D:\ 后被中断并误报读不到）。
      const attachment = await findAttachmentNameHint(ctx, input.path);
      if (attachment !== null) {
        return err(
          withToolError(
            new ToolExecutionError({ message: `not found: ${abs}` }),
            mkToolError({
              toolErrorCode: 'resource_not_found',
              message: `file not found: ${abs} —— 但「${attachment.name}」是用户附件（只存于 artifact 存储，不在文件系统）`,
              retryable: false,
              nextAction: `read_file 不能读用户附件。读正文：artifact_read {"artifactId":"${attachment.artifactId}","offset":0,"limit":400}（分页读取；section 用 artifact_stat 看目录）。不要在文件系统里找它`,
              suggestedTool: 'artifact_read',
              details: { path: abs, attachmentArtifactId: attachment.artifactId },
            }),
          ),
        );
      }
      return err(
        withToolError(
          new ToolExecutionError({ message: `not found: ${abs}` }),
          mkToolError({
            toolErrorCode: 'resource_not_found',
            message: `file not found: ${abs}`,
            retryable: false,
            nextAction: '确认路径相对于工作区根是否正确；不要搜索工作区外的目录',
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
    const rawText = readFileSync(abs, 'utf-8');
    // 展示层统一 LF：Windows CRLF 文件不会在每行末尾带回不可见的 \r；
    //   contentHash 仍按原始字节文本计算，保证与写工具的冲突检测一致。
    const text = toLf(rawText);
    const offset = input.offset ?? 0;
    const limit = input.limit ?? 2000;
    const totalLines = text.split('\n').length;
    const totalBytes = Buffer.byteLength(rawText, 'utf-8');
    const content = joinLines(text, offset, limit);
    const contentHash = shortHash(rawText);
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

/**
 * §gate-compaction-fix：上下文压缩后让「读取区间」失效。
 *
 *   precondition-gate 用 slices 判断「这次 read 是否真的重复」，但压缩会把工具结果
 *   从上下文里删掉 —— 此时「已读过」的结论已经失效，再拦截就是死锁：
 *   模型拿不到内容，又被告知不要重读，只能去 grep / 读别的文件，上下文继续膨胀。
 *
 *   只清 slices，不动 hashes / afterWrite：
 *     - hashes 保留 → write_file / search_replace 的 read-first 校验不受影响；
 *     - afterWrite 保留 → 「刚写完」的判定不变；
 *     - slices 清空 → 下一次读放行；读完后 markRead 会自动回填，去重继续生效。
 */
export function invalidateReadSlices(sessionId: string): void {
  writeFileReadTracker.get(sessionId)?.slices.clear();
}

export function getReadTrackerSize(): number {
  return writeFileReadTracker.size;
}

export const writeFileTool: Tool<WriteFileInput, WriteFileOutput> = {
  manifest: makeManifest({
    name: 'write_file',
    title: 'Write File',
    description:
      '全量覆写文件。覆写已存在文件前必须先 read_file（拿到 contentHash）；工具会始终比对磁盘 hash，检测外部修改导致的覆盖冲突。会保留原文件的行尾风格（CRLF/LF）。',
    whenToUse: '创建新文件或完整重写时',
    whenNotToUse: '局部修改用 edit_file；多文件结构化改动用 apply_patch',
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
        outputHint: '返回 contentHash；可保留以便后续 edit_file 校验',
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
    conflictsWith: ['edit_file', 'apply_patch'],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = unpackRawArgs(input) as Record<string, unknown>;
    if (typeof i['path'] !== 'string')
      return err(new ToolValidationError({ message: 'path required' }));
    if (typeof i['content'] !== 'string')
      return err(new ToolValidationError({ message: 'content required' }));
    const hash = normalizeExpectedContentHash(i);
    if (!hash.ok) return err(new ToolValidationError({ message: hash.message }));
    return ok({
      path: i['path'],
      content: i['content'],
      ...(hash.value ? { expectedContentHash: hash.value } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<WriteFileOutput>> {
    const abs = isAbsolute(input.path) ? input.path : resolve(ctx.workspaceRoot, input.path);
    let eol: '\r\n' | '\n' = '\n';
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
      const onDiskRaw = readFileSync(abs, 'utf-8');
      const onDisk = shortHash(onDiskRaw);
      if (input.expectedContentHash !== undefined && input.expectedContentHash !== onDisk) {
        return conflictError(abs, input.expectedContentHash, onDisk, 'expectedContentHash');
      }
      // 始终比对 read tracker：即使模型没传 expectedContentHash，外部修改也不能被静默覆盖。
      if (recorded !== onDisk) {
        return conflictError(abs, recorded, onDisk, 'readTracker');
      }
      eol = detectEol(onDiskRaw);
    }
    // 覆写已有文件时保留原行尾；新文件按模型提供的原样写入。
    const content = existsSync(abs) ? restoreEol(toLf(input.content), eol) : input.content;
    ensureParentDir(abs);
    writeFileSync(abs, content, 'utf-8');
    const newHash = shortHash(content);
    markRead(ctx.sessionId, abs, newHash, { fromWrite: true, runId: ctx.runId });
    return ok({
      bytes: Buffer.byteLength(content, 'utf-8'),
      lines: content.split('\n').length,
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
      '将文件中 oldString 唯一匹配（默认）替换为 newString；不做模糊匹配。自动兼容 CRLF/LF 并保留原行尾；找不到时给出最相似行候选。建议先 read_file 拿到 expectedContentHash 防冲突。',
    whenToUse: '局部替换已知文本时（兼容旧调用；新代码优先用 edit_file）',
    whenNotToUse: '新代码用 edit_file；跨文件改动用 apply_patch；整文件重写用 write_file',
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
    conflictsWith: ['edit_file', 'write_file', 'apply_patch'],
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
    const hash = normalizeExpectedContentHash(i);
    if (!hash.ok) return err(new ToolValidationError({ message: hash.message }));
    return ok({
      path: i['path'],
      oldString: i['oldString'],
      newString: i['newString'],
      ...(i['replaceAll'] !== undefined ? { replaceAll: i['replaceAll'] as boolean } : {}),
      ...(hash.value ? { expectedContentHash: hash.value } : {}),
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
    const originalRaw = readFileSync(abs, 'utf-8');
    const onDiskHash = shortHash(originalRaw);
    // 始终比对 read tracker；expectedContentHash 是模型侧的额外校验。
    if (input.expectedContentHash !== undefined && input.expectedContentHash !== onDiskHash) {
      return conflictError(abs, input.expectedContentHash, onDiskHash, 'expectedContentHash');
    }
    if (recorded !== onDiskHash) {
      return conflictError(abs, recorded, onDiskHash, 'readTracker');
    }

    const applied = applyEditsToText(toLf(originalRaw), [
      {
        oldString: input.oldString,
        newString: input.newString,
        replaceAll: input.replaceAll === true,
      },
    ]);
    if (!applied.ok) {
      return editError(abs, applied, originalRaw);
    }

    const resultRaw = restoreEol(applied.text, detectEol(originalRaw));
    writeFileSync(abs, resultRaw, 'utf-8');
    const newHash = shortHash(resultRaw);
    markRead(ctx.sessionId, abs, newHash, { fromWrite: true, runId: ctx.runId });
    return ok({
      replacements: applied.replacements,
      diffPreview: renderEditHunks(applied.hunks),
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
            nextAction: '确认路径相对于工作区根是否正确；不要搜索工作区外的目录',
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

const GREP_TIMEOUT_MS = 30_000;

function clampInt(value: unknown, min: number, max: number): number | undefined {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(n)) return undefined;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function normalizeGlobs(glob: GrepInput['glob']): string[] | undefined {
  const list = typeof glob === 'string' ? [glob] : Array.isArray(glob) ? glob : [];
  const cleaned = list.filter((g): g is string => typeof g === 'string' && g.trim() !== '');
  return cleaned.length > 0 ? cleaned : undefined;
}

// ─── grep 内置兜底 ────────────────────────────────────────────────────────────
// 没装 ripgrep（或 retrieval 服务未装配）时，用纯 Node 扫描兜底，保证 grep 可用。
// 语义与 rg 对齐的部分：path / glob(含 ! 排除) / caseInsensitive / fixedStrings /
// contextLines / offset / maxResults；差异：只读工作区根目录的 .gitignore（轻量解析）、
// 单文件上限 2MB、总读取预算 64MB、总扫描文件数/时长有硬上限。
//
// 关键约束（§性能）：扫描必须是异步的 —— 同步 readdir/readFile 会把 Electron 主进程
//   的事件循环卡死（界面无响应），并且会让磁盘读数持续打满。这里改为 fs/promises，
//   每扫 64 个文件再主动 setImmediate 让出一次，配合字节预算避免读穿 GB 级目录。
const GREP_FALLBACK_IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  '.git',
  '.svn',
  '.hg',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'coverage',
  '.idea',
  '.gradle',
  '.mvn',
  '.tox',
  '.nox',
  '.mypy_cache',
  '.ruff_cache',
  '.pytest_cache',
  '.agent-venv',
  'site-packages',
]);
const GREP_FALLBACK_MAX_FILE_BYTES = 2 * 1024 * 1024;
const GREP_FALLBACK_MAX_SCAN_FILES = 50_000;
const GREP_FALLBACK_DEADLINE_MS = 20_000;
// 总读取预算：即使没到 20s，也不能把 GB 级目录读穿（磁盘读数会持续打满）
const GREP_FALLBACK_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const GREP_FALLBACK_YIELD_EVERY = 64;
// 兜底降级提示只打一次，避免每次 grep 都刷屏
let grepFallbackWarned = false;

/** venv / venv2 / .venv-old / .agent-venv / agent_venv 等虚拟环境目录一律跳过 */
function isIgnoredFallbackDir(name: string): boolean {
  if (GREP_FALLBACK_IGNORED_DIRS.has(name)) return true;
  const lower = name.toLowerCase();
  return (
    lower.startsWith('venv') ||
    lower.endsWith('-venv') ||
    lower.endsWith('_venv') ||
    lower === 'site-packages'
  );
}

interface IgnoreRule {
  re: RegExp;
  dirOnly: boolean;
}

function escapeRegexSource(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 轻量 .gitignore 解析：只处理最常见形态（目录 / 名称 / * 通配 / ** 递归 / 前导 /）。
 *   刻意不支持 `!` 取反（直接忽略该行）—— 兜底只求「少扫大目录」，多扫漏扫都可接受。
 */
function compileIgnoreRules(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith('!')) continue;
    const dirOnly = line.endsWith('/');
    let body = dirOnly ? line.replace(/\/+$/, '') : line;
    if (body === '') continue;
    const anchored = body.startsWith('/');
    if (anchored) body = body.slice(1);
    let src = '';
    for (let i = 0; i < body.length; i += 1) {
      const ch = body[i]!;
      if (ch === '*') {
        if (body[i + 1] === '*') {
          src += '.*';
          i += 1;
          if (body[i + 1] === '/') i += 1;
        } else {
          src += '[^/]*';
        }
      } else if (ch === '?') {
        src += '[^/]';
      } else {
        src += escapeRegexSource(ch);
      }
    }
    const prefix = anchored || body.includes('/') ? '^' : '(^|.*/)';
    rules.push({ re: new RegExp(`${prefix}${src}(/|$)`), dirOnly });
  }
  return rules;
}

function matchesIgnoreRules(
  rules: readonly IgnoreRule[],
  relPath: string,
  isDir: boolean,
): boolean {
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    if (rule.re.test(relPath)) return true;
  }
  return false;
}

async function loadGitignoreRules(base: string): Promise<IgnoreRule[]> {
  try {
    return compileIgnoreRules(await readFile(join(base, '.gitignore'), 'utf-8'));
  } catch {
    return [];
  }
}

interface BuiltinGrepOptions {
  base: string;
  re: RegExp;
  include: RegExp[];
  exclude: RegExp[];
  contextLines: number;
  offset: number;
  maxResults: number;
}

interface BuiltinGrepResult {
  hits: GrepHit[];
  hasMore: boolean;
  totalMatches?: number;
}

async function runBuiltinGrep(o: BuiltinGrepOptions): Promise<BuiltinGrepResult> {
  const hits: GrepHit[] = [];
  const seen = new Set<string>();
  const deadline = Date.now() + GREP_FALLBACK_DEADLINE_MS;
  const wantEnd = o.offset + o.maxResults;
  let matchCount = 0;
  let stopped = false;
  let moreFound = false;
  let scannedFiles = 0;
  let consumedBytes = 0;
  let filesSinceYield = 0;

  const passesGlob = (rel: string, name: string): boolean => {
    const relNorm = rel.replace(/\\/g, '/');
    if (o.include.length > 0) {
      const included = o.include.some((re) => re.test(relNorm) || re.test(name));
      if (!included) return false;
    }
    return !o.exclude.some((re) => re.test(relNorm) || re.test(name));
  };

  const pushHit = (
    file: string,
    line: number,
    column: number,
    text: string,
    isContext: boolean,
  ): void => {
    const key = `${file}:${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    hits.push({ file, line, column, text, ...(isContext ? { isContext: true } : {}) });
  };

  const overBudget = (): boolean =>
    scannedFiles > GREP_FALLBACK_MAX_SCAN_FILES ||
    Date.now() > deadline ||
    consumedBytes >= GREP_FALLBACK_MAX_TOTAL_BYTES;

  const scanFile = async (file: string): Promise<void> => {
    if (stopped) return;
    scannedFiles += 1;
    if (overBudget()) {
      stopped = true;
      return;
    }
    let size = 0;
    try {
      size = (await stat(file)).size;
    } catch {
      return;
    }
    if (size > GREP_FALLBACK_MAX_FILE_BYTES) return;
    if (consumedBytes + size > GREP_FALLBACK_MAX_TOTAL_BYTES) {
      consumedBytes = GREP_FALLBACK_MAX_TOTAL_BYTES;
      stopped = true;
      return;
    }
    let text = '';
    try {
      text = await readFile(file, 'utf-8');
    } catch {
      return;
    }
    consumedBytes += size;
    if (text.indexOf('\u0000') !== -1) return; // 二进制文件跳过
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? '';
      o.re.lastIndex = 0;
      const m = o.re.exec(line);
      if (m === null) continue;
      const hitIndex = matchCount;
      matchCount += 1;
      if (hitIndex < o.offset) continue;
      if (hitIndex >= wantEnd) {
        moreFound = true;
        stopped = true;
        return;
      }
      const from = Math.max(0, i - o.contextLines);
      const to = Math.min(lines.length - 1, i + o.contextLines);
      for (let c = from; c <= to; c += 1) {
        pushHit(file, c + 1, c === i ? m.index + 1 : 1, lines[c] ?? '', c !== i);
      }
    }
  };

  const rules: IgnoreRule[] = [];
  const walk = async (dir: string): Promise<void> => {
    if (stopped) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (stopped) return;
      if (e.isSymbolicLink()) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (isIgnoredFallbackDir(e.name)) continue;
        const relDir = `${relative(o.base, full).replace(/\\/g, '/')}/`;
        if (matchesIgnoreRules(rules, relDir, true)) continue;
        await walk(full);
        continue;
      }
      if (!e.isFile()) continue;
      if (!passesGlob(relative(o.base, full), e.name)) continue;
      await scanFile(full);
      filesSinceYield += 1;
      if (filesSinceYield >= GREP_FALLBACK_YIELD_EVERY) {
        filesSinceYield = 0;
        // 主动让出事件循环：避免长扫描把主进程的 IPC / 渲染通信饿死
        await new Promise<void>((r) => setImmediate(r));
        if (Date.now() > deadline) stopped = true;
      }
    }
  };

  let baseIsFile = false;
  try {
    baseIsFile = (await stat(o.base)).isFile();
  } catch {
    /* 由调用方先校验存在性 */
  }
  if (baseIsFile) {
    const name = o.base.split(/[\\/]/).pop() ?? '';
    if (passesGlob(name, name)) await scanFile(o.base);
  } else {
    rules.push(...(await loadGitignoreRules(o.base)));
    await walk(o.base);
  }

  const hitCount = hits.filter((h) => h.isContext !== true).length;
  // 扫描被上限/超时/字节预算打断时无法确认真实总数；只有完整扫完才给 totalMatches
  const totalMatches = stopped ? undefined : matchCount;
  const hasMore = moreFound || (stopped && hitCount > 0);
  return { hits, hasMore, ...(totalMatches !== undefined ? { totalMatches } : {}) };
}

/** rg 与内置兜底共用的输出整形（分页提示 / 命中计数保持一致） */
function formatGrepOutput(
  hits: GrepHit[],
  hasMore: boolean,
  totalMatches: number | undefined,
  offset: number,
): GrepOutput {
  const hitCount = hits.filter((h) => h.isContext !== true).length;
  const meta: ToolOutputMeta = hasMore
    ? {
        truncated: true,
        ...(totalMatches !== undefined ? { totalItems: totalMatches } : {}),
        returnedItems: hitCount,
        nextAction: `Use offset=${offset + hitCount} to fetch the next page, or narrow path / pattern / glob`,
      }
    : emptyMeta();
  return {
    hits,
    totalHits: hitCount,
    ...(totalMatches !== undefined ? { totalMatches } : {}),
    hasMore,
    meta,
  };
}

/** rg 不可用 / 超时 / 非法正则分别映射到可路由的 toolError，避免静默「0 命中」 */
function mapGrepError(e: unknown): ShanhaiError {
  if (e instanceof RgNotFoundError || e instanceof RgVersionIncompatibleError) {
    return withToolError(
      new ToolServiceUnavailableError({
        message: e.message,
        userMessage: e.userMessage,
        ...(e.details !== undefined ? { details: e.details } : {}),
        cause: e,
      }),
      mkToolError({
        toolErrorCode: 'service_unavailable',
        message: 'ripgrep 不可用：grep 需要 rg 可执行文件',
        retryable: false,
        nextAction:
          'Install ripgrep or set SHANHAI_RG_PATH to its binary. Until then use list_dir + read_file, or retrieval_search.',
        suggestedTool: 'retrieval_search',
        details: { code: e.code },
      }),
    );
  }
  if (e instanceof RetrievalInternalError) {
    const details = e.details ?? {};
    if (details['reason'] === 'timeout') {
      return withToolError(
        new ToolTimeoutError({
          message: e.message,
          userMessage: 'grep 检索超时',
          retryable: true,
          details,
          cause: e,
        }),
        mkToolError({
          toolErrorCode: 'timeout',
          message: 'grep 检索超时（默认 30s）',
          retryable: true,
          nextAction:
            'Narrow path / pattern, add a glob filter (e.g. "!**/*.test.ts"), or reduce maxResults.',
          suggestedTool: 'grep',
          details,
        }),
      );
    }
    const stderr = String(details['stderr'] ?? '');
    if (/regex parse error|error parsing regex|unrecognized escape/i.test(stderr)) {
      return withToolError(
        new ToolValidationError({
          message: e.message,
          userMessage: 'pattern 不是合法正则',
          details,
          cause: e,
        }),
        mkToolError({
          toolErrorCode: 'invalid_input',
          message: 'pattern 不是合法正则',
          retryable: true,
          nextAction:
            'Escape regex metacharacters (e.g. `foo\\(`), or set fixedStrings=true for a literal search.',
          suggestedTool: 'grep',
          details,
        }),
      );
    }
    return withToolError(
      new ToolExecutionError({ message: e.message, details, cause: e }),
      mkToolError({
        toolErrorCode: 'execution_failed',
        message: 'ripgrep 执行失败',
        retryable: true,
        nextAction: 'Retry; if it persists, check readability of the target path.',
        details,
      }),
    );
  }
  return withToolError(
    new ToolExecutionError({
      message: e instanceof Error ? e.message : String(e),
      details: { reason: String(e) },
      cause: e,
    }),
    mkToolError({
      toolErrorCode: 'execution_failed',
      message: 'grep 执行失败',
      retryable: true,
      nextAction: 'Retry; if it persists, check permission on the target path.',
    }),
  );
}

export const grepTool: Tool<GrepInput, GrepOutput> = {
  manifest: makeManifest({
    name: 'grep',
    title: 'Grep (ripgrep / builtin fallback)',
    description:
      '按内容搜索：优先用 ripgrep，未安装时自动降级为内置扫描（纯 Node，不需要外部二进制）。支持 pattern / path / glob(可多个、支持 ! 排除) / case-insensitive / fixedStrings / contextLines / offset / maxResults。缺 maxResults 时按 50 截断。',
    whenToUse: '在大量文件中按内容（regex / 字面量）搜索模式',
    whenNotToUse:
      '按文件名用 glob；按符号 / 类型 / 定义用 codeintel_*；按语义召回用 retrieval_search',
    permission: 'read',
    stages: ['explore', 'verify'],
    tags: ['search'],
    concurrencySafe: true,
    cost: { tier: 'low' },
    // §context-grep：大结果（>8KB 或 >200 行）走 artifact，避免只保留前 8K
    //   丢掉中间/尾部命中；artifact 的 summary/preview 会按文件聚合命中。
    externalizesResult: true,
    schema: {
      type: 'object',
      required: ['pattern'],
      additionalProperties: false,
      properties: {
        pattern: grepPatternSchema(),
        path: pathSchema({ description: '搜索根目录（默认 workspaceRoot）' }),
        glob: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          maxItems: 20,
          description:
            '文件 glob 过滤，可传多个：["*.ts", "!**/*.test.ts"]（传给 --glob；! 前缀表示排除）',
        },
        caseInsensitive: { type: 'boolean', description: '忽略大小写（默认 false）' },
        fixedStrings: {
          type: 'boolean',
          description: '按字面量而非正则匹配（搜 `foo(`、`a.b` 等含元字符的串时置 true）',
        },
        contextLines: {
          type: 'number',
          minimum: 0,
          maximum: 10,
          description: '命中行前后附带的上下文行数（默认 0；上下文行带 isContext=true）',
        },
        offset: {
          type: 'number',
          minimum: 0,
          description: '跳过前 N 条命中（分页；截断时按 meta.nextAction 的 offset 继续取）',
        },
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
        input: { pattern: 'verifyCredentials\\(', path: '/repo', glob: ['*.ts'] },
      },
      {
        description: '字面量搜索（含正则元字符）',
        input: { pattern: 'import { useState }', path: '/repo', fixedStrings: true },
      },
      {
        description: '排除测试文件并带 2 行上下文',
        input: {
          pattern: 'TODO',
          path: '/repo',
          glob: ['**/*.ts', '!**/*.test.ts'],
          contextLines: 2,
        },
      },
    ],
    failureRecovery: [
      {
        errorCode: 'E_TOOL_TIMEOUT',
        nextAction: '缩小 path / pattern、加 glob 过滤或降低 maxResults 后重试',
        suggestedTool: 'grep',
      },
    ],
    conflictsWith: ['retrieval_search'],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = unpackRawArgs(input) as Record<string, unknown>;
    if (typeof i['pattern'] !== 'string')
      return err(new ToolValidationError({ message: 'pattern required' }));
    const glob = i['glob'];
    if (glob !== undefined) {
      const okGlob =
        typeof glob === 'string' ||
        (Array.isArray(glob) && glob.every((g) => typeof g === 'string'));
      if (!okGlob)
        return err(new ToolValidationError({ message: 'glob must be string or string[]' }));
    }
    const caseInsensitive = i['caseInsensitive'];
    if (caseInsensitive !== undefined && typeof caseInsensitive !== 'boolean')
      return err(new ToolValidationError({ message: 'caseInsensitive must be boolean' }));
    const fixedStrings = i['fixedStrings'];
    if (fixedStrings !== undefined && typeof fixedStrings !== 'boolean')
      return err(new ToolValidationError({ message: 'fixedStrings must be boolean' }));
    for (const key of ['contextLines', 'offset', 'maxResults'] as const) {
      const v = i[key];
      if (v !== undefined && typeof v !== 'number')
        return err(new ToolValidationError({ message: `${key} must be number` }));
    }
    return ok({
      pattern: i['pattern'],
      ...(i['path'] !== undefined ? { path: i['path'] as string } : {}),
      ...(glob !== undefined ? { glob: glob as string | string[] } : {}),
      ...(caseInsensitive !== undefined ? { caseInsensitive: caseInsensitive as boolean } : {}),
      ...(fixedStrings !== undefined ? { fixedStrings: fixedStrings as boolean } : {}),
      ...(i['contextLines'] !== undefined ? { contextLines: i['contextLines'] as number } : {}),
      ...(i['offset'] !== undefined ? { offset: i['offset'] as number } : {}),
      ...(i['maxResults'] !== undefined ? { maxResults: i['maxResults'] as number } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<GrepOutput>> {
    const base = isAbsolute(input.path ?? ctx.workspaceRoot)
      ? (input.path ?? ctx.workspaceRoot)
      : resolve(ctx.workspaceRoot, input.path ?? '');
    const maxResults = clampInt(input.maxResults, 1, 10_000) ?? 50;
    const offset = clampInt(input.offset, 0, 1_000_000) ?? 0;
    const contextLines = clampInt(input.contextLines, 0, 10) ?? 0;
    const globs = normalizeGlobs(input.glob);

    // 没装 rg / retrieval 未装配时的内置兜底：用纯 Node 扫描，保证 grep 仍然可用
    const runFallback = async (): Promise<Result<GrepOutput>> => {
      if (!existsSync(base)) {
        return err(new ToolExecutionError({ message: `not found: ${base}` }));
      }
      if (!grepFallbackWarned) {
        grepFallbackWarned = true;
        process.stderr.write(
          '[shanhai:grep] ripgrep 不可用，grep 已退化到内置扫描（大仓库明显变慢；安装 rg 或设置 SHANHAI_RG_PATH 可恢复）\n',
        );
      }
      let re: RegExp;
      try {
        const source =
          input.fixedStrings === true ? escapeRegexSource(input.pattern) : input.pattern;
        re = new RegExp(source, input.caseInsensitive === true ? 'i' : '');
      } catch {
        return err(
          withToolError(
            new ToolValidationError({ message: 'pattern 不是合法正则' }),
            mkToolError({
              toolErrorCode: 'invalid_input',
              message: 'pattern 不是合法正则',
              retryable: true,
              nextAction:
                'Escape regex metacharacters (e.g. `foo\\(`), or set fixedStrings=true for a literal search.',
              suggestedTool: 'grep',
            }),
          ),
        );
      }
      const include: RegExp[] = [];
      const exclude: RegExp[] = [];
      for (const g of globs ?? []) {
        if (g.startsWith('!')) {
          const body = g.slice(1).trim();
          if (body !== '') exclude.push(globToRegExp(body));
        } else {
          include.push(globToRegExp(g));
        }
      }
      const out = await runBuiltinGrep({
        base,
        re,
        include,
        exclude,
        contextLines,
        offset,
        maxResults,
      });
      return ok(formatGrepOutput(out.hits, out.hasMore, out.totalMatches, offset));
    };

    const rg: RipgrepSearchService | undefined = ctx.services.retrieval;
    if (!rg) return await runFallback();

    let result: Awaited<ReturnType<RipgrepSearchService['search']>>;
    try {
      result = await rg.search({
        pattern: input.pattern,
        paths: [base],
        ...(globs !== undefined ? { glob: globs } : {}),
        ...(input.caseInsensitive !== undefined ? { caseInsensitive: input.caseInsensitive } : {}),
        ...(input.fixedStrings === true ? { fixedStrings: true } : {}),
        ...(contextLines > 0 ? { contextLines } : {}),
        ...(offset > 0 ? { offset } : {}),
        maxResults,
        timeoutMs: GREP_TIMEOUT_MS,
      });
    } catch (e) {
      // rg 缺失/版本不兼容不阻断搜索：降级到内置扫描
      if (e instanceof RgNotFoundError || e instanceof RgVersionIncompatibleError) {
        return await runFallback();
      }
      return err(mapGrepError(e));
    }

    const totalMatches = result.stats?.complete === true ? result.stats.matchedLines : undefined;
    return ok(formatGrepOutput(result.hits, result.hasMore, totalMatches, offset));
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
            nextAction: '确认路径相对于工作区根是否正确；不要搜索工作区外的目录',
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
      '按 section / offset / limit 取回外部化结果；返回精确行号与 digestOk；永不外部化自身输出。expectSha8 不匹配时仍返回内容（digestOk=false），并给出当前 sha8。',
    whenToUse: '上下文被外部化的 tool_result 需要取回原文时；先 artifact_stat 拿 section 名更准',
    whenNotToUse: '不需要取回原文就别调；只需元数据用 artifact_stat',
    permission: 'read',
    stages: ['explore', 'implement', 'verify', 'review', 'cleanup'],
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
          description: 'artifact id 或短别名（a1 / a2）',
        },
        section: {
          type: 'string',
          description:
            '段落锚点（artifact_stat 的 sections[].name）。只给 section 时读整段；与 offset 同时给时 section 被忽略（offset 按全文行号）',
        },
        offset: {
          type: 'number',
          minimum: 0,
          description: '全文起始行（0-based）。续读时用上次返回的 endLine，不要跳读',
        },
        limit: {
          type: 'number',
          minimum: 1,
          maximum: 2000,
          description:
            '最多取多少行（默认 400）。注意：950 行 ≈ 24k tokens —— 要读全文请改用 whole=true',
        },
        whole: {
          type: 'boolean',
          description:
            '一次读完整个 artifact（按单次 token 预算自动截断，超出时返回 truncatedByBudget + 继续用的 offset）。适合「通读/逐题作答」；只想看某段请用 section',
        },
        expectSha8: {
          type: 'string',
          pattern: '^[0-9a-f]{8}$',
          description: '期望内容摘要；不匹配时报 stale，避免按旧行号读错内容',
        },
      },
    },
    origin: 'builtin',
    examples: [
      {
        description: '按段落名读取（最稳）',
        input: { artifactId: 'a1', section: '套餐对比' },
        outputHint: '返回 startLine/endLine 与 digestOk',
      },
      {
        description: '按行区间取回被外部化的命令输出',
        input: { artifactId: 'a2', offset: 0, limit: 200 },
      },
    ],
    failureRecovery: [
      {
        errorCode: 'E_TOOL_EXECUTION',
        nextAction: 'section 未命中时用返回的 available 列表改锚点，或先 artifact_stat',
        suggestedTool: 'artifact_stat',
      },
    ],
    conflictsWith: ['artifact_stat', 'artifact_list'],
    requiredCapabilities: ['artifacts'],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = unpackRawArgs(input) as Record<string, unknown>;
    if (typeof i['artifactId'] !== 'string')
      return err(new ToolValidationError({ message: 'artifactId required' }));
    if (i['section'] !== undefined && typeof i['section'] !== 'string')
      return err(new ToolValidationError({ message: 'section must be string' }));
    if (i['expectSha8'] !== undefined && typeof i['expectSha8'] !== 'string')
      return err(new ToolValidationError({ message: 'expectSha8 must be string' }));
    if (i['whole'] !== undefined && typeof i['whole'] !== 'boolean')
      return err(new ToolValidationError({ message: 'whole must be boolean' }));
    return ok({
      artifactId: i['artifactId'],
      ...(i['offset'] !== undefined ? { offset: i['offset'] as number } : {}),
      ...(i['limit'] !== undefined ? { limit: i['limit'] as number } : {}),
      ...(i['section'] !== undefined ? { section: i['section'] as string } : {}),
      ...(i['expectSha8'] !== undefined ? { expectSha8: i['expectSha8'] as string } : {}),
      ...(i['whole'] === true ? { whole: true } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<ArtifactReadOutput>> {
    const artifacts = ctx.services.artifacts as ArtifactReadStore | undefined;
    if (!artifacts) return artifactServiceError('artifact_read');
    // 2026-11-18：whole=true → 一次拿满单次预算（32k 字符 ≈ 8k tokens），
    //   超出部分按字符预算截断并给继续 offset。普通调用保持默认 400 行。
    const maxLines =
      input.whole === true ? Number.MAX_SAFE_INTEGER : (input.limit ?? DEFAULT_ARTIFACT_READ_LINES);
    // 2026-11-18（MiniMax 实测）：section + offset 同时给时，store 里 offset 是「相对
    //   section 起点」的 → section 很短（如「第 1 部分」82 行）而 offset=4450 就会越界，
    //   静默返回 1 行 / 0 tokens（实测连读 2 次空洞，白烧两轮）。模型显然把 offset 当
    //   全文行号。这里改为：只有「单独给 section」才按段落锚点读；两者同时给时忽略
    //   section，offset 按全文行号解释（符合直觉），并在结果里说明。
    const sectionOnly = input.section !== undefined && input.offset === undefined;
    const sectionIgnored = input.section !== undefined && input.offset !== undefined;
    try {
      if (typeof artifacts.read === 'function') {
        const r = await artifacts.read(input.artifactId, {
          ...(input.offset !== undefined ? { offset: input.offset } : {}),
          limit: maxLines,
          ...(sectionOnly ? { section: input.section } : {}),
          ...(input.expectSha8 !== undefined ? { expectSha8: input.expectSha8 } : {}),
        }, ctx.sessionId);
        // 空区间保护：越界 offset / 空文件不再静默返回 0 tokens（模型会以为读到了）
        if (r.content.length === 0) {
          return err(
            withToolError(
              new ToolExecutionError({ message: 'empty range' }),
              mkToolError({
                toolErrorCode: 'invalid_input',
                message: `读取范围为空：offset=${input.offset ?? 0}${input.section ? ` section="${input.section}"` : ''} 超出内容（共 ${r.totalLines} 行）`,
                retryable: false,
                nextAction: `改用合法范围：offset 取 0~${Math.max(0, r.totalLines - 1)}（全文行号，0-based）；或只给 section 读整段；或 whole:true 从头读`,
                details: {
                  offset: input.offset ?? 0,
                  section: input.section ?? null,
                  totalLines: r.totalLines,
                },
              }),
            ),
          );
        }
        // whole 模式：按字符预算截断（中文 ≈ 2 字符/token，60k tokens ≈ 120k 字符）
        let content = r.content;
        let endLine = r.endLine;
        let truncatedByBudget = false;
        if (input.whole === true && content.length > MAX_WHOLE_READ_CHARS) {
          const cut = content.lastIndexOf('\n', MAX_WHOLE_READ_CHARS);
          const safeCut = cut > 0 ? cut : MAX_WHOLE_READ_CHARS;
          const droppedLines = content.slice(safeCut).split('\n').length - 1;
          content = content.slice(0, safeCut);
          endLine = Math.max(r.startLine, r.endLine - droppedLines);
          truncatedByBudget = true;
        }
        const hasMore = truncatedByBudget || r.hasMore === true || endLine < r.totalLines;
        // section 场景下 offset 是「相对 section 起点」的；直接用绝对 endLine 会跳行。
        const nextOffset =
          r.section?.startLine != null ? endLine - r.section.startLine + 1 : endLine;
        // 2026-11-18 实测标定（usage_record）：中文约 4 字符/token（68937 字符 → 16674 tokens）。
        //   取 3.5 略偏保守，避免模型低估占用而连续大批量读取。
        const charsPerToken = 3.5;
        const tokensThisCall = Math.ceil(content.length / charsPerToken);
        const linesLeft = Math.max(0, r.totalLines - endLine);
        const remainingRatio = r.totalLines > 0 ? linesLeft / r.totalLines : 0;
        const tokensRemaining =
          remainingRatio > 0
            ? Math.ceil(tokensThisCall * (remainingRatio / Math.max(1e-6, 1 - remainingRatio)))
            : 0;
        const digestWarning = r.digestOk
          ? ''
          : `Digest mismatch: expectSha8 is stale or the artifact changed. Current sha8=${r.actualSha8 ?? 'unknown'}; call artifact_stat to refresh it before relying on line numbers.`;
        const meta = hasMore
          ? truncatedMeta({
              totalItems: r.totalLines,
              returnedItems: endLine - r.startLine + 1,
              nextAction:
                `本次返回 ≈${tokensThisCall} tokens；还有 ${linesLeft} 行（≈${Math.round(tokensRemaining / 1000)}k tokens）。` +
                `Pass offset=${nextOffset}${r.section ? ' with the same section' : ''} to continue. ` +
                `每次调用控制在 ~8k tokens，避免上下文膨胀。` +
                (digestWarning ? ` ${digestWarning}` : ''),
            })
          : digestWarning
            ? { truncated: false, nextAction: digestWarning }
            : emptyMeta();
        return ok({
          content,
          startLine: r.startLine,
          endLine,
          totalLines: r.totalLines,
          digestOk: r.digestOk,
          ...(r.actualSha8 ? { sha8: r.actualSha8 } : {}),
          ...(r.section ? { section: r.section.name } : {}),
          hasMore,
          tokensThisCall,
          ...(hasMore ? { tokensRemaining } : {}),
          ...(truncatedByBudget ? { truncatedByBudget: true } : {}),
          ...(sectionIgnored
            ? {
                note: `忽略 section="${input.section}"：与 offset 同时给时 offset 按全文行号解释（避免 section 内相对越界）。要读整段请只给 section、不传 offset。`,
              }
            : {}),
          meta,
        });
      }
      const content = await artifacts.get(
        input.artifactId,
        input.offset != null ? { offset: input.offset, limit: maxLines } : undefined,
        ctx.sessionId,
      );
      const totalLines = content.split('\n').length;
      return ok({
        content,
        startLine: (input.offset ?? 0) + 1,
        endLine: (input.offset ?? 0) + totalLines,
        totalLines,
        digestOk: true,
        hasMore: false,
        meta: emptyMeta(),
      });
    } catch (e) {
      return err(artifactReadFailure(e, input.artifactId));
    }
  },
};

const DEFAULT_ARTIFACT_READ_LINES = 400;
/**
 * artifact_read 单次字符上限：32k 字符 ≈ 8k tokens（实测中文 ≈4 字符/token）。
 *   标定依据：usage_record 实测 68937 字符 → prompt 涨 16674 tokens；单次 32k 字符时
 *   增量约 +8k tokens，与历史 8KB 截断时代（+2k）同量级且不丢内容。
 *   kernel 侧 clipArtifactReadText 用同一预算，二者取齐避免二次截断。
 */
const MAX_WHOLE_READ_CHARS = 32_000;

interface ArtifactReadStore {
  read?(
    id: string,
    opts?: { offset?: number; limit?: number; section?: string; expectSha8?: string },
    sessionId?: string,
  ): Promise<{
    content: string;
    startLine: number;
    endLine: number;
    totalLines: number;
    digestOk: boolean;
    actualSha8?: string;
    hasMore?: boolean;
    section?: { name: string; startLine?: number; endLine?: number };
  }>;
  get(id: string, range?: { offset: number; limit: number }, sessionId?: string): Promise<string>;
}

interface ArtifactListStore {
  list(sessionId?: string): Promise<ArtifactMetaLike[]> | ArtifactMetaLike[];
  activeIds?(sessionId: string): string[];
}

function artifactServiceError(toolName: string) {
  return err(
    withToolError(
      new ToolExecutionError({ message: 'artifact store not provided' }),
      mkToolError({
        toolErrorCode: 'service_unavailable',
        message: 'artifact store service is not assembled in this runtime',
        retryable: false,
        nextAction:
          'Artifact retrieval is unavailable in this runtime. Re-run the source tool with a smaller range/limit instead of retrying artifact_read.',
        details: { toolName, requiredCapability: 'artifacts' },
      }),
    ),
  );
}

function artifactReadFailure(e: unknown, artifactId: string) {
  const name = e instanceof Error ? e.name : '';
  if (name === 'ArtifactSectionNotFoundError') {
    const available = (e as { available?: string[] }).available ?? [];
    const section = (e as { section?: string }).section ?? '';
    return withToolError(
      new ToolExecutionError({ message: `section not found: ${section}` }),
      mkToolError({
        toolErrorCode: 'invalid_input',
        message: `section "${section}" not found in artifact ${artifactId}`,
        retryable: true,
        nextAction:
          available.length > 0
            ? `Use one of the available sections: ${available.slice(0, 8).join(' / ')}`
            : 'Call artifact_stat to get the section map of this artifact',
        suggestedTool: 'artifact_stat',
        details: { artifactId, section, availableSections: available },
      }),
    );
  }
  if (name === 'ArtifactStaleError') {
    return withToolError(
      new ToolExecutionError({ message: 'artifact content changed (digest mismatch)' }),
      mkToolError({
        toolErrorCode: 'conflict',
        message: 'artifact digest no longer matches expectSha8',
        retryable: true,
        nextAction: 'Call artifact_stat to refresh sha8, then read again',
        suggestedTool: 'artifact_stat',
        details: { artifactId },
      }),
    );
  }
  return withToolError(
    new ToolExecutionError({
      message: name === 'ArtifactNotFoundError' ? `artifact not found: ${artifactId}` : String(e),
    }),
    mkToolError({
      toolErrorCode: name === 'ArtifactNotFoundError' ? 'resource_not_found' : 'execution_failed',
      message: name === 'ArtifactNotFoundError' ? `artifact not found: ${artifactId}` : String(e),
      retryable: false,
      nextAction:
        name === 'ArtifactNotFoundError'
          ? artifactId.includes(':')
            ? `"${artifactId}" looks like a synthetic id (tool:path:line), not an artifact id. Use the artifactId from a truncated tool result, or call artifact_list / artifact_find.`
            : 'Call artifact_list or artifact_find to get a valid id'
          : 'Inspect the artifact id and retry',
      suggestedTool: 'artifact_find',
      details: { artifactId },
    }),
  );
}

export const artifactListTool: Tool<ArtifactListInput, ArtifactListOutput> = {
  manifest: makeManifest({
    name: 'artifact_list',
    title: 'List Artifacts',
    description:
      '列出本会话已外部化的 artifacts，渲染为紧凑清单表（id|path|tok|scope|age|state）；超出上限折叠为 "+N more"。',
    whenToUse: '需要回顾已外部化的内容、找回 id 时',
    whenNotToUse: '尚未产生 artifact 时调它没用；只记得关键词用 artifact_find',
    permission: 'read',
    stages: ['explore', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['artifact'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: { type: 'string', description: '可选；不传则当前会话' },
        query: { type: 'string', description: '在 path/scope/toolName 中做子串过滤' },
        hotLimit: { type: 'number', minimum: 1, maximum: 100, description: '热区条数（默认 20）' },
      },
    },
    origin: 'builtin',
    examples: [
      {
        description: '列出最近的 artifacts（默认 20 条）',
        input: {},
        outputHint: 'table 列依次为 id|path|tok|scope|age|state',
      },
    ],
    conflictsWith: ['artifact_find', 'artifact_stat'],
    requiredCapabilities: ['artifacts'],
  }),
  validate(input) {
    if (input == null) return ok({});
    if (typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = unpackRawArgs(input) as Record<string, unknown>;
    if (i['sessionId'] !== undefined && typeof i['sessionId'] !== 'string')
      return err(new ToolValidationError({ message: 'sessionId must be string' }));
    if (i['query'] !== undefined && typeof i['query'] !== 'string')
      return err(new ToolValidationError({ message: 'query must be string' }));
    if (i['hotLimit'] !== undefined && typeof i['hotLimit'] !== 'number')
      return err(new ToolValidationError({ message: 'hotLimit must be number' }));
    return ok({
      ...(typeof i['sessionId'] === 'string' ? { sessionId: i['sessionId'] } : {}),
      ...(typeof i['query'] === 'string' ? { query: i['query'] } : {}),
      ...(typeof i['hotLimit'] === 'number' ? { hotLimit: i['hotLimit'] } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<ArtifactListOutput>> {
    const artifacts = ctx.services.artifacts as ArtifactListStore | undefined;
    if (!artifacts?.list) return artifactServiceError('artifact_list');
    const sessionId = input.sessionId ?? ctx.sessionId;
    const all = await Promise.resolve(artifacts.list(sessionId));
    const filtered = input.query ? filterArtifactMetas(all, input.query) : all;
    const rendered = renderArtifactTable(filtered, {
      hotLimit: input.hotLimit ?? 20,
      activeIds: artifacts.activeIds?.(sessionId) ?? [],
    });
    return ok({
      artifacts: filtered.map((m) => toArtifactRow(m)),
      table: rendered.table,
      cold: rendered.cold,
      meta: emptyMeta(),
    });
  },
};

function filterArtifactMetas(metas: ArtifactMetaLike[], query: string): ArtifactMetaLike[] {
  const needle = query.toLowerCase();
  return metas.filter((m) =>
    `${m.path} ${m.scope} ${m.toolName} ${m.source}`.toLowerCase().includes(needle),
  );
}

/** 确保目标文件的父目录存在（recursive）；入参是文件路径，不是目录 */
function ensureParentDir(filePath: string): void {
  if (!filePath) return;
  const dir = dirname(filePath);
  if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
}

// ───────────────────────────────────────────────────────────────────────────────
// edit_file —— 唯一主编辑工具：自动读取 + 一处/多处精确替换 + 原子写盘
// ───────────────────────────────────────────────────────────────────────────────

export interface EditOperation {
  oldString: string;
  newString: string;
  replaceAll?: boolean;
}

export interface EditFileInput {
  path: string;
  edits: EditOperation[];
  expectedContentHash?: string;
}

export interface EditFileOutput {
  /** 紧凑 diff（每个 edit 一个 hunk，单侧最多 40 行） */
  diff: string;
  replacements: number;
  contentHash: string;
  meta: ToolOutputMeta;
}

/** 兼容旧名字。 */
export type ReadAndEditInput = EditFileInput;
export type ReadAndEditOutput = EditFileOutput;

export const editFileTool: Tool<EditFileInput, EditFileOutput> = {
  manifest: makeManifest({
    name: 'edit_file',
    title: 'Edit File',
    description:
      '对已有文件做一处或多处精确替换：工具自动读取当前内容，不需要先 read_file；所有 edits 先在内存中校验并应用，全部成功才写盘（原子）。自动兼容 CRLF/LF 并保留原行尾，返回紧凑 diff、替换次数和新的 contentHash。',
    whenToUse:
      '修改已有文件的局部内容（一处或多处）；不确定当前内容时也可直接调用；想减少 read + edit 的 round-trip。',
    whenNotToUse: '新建或整文件重写用 write_file；跨文件/事务性补丁用 apply_patch。',
    permission: 'write',
    stages: ['implement', 'cleanup'],
    tags: ['fs', 'edit'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['path'],
      additionalProperties: false,
      properties: {
        path: pathSchema({ fileOnly: true, description: '目标文件绝对路径' }),
        edits: {
          type: 'array',
          minItems: 1,
          description: '按顺序应用的替换列表；任何一处失败都不会写盘',
          items: {
            type: 'object',
            required: ['oldString', 'newString'],
            additionalProperties: false,
            properties: {
              oldString: {
                type: 'string',
                minLength: 1,
                description: '要被替换的精确文本（区分大小写、空白；建议含上下文）',
              },
              newString: { type: 'string', description: '替换后的精确文本' },
              replaceAll: {
                type: 'boolean',
                description: 'true 替换全部匹配（仅允许 oldString ≥ 3 字符）',
              },
            },
          },
        },
        oldString: {
          type: 'string',
          minLength: 1,
          description: '兼容旧调用：单处替换的旧文本（优先使用 edits[]）',
        },
        newString: { type: 'string', description: '兼容旧调用：单处替换的新文本' },
        replaceAll: { type: 'boolean', description: '兼容旧调用：是否替换全部' },
        expectedContentHash: {
          type: 'string',
          pattern: '^[0-9a-f]{16}$',
          description: '可选：read_file 返回的 contentHash；不匹配则报 conflict',
        },
      },
    },
    origin: 'builtin',
    examples: [
      {
        description: '一处替换（一次调用搞定）',
        input: {
          path: '/repo/src/util.ts',
          edits: [{ oldString: 'function foo() {', newString: 'function fooV2() {' }],
        },
      },
      {
        description: '同一文件多处替换（原子）',
        input: {
          path: '/repo/src/util.ts',
          edits: [
            { oldString: 'const a = 1;', newString: 'const a = 2;' },
            { oldString: 'const b = 3;', newString: 'const b = 4;' },
          ],
        },
      },
    ],
    failureRecovery: [
      {
        errorCode: 'E_TOOL_EXECUTION',
        nextAction:
          '若 oldString 找不到：用更长的 oldString（含上下文），或按 normalizedMatches 提示修正；若 conflict：read_file 刷新 contentHash 后重试',
      },
    ],
    conflictsWith: ['write_file', 'apply_patch'],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = unpackRawArgs(input) as Record<string, unknown>;
    if (typeof i['path'] !== 'string')
      return err(new ToolValidationError({ message: 'path required' }));

    const edits: EditOperation[] = [];
    if (i['edits'] !== undefined) {
      if (!Array.isArray(i['edits']) || i['edits'].length === 0)
        return err(new ToolValidationError({ message: 'edits must be a non-empty array' }));
      for (const raw of i['edits']) {
        if (!raw || typeof raw !== 'object')
          return err(new ToolValidationError({ message: 'each edit must be an object' }));
        const e = raw as Record<string, unknown>;
        if (typeof e['oldString'] !== 'string' || e['oldString'].length === 0)
          return err(new ToolValidationError({ message: 'edits[].oldString required' }));
        if (typeof e['newString'] !== 'string')
          return err(new ToolValidationError({ message: 'edits[].newString required' }));
        edits.push({
          oldString: e['oldString'],
          newString: e['newString'],
          ...(typeof e['replaceAll'] === 'boolean' ? { replaceAll: e['replaceAll'] } : {}),
        });
      }
    } else if (typeof i['oldString'] === 'string' && typeof i['newString'] === 'string') {
      edits.push({
        oldString: i['oldString'],
        newString: i['newString'],
        ...(typeof i['replaceAll'] === 'boolean' ? { replaceAll: i['replaceAll'] } : {}),
      });
    } else {
      return err(new ToolValidationError({ message: 'edits[] or oldString/newString required' }));
    }

    const hash = normalizeExpectedContentHash(i);
    if (!hash.ok) return err(new ToolValidationError({ message: hash.message }));
    return ok({
      path: i['path'],
      edits,
      ...(hash.value ? { expectedContentHash: hash.value } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<EditFileOutput>> {
    const abs = isAbsolute(input.path) ? input.path : resolve(ctx.workspaceRoot, input.path);
    if (!existsSync(abs)) {
      // 2026-11-18：同 read_file —— 附件名误传时引导回 artifact（附件正文不可编辑，
      //   但至少提示它存在于 artifact 存储，避免模型转去全盘搜文件）。
      const attachment = await findAttachmentNameHint(ctx, input.path);
      if (attachment !== null) {
        return err(
          withToolError(
            new ToolExecutionError({ message: `not found: ${abs}` }),
            mkToolError({
              toolErrorCode: 'resource_not_found',
              message: `file not found: ${abs} —— 但「${attachment.name}」是用户附件（只存于 artifact 存储，不在文件系统）`,
              retryable: false,
              nextAction: `用户附件正文不可直接编辑。读正文：artifact_read {"artifactId":"${attachment.artifactId}","offset":0,"limit":400}；如需修改请让用户把文件放进工作区`,
              suggestedTool: 'artifact_read',
              details: { path: abs, attachmentArtifactId: attachment.artifactId },
            }),
          ),
        );
      }
      return err(
        withToolError(
          new ToolExecutionError({ message: `not found: ${abs}` }),
          mkToolError({
            toolErrorCode: 'resource_not_found',
            message: `file not found: ${abs}`,
            retryable: false,
            nextAction: '确认路径相对于工作区根是否正确；不要搜索工作区外的目录',
            suggestedTool: 'list_dir',
            details: { path: abs },
          }),
        ),
      );
    }
    const originalRaw = readFileSync(abs, 'utf-8');
    const onDiskHash = shortHash(originalRaw);
    const recorded = getReadHash(ctx.sessionId, abs);
    // 自动读取并不意味着放弃冲突检测：若本会话读过后文件又被外部改动，仍然拒绝。
    if (input.expectedContentHash !== undefined && input.expectedContentHash !== onDiskHash) {
      return conflictError(abs, input.expectedContentHash, onDiskHash, 'expectedContentHash');
    }
    if (recorded !== undefined && recorded !== onDiskHash) {
      return conflictError(abs, recorded, onDiskHash, 'readTracker');
    }

    const applied = applyEditsToText(
      toLf(originalRaw),
      input.edits.map((e) => ({
        oldString: e.oldString,
        newString: e.newString,
        replaceAll: e.replaceAll === true,
      })),
    );
    if (!applied.ok) return editError(abs, applied, originalRaw);

    const resultRaw = restoreEol(applied.text, detectEol(originalRaw));
    writeFileSync(abs, resultRaw, 'utf-8');
    const newHash = shortHash(resultRaw);
    markRead(ctx.sessionId, abs, newHash, { fromWrite: true, runId: ctx.runId });
    return ok({
      diff: renderEditHunks(applied.hunks),
      replacements: applied.replacements,
      contentHash: newHash,
      meta: emptyMeta(),
    });
  },
};

/** 兼容旧名字。 */
export const readAndEditTool = editFileTool;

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
