// SPEC §9.3.7 V4A 补丁格式（ADR-0003）
//   Patch      = BeginNL , FileOp+ , EndNL ;
//   BeginNL    = "*** Begin Patch" , NL ;
//   EndNL      = "*** End Patch" , NL? ;
//   FileOp     = AddFile | UpdateFile | DeleteFile ;
//   AddFile    = "*** Add File: " , Path , NL , PlusLine+ ;
//   DeleteFile = "*** Delete File: " , Path , NL ;
//   UpdateFile = "*** Update File: " , Path , NL , MoveTo? , Hunk+ ;
//   MoveTo     = "*** Move to: " , Path , NL ;
//   Hunk       = "@@" , IgnoredText? , NL , HunkLine+ ;
//   HunkLine   = ContextLine | RemoveLine | AddLine ;
//   ContextLine= " " , Text , NL ;
//   RemoveLine = "-" , Text , NL ;
//   AddLine    = "+" , Text , NL ;
//   PlusLine    = "+" , Text , NL ;
//
// 16 个 PatchErrorCode（见 §9.3.7）：
//   malformed_patch | unbalanced_delimiter | unknown_directive | empty_patch |
//   invalid_path | path_denied | add_target_exists | update_target_missing |
//   delete_target_missing | not_read_yet | context_not_found | context_ambiguous |
//   binary_target | move_target_exists | duplicate_file_op | apply_failed

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  err,
  ok,
  type Result,
  type Tool,
  ToolExecutionError,
  ToolValidationError,
  unpackRawArgs,
} from '@shanhai/contracts';
import { sha256Hex } from '@shanhai/contracts/utils/sha256';
import { emptyMeta, makeManifest, mkToolError, withToolError } from './manifest.ts';

export type PatchErrorCode =
  | 'malformed_patch'
  | 'unbalanced_delimiter'
  | 'unknown_directive'
  | 'empty_patch'
  | 'invalid_path'
  | 'path_denied'
  | 'add_target_exists'
  | 'update_target_missing'
  | 'delete_target_missing'
  | 'not_read_yet'
  | 'context_not_found'
  | 'context_ambiguous'
  | 'binary_target'
  | 'move_target_exists'
  | 'duplicate_file_op'
  | 'apply_failed';

export interface PatchFileChange {
  path: string;
  changeType: 'added' | 'modified' | 'deleted' | 'renamed';
  previousPath?: string;
  hunks: number;
  additions: number;
  deletions: number;
}

export interface PatchFailure {
  code: PatchErrorCode;
  filePath: string | null;
  hunkIndex: number | null;
  message: string;
  candidates?: Array<{ line: number; snippet: string; similarity: number }>;
  hint: string;
}

export interface ApplyPatchInput {
  /** 可选；缺省时使用 ToolExecutionContext.workspaceRoot。 */
  workspaceRoot?: string;
  patch: string;
  dryRun?: boolean;
  readFiles?: string[];
  /**
   * 可选：按相对路径给出 read_file 返回的 contentHash。
   * 用于检测 read → patch 间外部修改——若磁盘 hash 与提供的 hash 不匹配，
   * 视作 conflict 拒绝 apply。
   * 缺省时只走 readFilesSet 校验（read_files 数组本身是「已读过」证据）。
   */
  expectedContentHashes?: Record<string, string>;
}

export interface ApplyPatchOutput {
  applied: PatchFileChange[];
  totals: {
    files: number;
    additions: number;
    deletions: number;
    renames: number;
    creates: number;
    deletes: number;
  };
  failures: PatchFailure[];
  checkpointId: string | null;
  meta: import('@shanhai/contracts').ToolOutputMeta;
}

interface AddOp {
  kind: 'add';
  path: string;
  lines: string[];
}

interface DeleteOp {
  kind: 'delete';
  path: string;
}

interface UpdateOp {
  kind: 'update';
  path: string;
  moveTo?: string;
  hunks: Hunk[];
}

interface Hunk {
  oldLines: string[];
  newLines: string[];
}

type FileOp = AddOp | DeleteOp | UpdateOp;

// 解析游标：body 为 *** Begin/End Patch 之间的行，i 为当前读取位置。
interface ParseState {
  body: string[];
  i: number;
  ops: FileOp[];
  failures: PatchFailure[];
  seenPaths: Set<string>;
}

interface MoveToResult {
  valid: boolean;
  moveTo?: string;
}

export function parsePatch(patch: string): { ops: FileOp[]; failures: PatchFailure[] } {
  const failures: PatchFailure[] = [];
  if (typeof patch !== 'string') {
    failures.push(mkFailure('malformed_patch', null, null, 'patch is not a string'));
    return { ops: [], failures };
  }
  const body = extractPatchBody(patch, failures);
  if (body === null) return { ops: [], failures };
  const state: ParseState = { body, i: 0, ops: [], failures, seenPaths: new Set<string>() };
  while (state.i < state.body.length) parseFileOp(state);
  return { ops: state.ops, failures };
}

// 校验 *** Begin Patch / *** End Patch 定界并取出补丁体；失败时写入 failures 并返回 null。
function extractPatchBody(patch: string, failures: PatchFailure[]): string[] | null {
  const lines = patch.replace(/\r\n/g, '\n').split('\n');
  if (lines.length === 0 || lines[0] !== '*** Begin Patch') {
    failures.push(mkFailure('unbalanced_delimiter', null, null, 'missing *** Begin Patch'));
    return null;
  }
  const endIdx = lines.findIndex((l, i) => i > 0 && l === '*** End Patch');
  if (endIdx < 0) {
    failures.push(mkFailure('unbalanced_delimiter', null, null, 'missing *** End Patch'));
    return null;
  }
  const body = lines.slice(1, endIdx);
  if (body.length === 0) {
    failures.push(mkFailure('empty_patch', null, null, 'no FileOp'));
    return null;
  }
  return body;
}

// 单行分派：空行跳过，*** 前缀进入对应 FileOp 解析，其余行记为 malformed。
function parseFileOp(state: ParseState): void {
  const line = state.body[state.i] ?? '';
  if (line === '') {
    state.i += 1;
    return;
  }
  if (!line.startsWith('*** ')) {
    state.failures.push(
      mkFailure('malformed_patch', null, null, `unexpected line: ${line.slice(0, 40)}`),
    );
    state.i += 1;
    return;
  }
  if (line.startsWith('*** Add File: ')) {
    parseAddFileOp(state, line);
    return;
  }
  if (line.startsWith('*** Delete File: ')) {
    parseDeleteFileOp(state, line);
    return;
  }
  if (line.startsWith('*** Update File: ')) {
    parseUpdateFileOp(state, line);
    return;
  }
  state.failures.push(mkFailure('unknown_directive', null, null, line));
  state.i += 1;
}

// 路径合法性 + 同一补丁内路径去重；失败时写入 failure 并推进游标。
function claimPath(state: ParseState, path: string, kind: 'Add' | 'Delete' | 'Update'): boolean {
  if (!isValidPath(path)) {
    state.failures.push(mkFailure('invalid_path', path, null, `invalid ${kind} path`));
    state.i += 1;
    return false;
  }
  if (state.seenPaths.has(path)) {
    state.failures.push(mkFailure('duplicate_file_op', path, null, 'duplicate FileOp'));
    state.i += 1;
    return false;
  }
  state.seenPaths.add(path);
  return true;
}

function parseAddFileOp(state: ParseState, line: string): void {
  const path = line.slice('*** Add File: '.length).trim();
  if (!claimPath(state, path, 'Add')) return;
  state.i += 1;
  const lines: string[] = [];
  while (state.i < state.body.length && !(state.body[state.i] ?? '').startsWith('*** ')) {
    const ln = state.body[state.i] ?? '';
    if (ln === '') {
      state.i += 1;
      continue;
    }
    if (ln.startsWith('+')) lines.push(ln.slice(1));
    else if (ln === ' ') lines.push('');
    else {
      state.failures.push(
        mkFailure(
          'malformed_patch',
          path,
          null,
          `expected + at line ${state.i}: ${ln.slice(0, 40)}`,
        ),
      );
      break;
    }
    state.i += 1;
  }
  state.ops.push({ kind: 'add', path, lines });
}

function parseDeleteFileOp(state: ParseState, line: string): void {
  const path = line.slice('*** Delete File: '.length).trim();
  if (!claimPath(state, path, 'Delete')) return;
  state.ops.push({ kind: 'delete', path });
  state.i += 1;
}

function parseUpdateFileOp(state: ParseState, line: string): void {
  const path = line.slice('*** Update File: '.length).trim();
  if (!claimPath(state, path, 'Update')) return;
  state.i += 1;
  const move = parseMoveTo(state);
  if (!move.valid) return;
  const hunks = parseHunks(state, path);
  if (hunks === null) return;
  state.ops.push({ kind: 'update', path, ...(move.moveTo ? { moveTo: move.moveTo } : {}), hunks });
}

// *** Move to: 是 Update File 的可选后继指令；路径非法时整个 FileOp 作废。
function parseMoveTo(state: ParseState): MoveToResult {
  const line = state.body[state.i] ?? '';
  if (!line.startsWith('*** Move to: ')) return { valid: true };
  const moveTo = line.slice('*** Move to: '.length).trim();
  if (!isValidPath(moveTo)) {
    state.failures.push(mkFailure('invalid_path', moveTo, null, 'invalid Move to path'));
    state.i += 1;
    return { valid: false };
  }
  state.i += 1;
  return { valid: true, moveTo };
}

// 连续的 @@ 块；任一块 malformed 则返回 null，让上层放弃整个 Update File。
function parseHunks(state: ParseState, path: string): Hunk[] | null {
  const hunks: Hunk[] = [];
  while (state.i < state.body.length && (state.body[state.i] ?? '').startsWith('@@')) {
    state.i += 1;
    const hunk = parseHunkBody(state, path, hunks.length);
    if (hunk === null) return null;
    if (hunk.oldLines.length === 0 && hunk.newLines.length === 0) {
      state.failures.push(mkFailure('malformed_patch', path, hunks.length, 'empty hunk'));
    }
    hunks.push(hunk);
  }
  return hunks;
}

// ' ' 上下文同时进 old/new，'-' 只进 old，'+' 只进 new；其它行首字符为 malformed。
function parseHunkBody(state: ParseState, path: string, hunkIndex: number): Hunk | null {
  const oldLines: string[] = [];
  const newLines: string[] = [];
  while (
    state.i < state.body.length &&
    !(state.body[state.i] ?? '').startsWith('@@') &&
    !(state.body[state.i] ?? '').startsWith('*** ')
  ) {
    const ln = state.body[state.i] ?? '';
    if (ln === '') {
      state.i += 1;
      continue;
    }
    const marker = ln[0];
    const text = ln.slice(1);
    if (marker === ' ') {
      oldLines.push(text);
      newLines.push(text);
    } else if (marker === '-') {
      oldLines.push(text);
    } else if (marker === '+') {
      newLines.push(text);
    } else {
      state.failures.push(
        mkFailure('malformed_patch', path, hunkIndex, `invalid hunk line: ${ln.slice(0, 40)}`),
      );
      return null;
    }
    state.i += 1;
  }
  return { oldLines, newLines };
}

function isValidPath(p: string): boolean {
  if (!p || p.length === 0) return false;
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return false;
  if (p.split('/').some((seg) => seg === '..' || seg === '')) return false;
  return true;
}

function mkFailure(
  code: PatchErrorCode,
  filePath: string | null,
  hunkIndex: number | null,
  message: string,
  hint?: string,
): PatchFailure {
  return { code, filePath, hunkIndex, message, hint: hint ?? defaultHint(code) };
}

function defaultHint(code: PatchErrorCode): string {
  switch (code) {
    case 'malformed_patch':
      return '检查补丁体行首字符（必须是 空格/-/+/@@/***）。';
    case 'unbalanced_delimiter':
      return '确保有 *** Begin Patch 与 *** End Patch 恰好各一行。';
    case 'unknown_directive':
      return '仅支持 Add File / Delete File / Update File / Move to 四种指令。';
    case 'empty_patch':
      return '至少包含一个 FileOp。';
    case 'invalid_path':
      return '路径必须相对 workspaceRoot，禁止绝对路径与 .. 分量。';
    case 'path_denied':
      return '路径在工作区外或为系统保护目录。';
    case 'add_target_exists':
      return 'Add File 时目标文件已存在，请改用 Update File。';
    case 'update_target_missing':
      return 'Update File 时目标文件不存在。';
    case 'delete_target_missing':
      return 'Delete File 时目标文件不存在。';
    case 'not_read_yet':
      return 'Update / Delete 前必须先用 read_file 读取。';
    case 'context_not_found':
      return 'hunk 上下文在原文件中未找到，请扩大上下文或重读文件。';
    case 'context_ambiguous':
      return 'hunk 上下文在原文件中匹配多处，请扩大上下文缩窄范围。';
    case 'binary_target':
      return '目标为二进制文件，不支持 V4A 补丁。';
    case 'move_target_exists':
      return 'Move to 目标路径已被占用。';
    case 'duplicate_file_op':
      return '同一文件在一个补丁中出现多次。';
    case 'apply_failed':
      return '写入阶段失败（磁盘/权限）。';
  }
}

interface OpResult {
  ok: boolean;
  change?: PatchFileChange;
  failure?: PatchFailure;
}

interface ApplyContext {
  workspaceRoot: string;
  dryRun: boolean;
  readFiles: Set<string>;
  /** 按 op.path 给出 read_file 时的 contentHash；detect 冲突。 */
  expectedContentHashes?: Map<string, string>;
}

export function applyPatch(
  parsed: ReturnType<typeof parsePatch>,
  input: ApplyContext,
): {
  applied: PatchFileChange[];
  failures: PatchFailure[];
  /** 真实发生的外部冲突清单（与 failures 不重叠；供 caller 一次性反馈给模型） */
  conflicts: Array<{ path: string; expected: string; onDisk: string }>;
} {
  const applied: PatchFileChange[] = [];
  const failures = [...parsed.failures];
  const conflicts: Array<{ path: string; expected: string; onDisk: string }> = [];

  for (const op of parsed.ops) {
    const r = applyOp(op, input, failures);
    if (r.change) applied.push(r.change);
    if (r.failure) failures.push(r.failure);
    if (r.conflict) conflicts.push(r.conflict);
  }

  return { applied, failures, conflicts };
}

function applyOp(
  op: FileOp,
  input: ApplyContext,
  failures: PatchFailure[],
): OpResult & { conflict?: { path: string; expected: string; onDisk: string } } {
  // Update + Move to 时：op.path 才是要读取/校验的源文件，moveTo 只是写入目标
  const absPath = resolve(input.workspaceRoot, op.path);
  const destPath =
    op.kind === 'update' && op.moveTo ? resolve(input.workspaceRoot, op.moveTo) : absPath;

  // §19 M5-?：hash 冲突早于 not_read_yet 抛出，避免后续错误误导
  const conflict = detectHashConflict(op, absPath, input);
  if (conflict) {
    failures.push(
      mkFailure(
        'context_not_found',
        op.path,
        null,
        `content hash mismatch (expected=${conflict.expected}, on-disk=${conflict.onDisk}); file changed since read`,
      ),
    );
    return { ok: false, conflict };
  }

  if (op.kind === 'add') return applyAddOp(op, absPath, input);
  if (op.kind === 'delete') return applyDeleteOp(op, absPath, input);
  if (op.kind === 'update') return applyUpdateOp(op, absPath, destPath, input, failures);
  return { ok: false, failure: mkFailure('malformed_patch', null, null, 'unknown op kind') };
}

/** 检查 expectedContentHashes 中是否有当前 op.path 的 hash；若有但不匹配磁盘 hash，返 conflict。 */
function detectHashConflict(
  op: FileOp,
  absPath: string,
  input: ApplyContext,
): { path: string; expected: string; onDisk: string } | null {
  if (!input.expectedContentHashes) return null;
  // 仅 update / delete 需要磁盘当前内容做对比；add 不存在磁盘文件，无冲突
  if (op.kind === 'add') return null;
  const expected = input.expectedContentHashes.get(op.path);
  if (!expected) return null;
  if (!existsSync(absPath)) return null;
  const buf = readFileSync(absPath, 'utf-8');
  const onDisk = sha256Hex(buf).slice(0, 16);
  if (onDisk !== expected) return { path: op.path, expected, onDisk };
  return null;
}

function applyAddOp(op: AddOp, absPath: string, input: ApplyContext): OpResult {
  if (existsSync(absPath)) {
    return {
      ok: false,
      failure: mkFailure('add_target_exists', op.path, null, `target exists: ${absPath}`),
    };
  }
  if (!input.dryRun) {
    try {
      mkdirSync(dirname(absPath), { recursive: true });
      writeFileSync(absPath, op.lines.join('\n') + (op.lines.length > 0 ? '\n' : ''), 'utf-8');
    } catch (e) {
      return {
        ok: false,
        failure: mkFailure('apply_failed', op.path, null, (e as Error).message),
      };
    }
  }
  return {
    ok: true,
    change: {
      path: op.path,
      changeType: 'added',
      hunks: 0,
      additions: op.lines.length,
      deletions: 0,
    },
  };
}

function applyDeleteOp(op: DeleteOp, absPath: string, input: ApplyContext): OpResult {
  if (!existsSync(absPath)) {
    return {
      ok: false,
      failure: mkFailure('delete_target_missing', op.path, null, `target missing: ${absPath}`),
    };
  }
  if (!input.readFiles.has(absPath)) {
    return {
      ok: false,
      failure: mkFailure('not_read_yet', op.path, null, 'must read_file first'),
    };
  }
  if (!input.dryRun) {
    try {
      writeFileSync(absPath, '', 'utf-8');
    } catch (e) {
      return {
        ok: false,
        failure: mkFailure('apply_failed', op.path, null, (e as Error).message),
      };
    }
  }
  return {
    ok: true,
    change: { path: op.path, changeType: 'deleted', hunks: 0, additions: 0, deletions: 0 },
  };
}

function applyUpdateOp(
  op: UpdateOp,
  absPath: string,
  destPath: string,
  input: ApplyContext,
  failures: PatchFailure[],
): OpResult {
  const blocked = checkUpdatePreconditions(op, absPath, destPath, input);
  if (blocked !== null) return blocked;

  const buf = readFileSync(absPath, 'utf-8');
  if (buf.includes('\u0000')) {
    return { ok: false, failure: mkFailure('binary_target', op.path, null, 'binary file') };
  }
  // 行尾保留：CRLF 文件按 \r?\n 拆行（hunk 文本本身不含行尾），回写时沿用原文件的 EOL
  const eol = buf.includes('\r\n') ? '\r\n' : '\n';
  const result = applyHunks(buf.split(/\r?\n/), op.hunks, op.path, failures);
  if (!result.ok || !result.lines) {
    return {
      ok: false,
      failure: result.failure ?? mkFailure('apply_failed', op.path, null, 'hunks failed'),
    };
  }
  if (!input.dryRun) {
    const message = writeUpdatedContent(absPath, destPath, result.lines.join(eol));
    if (message !== null) {
      return { ok: false, failure: mkFailure('apply_failed', op.path, null, message) };
    }
  }
  return { ok: true, change: buildUpdateChange(op) };
}

function checkUpdatePreconditions(
  op: UpdateOp,
  absPath: string,
  destPath: string,
  input: ApplyContext,
): OpResult | null {
  if (!existsSync(absPath)) {
    return {
      ok: false,
      failure: mkFailure('update_target_missing', op.path, null, 'target missing'),
    };
  }
  if (!input.readFiles.has(absPath)) {
    return {
      ok: false,
      failure: mkFailure('not_read_yet', op.path, null, 'must read_file first'),
    };
  }
  if (op.moveTo && destPath !== absPath && existsSync(destPath)) {
    return {
      ok: false,
      failure: mkFailure('move_target_exists', op.moveTo, null, 'move target exists'),
    };
  }
  return null;
}

// 落盘：destPath 与 absPath 不同即视为重命名（写新文件 + 删旧文件）。
// 返回 null 表示成功，否则返回底层错误信息。
function writeUpdatedContent(absPath: string, destPath: string, content: string): string | null {
  try {
    if (destPath !== absPath) {
      mkdirSync(dirname(destPath), { recursive: true });
      writeFileSync(destPath, content, 'utf-8');
      unlinkSync(absPath);
    } else {
      writeFileSync(absPath, content, 'utf-8');
    }
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

function buildUpdateChange(op: UpdateOp): PatchFileChange {
  let adds = 0;
  let dels = 0;
  for (const h of op.hunks) {
    adds += h.newLines.length;
    dels += h.oldLines.length;
  }
  return {
    path: op.moveTo ?? op.path,
    changeType: op.moveTo ? 'renamed' : 'modified',
    ...(op.moveTo ? { previousPath: op.path } : {}),
    hunks: op.hunks.length,
    additions: adds,
    deletions: dels,
  };
}

function applyHunks(
  original: string[],
  hunks: Hunk[],
  filePath: string,
  _failures: PatchFailure[],
): { ok: boolean; lines?: string[]; failure?: PatchFailure } {
  let cursor = 0;
  const out: string[] = [];
  for (let hi = 0; hi < hunks.length; hi += 1) {
    const h = hunks[hi];
    if (!h) continue;
    const ctxStart = findHunkContext(original, cursor, h.oldLines);
    if (ctxStart === -2) {
      return {
        ok: false,
        failure: mkFailure(
          'context_ambiguous',
          filePath,
          hi,
          'hunk context matches multiple times',
        ),
      };
    }
    if (ctxStart < 0) {
      const candidates = suggestHunk(original, h.oldLines, cursor);
      return {
        ok: false,
        failure: {
          ...mkFailure('context_not_found', filePath, hi, 'context not found'),
          candidates,
        },
      };
    }
    while (cursor < ctxStart) {
      out.push(original[cursor] ?? '');
      cursor += 1;
    }
    for (const ln of h.newLines) out.push(ln);
    cursor += h.oldLines.length;
  }
  while (cursor < original.length) {
    out.push(original[cursor] ?? '');
    cursor += 1;
  }
  return { ok: true, lines: out };
}

function findHunkContext(lines: string[], from: number, ctx: string[]): number {
  if (ctx.length === 0) return from;
  let firstHit = -1;
  let count = 0;
  for (let i = from; i <= lines.length - ctx.length; i += 1) {
    if (!matchesContextAt(lines, i, ctx)) continue;
    if (firstHit === -1) firstHit = i;
    count += 1;
    if (count > 1) return -2;
  }
  return firstHit;
}

function matchesContextAt(lines: string[], start: number, ctx: string[]): boolean {
  for (let j = 0; j < ctx.length; j += 1) {
    if ((lines[start + j] ?? '') !== ctx[j]) return false;
  }
  return true;
}

function suggestHunk(
  lines: string[],
  ctx: string[],
  from: number,
): Array<{ line: number; snippet: string; similarity: number }> {
  const out: Array<{ line: number; snippet: string; similarity: number }> = [];
  const target = ctx.slice(0, 3).join('\n');
  for (let i = from; i < lines.length; i += 1) {
    const window = lines.slice(i, i + 3).join('\n');
    const sim = simpleSimilarity(window, target);
    if (sim > 0.4) {
      out.push({ line: i + 1, snippet: lines[i] ?? '', similarity: sim });
      if (out.length >= 5) break;
    }
  }
  return out;
}

function simpleSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const la = new Set(a.split(/\s+/));
  const lb = new Set(b.split(/\s+/));
  let inter = 0;
  for (const x of la) if (lb.has(x)) inter += 1;
  return inter / Math.max(1, la.size + lb.size - inter);
}

export async function applyPatchTool(
  _input: ApplyPatchInput,
  _ctx: unknown,
): Promise<Result<ApplyPatchOutput>> {
  return err(
    new ToolValidationError({
      message: 'applyPatchTool moved to kernel orchestrator pipeline; not a top-level tool',
    }),
  );
}

export const applyPatchTopTool: Tool<ApplyPatchInput, ApplyPatchOutput> = {
  manifest: makeManifest({
    name: 'apply_patch',
    title: 'Apply V4A Patch',
    description:
      'V4A 格式多文件事务补丁（ADR-0003）。Update / Delete 操作前必须先 read_file；可选 expectedContentHashes 做冲突检测。workspaceRoot 缺省时使用当前会话工作区。',
    whenToUse: '跨文件或需要事务性提交的 V4A 补丁时（替代 edit_file 的多文件场景）',
    whenNotToUse: '单文件局部改动用 edit_file；整文件重写用 write_file',
    permission: 'write',
    stages: ['implement', 'cleanup'],
    tags: ['patch', 'edit'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['patch'],
      properties: {
        workspaceRoot: {
          type: 'string',
          description: '可选：工作区根目录（绝对路径）；缺省使用 ctx.workspaceRoot',
        },
        patch: {
          type: 'string',
          description:
            'V4A 格式多文件补丁（BeginNL ... EndNL）。解析失败会抛 malformed_patch / unresolved_entry。',
        },
        dryRun: { type: 'boolean', description: '只解析与校验，不落盘' },
        readFiles: {
          type: 'array',
          items: { type: 'string' },
          description: '已通过 read_file 读过的相对路径列表（用作 precondition）',
        },
        expectedContentHashes: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description:
            '可选：相对路径 → read_file 返回的 contentHash。提供后，对应 update/delete 会校验磁盘 hash，不匹配则报 conflict。',
        },
      },
    },
    origin: 'builtin',
    examples: [
      {
        description: '一次提交 2 个文件改动（V4A）',
        input: {
          workspaceRoot: '/repo',
          patch: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** End Patch',
        },
      },
    ],
    failureRecovery: [
      {
        errorCode: 'E_PATCH_INVALID',
        nextAction: '根据 failures[].candidates 修正 hunk；缺失的 read_files 走 read_file',
      },
    ],
    conflictsWith: ['write_file', 'edit_file'],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = unpackRawArgs(input) as Record<string, unknown>;
    if (typeof i['patch'] !== 'string')
      return err(new ToolValidationError({ message: 'patch required' }));
    if (i['workspaceRoot'] !== undefined && typeof i['workspaceRoot'] !== 'string')
      return err(new ToolValidationError({ message: 'workspaceRoot must be a string' }));
    let expectedContentHashes: Record<string, string> | undefined;
    const rawHashes = i['expectedContentHashes'];
    if (rawHashes && typeof rawHashes === 'object' && !Array.isArray(rawHashes)) {
      expectedContentHashes = {};
      for (const [k, v] of Object.entries(rawHashes)) {
        if (typeof v === 'string') expectedContentHashes[k] = v;
      }
      if (Object.keys(expectedContentHashes).length === 0) expectedContentHashes = undefined;
    }
    return ok({
      ...(typeof i['workspaceRoot'] === 'string' ? { workspaceRoot: i['workspaceRoot'] } : {}),
      patch: i['patch'],
      ...(i['dryRun'] !== undefined ? { dryRun: i['dryRun'] as boolean } : {}),
      ...(i['readFiles'] !== undefined ? { readFiles: i['readFiles'] as string[] } : {}),
      ...(expectedContentHashes ? { expectedContentHashes } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<ApplyPatchOutput>> {
    const workspaceRoot = input.workspaceRoot ?? ctx.workspaceRoot;
    const parsed = parsePatch(input.patch);
    const readSet = new Set((input.readFiles ?? []).map((p) => resolve(workspaceRoot, p)));
    const expectedContentHashes =
      input.expectedContentHashes !== undefined
        ? new Map(Object.entries(input.expectedContentHashes))
        : undefined;
    const r = applyPatch(parsed, {
      workspaceRoot,
      dryRun: !!input.dryRun,
      readFiles: readSet,
      ...(expectedContentHashes ? { expectedContentHashes } : {}),
    });
    const totals = r.applied.reduce(
      (acc, c) => ({
        files: acc.files + 1,
        additions: acc.additions + c.additions,
        deletions: acc.deletions + c.deletions,
        renames: acc.renames + (c.changeType === 'renamed' ? 1 : 0),
        creates: acc.creates + (c.changeType === 'added' ? 1 : 0),
        deletes: acc.deletes + (c.changeType === 'deleted' ? 1 : 0),
      }),
      { files: 0, additions: 0, deletions: 0, renames: 0, creates: 0, deletes: 0 },
    );
    // §19 M5-?：当出现 hash 冲突（外部改动）时，把 fail-fast 信号提为顶层 error；
    //   模型可立即重 read_file 再来。
    if (r.conflicts.length > 0 && r.applied.length === 0) {
      const first = r.conflicts[0];
      if (first) {
        return err(
          withToolError(
            new ToolExecutionError({
              message: `apply_patch aborted: file ${first.path} changed since read (expected=${first.expected}, on-disk=${first.onDisk})`,
            }),
            mkToolError({
              toolErrorCode: 'conflict',
              message: `apply_patch aborted due to content hash mismatch on ${first.path}`,
              retryable: false,
              nextAction:
                'Call read_file on the conflicting path to refresh contentHash, then retry apply_patch',
              suggestedTool: 'read_file',
              details: { conflicts: r.conflicts },
            }),
          ),
        );
      }
    }
    return ok({
      applied: r.applied,
      totals,
      failures: r.failures,
      checkpointId: `ckp_${sha256Hex(JSON.stringify(parsed.ops)).slice(0, 12)}`,
      meta: emptyMeta(),
    });
  },
};

void ({} as never);
void ToolExecutionError;
