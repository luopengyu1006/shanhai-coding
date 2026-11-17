import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { findOperation } from '../memory/graph.ts';
import { normalizeOrigin } from '../memory/store.ts';
import type { StateMachineMemory } from '../memory/types.ts';
import type { BrowserErrorCode } from '../util/errors.ts';
import { sha256 } from '../util/hash.ts';
import type { Logger } from '../util/logger.ts';
import { type Program, programSchema, taskSignatureOf } from './program.ts';

export interface CachedProgramEntry {
  /** taskKey 或 `sig:<taskSignature>`。 */
  key: string;
  /** 原始任务描述（每次命中时用于展示，不参与执行）。 */
  description: string;
  program: Program;
  createdAt: string;
  updatedAt: string;
  runCount: number;
  okCount: number;
  /** 连续「修复类」失败次数；达到上限时缓存失效。 */
  failStreak: number;
}

interface ProgramCacheFile {
  schemaVersion: 1;
  origin: string;
  updatedAt: string;
  programs: Record<string, CachedProgramEntry>;
}

export interface ProgramCacheOptions {
  dir: string;
  logger: Logger;
  maxEntries?: number;
}

export const PROGRAM_CACHE_MAX_ENTRIES = 50;
export const PROGRAM_CACHE_FAIL_STREAK_LIMIT = 2;

/** 修复类失败：指向程序/记忆已漂移，连续出现两次就应淘汰缓存条目。 */
const REPAIR_CLASS_CODES: readonly BrowserErrorCode[] = [
  'REPAIR_REQUIRED',
  'REPAIR_FAILED',
  'TRANSITION_MISMATCH',
  'PROGRAM_STUCK',
  'PAGE_STALLED',
  'LOOP_ABORTED',
];

export function isRepairClassFailure(code: BrowserErrorCode | undefined): boolean {
  return code !== undefined && REPAIR_CLASS_CODES.includes(code);
}

/** 缓存键：显式 taskKey 优先；否则用任务描述的稳定签名。 */
export function resolveTaskCacheKey(input: {
  taskKey?: string | undefined;
  task?: string | undefined;
}): string | null {
  const explicit = input.taskKey?.trim();
  if (explicit !== undefined && explicit.length > 0) return explicit;
  const task = input.task?.trim();
  if (task !== undefined && task.length > 0) return `sig:${taskSignatureOf(task)}`;
  return null;
}

/**
 * per-origin 程序缓存（方案 §8 / ADR-0090 后续增量 1）：
 * `(origin, taskKey/taskSignature) → Program`，成功执行后自动缓存；
 * 失效条件：opId/stateId 从记忆消失、连续 2 次修复类失败、用户清除。
 * 读取时惰性加载 + 校验，发现失效自动删除，保证「缓存里的程序一定能解析」。
 */
export class ProgramCacheStore {
  private readonly dir: string;
  private readonly logger: Logger;
  private readonly maxEntries: number;
  private readonly files = new Map<string, ProgramCacheFile>();

  constructor(options: ProgramCacheOptions) {
    this.dir = options.dir;
    this.logger = options.logger.child('program-cache');
    this.maxEntries = options.maxEntries ?? PROGRAM_CACHE_MAX_ENTRIES;
  }

  keyFor(origin: string): string {
    return sha256(normalizeOrigin(origin)).slice(0, 16);
  }

  pathFor(origin: string): string {
    return join(this.dir, `${this.keyFor(origin)}.json`);
  }

  async get(origin: string, key: string): Promise<CachedProgramEntry | null> {
    const file = await this.load(origin);
    return file.programs[key] ?? null;
  }

  async put(
    origin: string,
    input: { key: string; description: string; program: Program },
  ): Promise<CachedProgramEntry> {
    const file = await this.load(origin);
    const now = new Date().toISOString();
    const existing = file.programs[input.key];
    const entry: CachedProgramEntry = {
      key: input.key,
      description: input.description,
      program: input.program,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      runCount: existing?.runCount ?? 0,
      okCount: existing?.okCount ?? 0,
      failStreak: 0,
    };
    file.programs[input.key] = entry;
    this.evict(file);
    await this.persist(file);
    return entry;
  }

  /**
   * 记录一次执行结果。
   * - 成功：计数并清零失败串；
   * - 修复类失败：失败串 +1，达到上限则淘汰条目；
   * - 其他失败（CDP 断连等）：不动失败串，避免误伤缓存。
   */
  async recordResult(
    origin: string,
    key: string,
    outcome: { ok: boolean; repair: boolean },
  ): Promise<'kept' | 'invalidated' | 'missing'> {
    const file = await this.load(origin);
    const entry = file.programs[key];
    if (entry === undefined) return 'missing';

    if (outcome.ok) {
      entry.runCount += 1;
      entry.okCount += 1;
      entry.failStreak = 0;
      entry.updatedAt = new Date().toISOString();
      await this.persist(file);
      return 'kept';
    }

    if (!outcome.repair) return 'kept';

    entry.failStreak += 1;
    if (entry.failStreak >= PROGRAM_CACHE_FAIL_STREAK_LIMIT) {
      delete file.programs[key];
      await this.persist(file);
      this.logger.warn('程序缓存连续修复失败，已失效', {
        origin: normalizeOrigin(origin),
        key,
        failStreak: entry.failStreak,
      });
      return 'invalidated';
    }
    await this.persist(file);
    return 'kept';
  }

  async invalidate(origin: string, key: string, reason: string): Promise<boolean> {
    const file = await this.load(origin);
    if (file.programs[key] === undefined) return false;
    delete file.programs[key];
    await this.persist(file);
    this.logger.info('程序缓存失效', { origin: normalizeOrigin(origin), key, reason });
    return true;
  }

  async clear(origin: string): Promise<number> {
    const normalized = normalizeOrigin(origin);
    this.files.delete(normalized);
    const path = this.pathFor(normalized);
    if (!existsSync(path)) return 0;
    const file = await tryReadFile(path);
    const removed = file === null ? 0 : Object.keys(file.programs).length;
    await rm(path, { force: true });
    return removed;
  }

  async count(origin: string): Promise<number> {
    const file = await this.load(origin);
    return Object.keys(file.programs).length;
  }

  async list(origin: string): Promise<
    Array<{
      key: string;
      description: string;
      updatedAt: string;
      runCount: number;
      okCount: number;
    }>
  > {
    const file = await this.load(origin);
    return Object.values(file.programs)
      .map((entry) => ({
        key: entry.key,
        description: entry.description,
        updatedAt: entry.updatedAt,
        runCount: entry.runCount,
        okCount: entry.okCount,
      }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /**
   * 校验缓存条目对当前记忆仍然成立：返回问题列表；空数组/undefined 表示有效。
   * 这是「opId 消失即失效」的实现点。
   */
  validateEntry(entry: CachedProgramEntry, memory: StateMachineMemory): string[] {
    const problems: string[] = [];
    const parsed = programSchema.safeParse(entry.program);
    if (!parsed.success) {
      problems.push('缓存程序结构非法');
      return problems;
    }
    for (const [index, step] of parsed.data.steps.entries()) {
      if (step.op === 'invoke' || step.op === 'fill' || step.op === 'select') {
        if (step.opId !== undefined && findOperation(memory, step.opId) === null) {
          problems.push(`step ${index} 引用的 opId 已不在记忆中：${step.opId}`);
        }
      }
      if (step.op === 'ensureState' || step.op === 'assertState') {
        if (memory.states[step.targetState] === undefined) {
          problems.push(`step ${index} 引用的目标状态已不在记忆中：${step.targetState}`);
        }
      }
    }
    return problems;
  }

  private async load(origin: string): Promise<ProgramCacheFile> {
    const normalized = normalizeOrigin(origin);
    const cached = this.files.get(normalized);
    if (cached !== undefined) return cached;

    const path = this.pathFor(normalized);
    let file: ProgramCacheFile | null = null;
    if (existsSync(path)) {
      file = await tryReadFile(path);
      if (file === null) {
        this.logger.warn('程序缓存文件损坏，已重建', { path });
      }
    }
    const resolved: ProgramCacheFile = file ?? {
      schemaVersion: 1,
      origin: normalized,
      updatedAt: new Date(0).toISOString(),
      programs: {},
    };
    this.files.set(normalized, resolved);
    return resolved;
  }

  private evict(file: ProgramCacheFile): void {
    const entries = Object.values(file.programs);
    if (entries.length <= this.maxEntries) return;
    const sorted = entries.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    for (const entry of sorted.slice(0, entries.length - this.maxEntries)) {
      delete file.programs[entry.key];
    }
  }

  private async persist(file: ProgramCacheFile): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    file.updatedAt = new Date().toISOString();
    await atomicWriteJson(this.pathFor(file.origin), file, this.logger);
  }
}

async function atomicWriteJson(targetPath: string, value: unknown, logger: Logger): Promise<void> {
  const tmpPath = `${targetPath}.tmp.${process.pid}.${randomUUID()}`;
  const payload = JSON.stringify(value, null, 2);
  const handle = await open(tmpPath, 'w');
  try {
    await handle.writeFile(payload, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }

  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await rename(tmpPath, targetPath);
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }

  try {
    await rm(targetPath, { force: true });
    await rename(tmpPath, targetPath);
  } catch {
    await rm(tmpPath, { force: true });
    logger.error('程序缓存原子写入失败', {
      targetPath,
      error: lastError instanceof Error ? lastError.message : String(lastError),
    });
  }
}

async function tryReadFile(path: string): Promise<ProgramCacheFile | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (record['schemaVersion'] !== 1) return null;
    if (typeof record['origin'] !== 'string') return null;
    const programsValue = record['programs'];
    if (programsValue === null || typeof programsValue !== 'object' || Array.isArray(programsValue))
      return null;
    const programs: Record<string, CachedProgramEntry> = {};
    for (const [key, value] of Object.entries(programsValue as Record<string, unknown>)) {
      const entry = validateEntryShape(value);
      if (entry !== null) programs[key] = entry;
    }
    return {
      schemaVersion: 1,
      origin: record['origin'],
      updatedAt: typeof record['updatedAt'] === 'string' ? record['updatedAt'] : '',
      programs,
    };
  } catch {
    return null;
  }
}

function validateEntryShape(value: unknown): CachedProgramEntry | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record['key'] !== 'string') return null;
  if (typeof record['description'] !== 'string') return null;
  if (typeof record['createdAt'] !== 'string' || typeof record['updatedAt'] !== 'string')
    return null;
  if (typeof record['runCount'] !== 'number' || typeof record['okCount'] !== 'number') return null;
  if (typeof record['failStreak'] !== 'number') return null;
  const program = programSchema.safeParse(record['program']);
  if (!program.success) return null;
  return {
    key: record['key'],
    description: record['description'],
    program: program.data,
    createdAt: record['createdAt'],
    updatedAt: record['updatedAt'],
    runCount: record['runCount'],
    okCount: record['okCount'],
    failStreak: record['failStreak'],
  };
}
