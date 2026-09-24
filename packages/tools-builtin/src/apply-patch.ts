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

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  err,
  ok,
  type Result,
  sha256Hex,
  type Tool,
  ToolExecutionError,
  ToolValidationError,
} from '@shanhai/contracts';
import { makeManifest } from './manifest.ts';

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
  workspaceRoot: string;
  patch: string;
  dryRun?: boolean;
  readFiles?: string[];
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

export function parsePatch(patch: string): { ops: FileOp[]; failures: PatchFailure[] } {
  const failures: PatchFailure[] = [];
  if (typeof patch !== 'string') {
    failures.push(mkFailure('malformed_patch', null, null, 'patch is not a string'));
    return { ops: [], failures };
  }
  const normalized = patch.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length === 0 || lines[0] !== '*** Begin Patch') {
    failures.push(mkFailure('unbalanced_delimiter', null, null, 'missing *** Begin Patch'));
    return { ops: [], failures };
  }
  const endIdx = lines.findIndex((l, i) => i > 0 && l === '*** End Patch');
  if (endIdx < 0) {
    failures.push(mkFailure('unbalanced_delimiter', null, null, 'missing *** End Patch'));
    return { ops: [], failures };
  }
  const body = lines.slice(1, endIdx);
  if (body.length === 0) {
    failures.push(mkFailure('empty_patch', null, null, 'no FileOp'));
    return { ops: [], failures };
  }

  const ops: FileOp[] = [];
  const seenPaths = new Set<string>();
  let i = 0;
  while (i < body.length) {
    const line = body[i] ?? '';
    if (line === '') {
      i += 1;
      continue;
    }
    if (line.startsWith('*** ')) {
      if (line.startsWith('*** Add File: ')) {
        const path = line.slice('*** Add File: '.length).trim();
        if (!isValidPath(path)) {
          failures.push(mkFailure('invalid_path', path, null, 'invalid Add path'));
          i += 1;
          continue;
        }
        if (seenPaths.has(path)) {
          failures.push(mkFailure('duplicate_file_op', path, null, 'duplicate FileOp'));
          i += 1;
          continue;
        }
        seenPaths.add(path);
        i += 1;
        const lines2: string[] = [];
        while (i < body.length && !(body[i] ?? '').startsWith('*** ')) {
          const ln = body[i] ?? '';
          if (ln === '') {
            i += 1;
            continue;
          }
          if (ln.startsWith('+')) lines2.push(ln.slice(1));
          else if (ln === ' ') lines2.push('');
          else {
            failures.push(
              mkFailure(
                'malformed_patch',
                path,
                null,
                `expected + at line ${i}: ${ln.slice(0, 40)}`,
              ),
            );
            break;
          }
          i += 1;
        }
        ops.push({ kind: 'add', path, lines: lines2 });
      } else if (line.startsWith('*** Delete File: ')) {
        const path = line.slice('*** Delete File: '.length).trim();
        if (!isValidPath(path)) {
          failures.push(mkFailure('invalid_path', path, null, 'invalid Delete path'));
          i += 1;
          continue;
        }
        if (seenPaths.has(path)) {
          failures.push(mkFailure('duplicate_file_op', path, null, 'duplicate FileOp'));
          i += 1;
          continue;
        }
        seenPaths.add(path);
        ops.push({ kind: 'delete', path });
        i += 1;
      } else if (line.startsWith('*** Update File: ')) {
        const path = line.slice('*** Update File: '.length).trim();
        if (!isValidPath(path)) {
          failures.push(mkFailure('invalid_path', path, null, 'invalid Update path'));
          i += 1;
          continue;
        }
        if (seenPaths.has(path)) {
          failures.push(mkFailure('duplicate_file_op', path, null, 'duplicate FileOp'));
          i += 1;
          continue;
        }
        seenPaths.add(path);
        i += 1;
        let moveTo: string | undefined;
        if ((body[i] ?? '').startsWith('*** Move to: ')) {
          moveTo = (body[i] ?? '').slice('*** Move to: '.length).trim();
          if (!isValidPath(moveTo)) {
            failures.push(mkFailure('invalid_path', moveTo, null, 'invalid Move to path'));
            i += 1;
            continue;
          }
          i += 1;
        }
        const hunks: Hunk[] = [];
        let bad = false;
        while (i < body.length && (body[i] ?? '').startsWith('@@')) {
          i += 1;
          const oldLines: string[] = [];
          const newLines: string[] = [];
          while (
            i < body.length &&
            !(body[i] ?? '').startsWith('@@') &&
            !(body[i] ?? '').startsWith('*** ')
          ) {
            const ln = body[i] ?? '';
            if (ln === '') {
              i += 1;
              continue;
            }
            const marker = ln[0];
            const text = ln.slice(1);
            if (marker === ' ') {
              oldLines.push(text);
              newLines.push(text);
            } else if (marker === '-') oldLines.push(text);
            else if (marker === '+') newLines.push(text);
            else {
              failures.push(
                mkFailure(
                  'malformed_patch',
                  path,
                  hunks.length,
                  `invalid hunk line: ${ln.slice(0, 40)}`,
                ),
              );
              bad = true;
              break;
            }
            i += 1;
          }
          if (bad) break;
          if (oldLines.length === 0 && newLines.length === 0) {
            failures.push(mkFailure('malformed_patch', path, hunks.length, 'empty hunk'));
          }
          hunks.push({ oldLines, newLines });
        }
        if (bad) continue;
        ops.push({ kind: 'update', path, ...(moveTo ? { moveTo } : {}), hunks });
      } else {
        failures.push(mkFailure('unknown_directive', null, null, line));
        i += 1;
      }
    } else {
      failures.push(
        mkFailure('malformed_patch', null, null, `unexpected line: ${line.slice(0, 40)}`),
      );
      i += 1;
    }
  }
  return { ops, failures };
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

export function applyPatch(
  parsed: ReturnType<typeof parsePatch>,
  input: { workspaceRoot: string; dryRun: boolean; readFiles: Set<string> },
): { applied: PatchFileChange[]; failures: PatchFailure[] } {
  const applied: PatchFileChange[] = [];
  const failures = [...parsed.failures];

  for (const op of parsed.ops) {
    const r = applyOp(op, input, failures);
    if (r.change) applied.push(r.change);
    if (r.failure) failures.push(r.failure);
  }

  return { applied, failures };
}

function applyOp(
  op: FileOp,
  input: { workspaceRoot: string; dryRun: boolean; readFiles: Set<string> },
  failures: PatchFailure[],
): OpResult {
  const absPath = resolve(
    input.workspaceRoot,
    op.kind === 'update' && op.moveTo ? op.moveTo : op.path,
  );

  if (op.kind === 'add') {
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

  if (op.kind === 'delete') {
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

  if (op.kind === 'update') {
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
    if (
      op.moveTo &&
      existsSync(resolve(input.workspaceRoot, op.moveTo)) &&
      resolve(input.workspaceRoot, op.moveTo) !== absPath
    ) {
      return {
        ok: false,
        failure: mkFailure('move_target_exists', op.moveTo, null, 'move target exists'),
      };
    }
    const buf = readFileSync(absPath, 'utf-8');
    const lines = buf.split('\n');
    if (buf.includes('\u0000')) {
      return { ok: false, failure: mkFailure('binary_target', op.path, null, 'binary file') };
    }
    const result = applyHunks(lines, op.hunks, op.path, failures);
    if (!result.ok || !result.lines) {
      return {
        ok: false,
        failure: result.failure ?? mkFailure('apply_failed', op.path, null, 'hunks failed'),
      };
    }
    if (!input.dryRun) {
      try {
        writeFileSync(absPath, result.lines.join('\n'), 'utf-8');
        if (op.moveTo) {
          writeFileSync(resolve(input.workspaceRoot, op.moveTo), result.lines.join('\n'), 'utf-8');
        }
      } catch (e) {
        return {
          ok: false,
          failure: mkFailure('apply_failed', op.path, null, (e as Error).message),
        };
      }
    }
    let adds = 0,
      dels = 0;
    for (const h of op.hunks) {
      adds += h.newLines.length;
      dels += h.oldLines.length;
    }
    return {
      ok: true,
      change: {
        path: op.moveTo ?? op.path,
        changeType: op.moveTo ? 'renamed' : 'modified',
        ...(op.moveTo ? { previousPath: op.path } : {}),
        hunks: op.hunks.length,
        additions: adds,
        deletions: dels,
      },
    };
  }

  return { ok: false, failure: mkFailure('malformed_patch', null, null, 'unknown op kind') };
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
    let match = true;
    for (let j = 0; j < ctx.length; j += 1) {
      if ((lines[i + j] ?? '') !== ctx[j]) {
        match = false;
        break;
      }
    }
    if (match) {
      if (firstHit === -1) firstHit = i;
      count += 1;
      if (count > 1) return -2;
    }
  }
  return firstHit;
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
    description: 'V4A 格式多文件事务补丁（ADR-0003）。',
    whenToUse: 'LLM 输出 V4A 格式补丁时（替代 search_replace 多文件场景）',
    permission: 'write',
    stages: ['implement', 'cleanup'],
    tags: ['patch', 'edit'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['workspaceRoot', 'patch'],
      properties: {
        workspaceRoot: { type: 'string' },
        patch: { type: 'string' },
        dryRun: { type: 'boolean' },
        readFiles: { type: 'array', items: { type: 'string' } },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['workspaceRoot'] !== 'string' || typeof i['patch'] !== 'string')
      return err(new ToolValidationError({ message: 'workspaceRoot and patch required' }));
    return ok({
      workspaceRoot: i['workspaceRoot'],
      patch: i['patch'],
      ...(i['dryRun'] !== undefined ? { dryRun: i['dryRun'] as boolean } : {}),
      ...(i['readFiles'] !== undefined ? { readFiles: i['readFiles'] as string[] } : {}),
    });
  },
  async execute(input): Promise<Result<ApplyPatchOutput>> {
    const parsed = parsePatch(input.patch);
    const readSet = new Set((input.readFiles ?? []).map((p) => resolve(input.workspaceRoot, p)));
    const r = applyPatch(parsed, {
      workspaceRoot: input.workspaceRoot,
      dryRun: !!input.dryRun,
      readFiles: readSet,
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
    return ok({
      applied: r.applied,
      totals,
      failures: r.failures,
      checkpointId: `ckp_${sha256Hex(JSON.stringify(parsed.ops)).slice(0, 12)}`,
    });
  },
};

void ({} as never);
void ToolExecutionError;
