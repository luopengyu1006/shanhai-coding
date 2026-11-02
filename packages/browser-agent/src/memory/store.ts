import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, open, readdir, readFile, rename, rm, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { BrowserAgentError } from '../util/errors.ts';
import { sha256 } from '../util/hash.ts';
import type { Logger } from '../util/logger.ts';
import type {
  AppState,
  MemoryLoadResult,
  MemorySaveResult,
  StateMachineMemory,
  Transition,
} from './types.ts';
import { emptyMemory } from './types.ts';

export interface MemoryStoreOptions {
  dir: string;
  keepVersions: number;
  logger: Logger;
}

/**
 * per-origin 状态机记忆存储。
 *
 * 写入协议（方案 §2.2 / C-06）：
 *   1. 序列化到同目录临时文件并 fsync；
 *   2. 旧正式文件复制为 `<key>.v<oldVersion>.json`；
 *   3. rename 覆盖正式文件（同目录 rename 在 Windows/POSIX 上都是原子替换）；
 *   4. 只保留最近 N 个历史版本。
 *
 * 读取时正式文件损坏 → 自动回退到最新可解析版本，并返回 warning。
 */
export class MemoryStore {
  private readonly dir: string;
  private readonly keepVersions: number;
  private readonly logger: Logger;

  constructor(options: MemoryStoreOptions) {
    this.dir = options.dir;
    this.keepVersions = Math.max(0, options.keepVersions);
    this.logger = options.logger.child('memory');
  }

  keyFor(origin: string): string {
    return sha256(normalizeOrigin(origin)).slice(0, 16);
  }

  pathFor(origin: string): string {
    return join(this.dir, `${this.keyFor(origin)}.json`);
  }

  async load(origin: string): Promise<MemoryLoadResult> {
    const normalized = normalizeOrigin(origin);
    const path = this.pathFor(normalized);
    const warnings: string[] = [];

    if (!existsSync(path)) {
      return { memory: null, warnings, recoveredFrom: null, path };
    }

    const primary = await tryReadMemory(path);
    if (primary.memory !== null && primary.memory.origin === normalized) {
      return { memory: primary.memory, warnings, recoveredFrom: null, path };
    }
    if (primary.memory !== null)
      warnings.push(`记忆文件 origin 不匹配：${primary.memory.origin} != ${normalized}`);
    else if (primary.error !== null) warnings.push(`记忆文件损坏：${primary.error}`);

    const versions = await this.listVersionFiles(normalized);
    for (const versionPath of versions) {
      const fallback = await tryReadMemory(versionPath);
      if (fallback.memory !== null) {
        warnings.push(`MEMORY_CORRUPTED_FALLBACK：已回退到 ${versionPath}`);
        this.logger.warn('MEMORY_CORRUPTED_FALLBACK', {
          origin: normalized,
          fallback: versionPath,
        });
        return { memory: fallback.memory, warnings, recoveredFrom: versionPath, path };
      }
    }

    warnings.push('MEMORY_CORRUPTED：没有可用的历史版本，已返回空记忆');
    return { memory: null, warnings, recoveredFrom: null, path };
  }

  async save(memory: StateMachineMemory): Promise<MemorySaveResult> {
    await mkdir(this.dir, { recursive: true });
    const path = this.pathFor(memory.origin);
    const previousVersion = memory.version;
    memory.version = previousVersion + 1;
    memory.updatedAt = new Date().toISOString();

    let backupPath: string | null = null;
    if (existsSync(path) && previousVersion > 0) {
      backupPath = join(this.dir, `${this.keyFor(memory.origin)}.v${previousVersion}.json`);
      try {
        await copyFile(path, backupPath);
      } catch (error) {
        this.logger.warn('记忆版本备份失败', { error: (error as Error).message });
        backupPath = null;
      }
    }

    await atomicWriteJson(path, memory, this.logger);
    await this.pruneVersions(memory.origin);
    return { version: memory.version, path, backupPath };
  }

  async listOrigins(): Promise<
    Array<{ origin: string; version: number; updatedAt: string; states: number }>
  > {
    if (!existsSync(this.dir)) return [];
    const entries = await readdir(this.dir);
    const out: Array<{ origin: string; version: number; updatedAt: string; states: number }> = [];
    for (const entry of entries) {
      if (!entry.endsWith('.json') || /\.v\d+\.json$/u.test(entry) || entry.includes('.tmp.'))
        continue;
      const result = await tryReadMemory(join(this.dir, entry));
      if (result.memory === null) continue;
      out.push({
        origin: result.memory.origin,
        version: result.memory.version,
        updatedAt: result.memory.updatedAt,
        states: Object.keys(result.memory.states).length,
      });
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async clear(origin: string): Promise<number> {
    const normalized = normalizeOrigin(origin);
    const key = this.keyFor(normalized);
    let removed = 0;
    if (!existsSync(this.dir)) return 0;
    const entries = await readdir(this.dir);
    for (const entry of entries) {
      if (!entry.startsWith(key)) continue;
      if (!entry.endsWith('.json') && !entry.includes('.tmp.')) continue;
      await rm(join(this.dir, entry), { force: true });
      removed += 1;
    }
    return removed;
  }

  private async listVersionFiles(origin: string): Promise<string[]> {
    if (!existsSync(this.dir)) return [];
    const key = this.keyFor(origin);
    const pattern = new RegExp(`^${key}\\.v(\\d+)\\.json$`, 'u');
    const entries = await readdir(this.dir);
    return entries
      .map((entry) => {
        const match = pattern.exec(entry);
        return match === null ? null : { entry, version: Number(match[1]) };
      })
      .filter((item): item is { entry: string; version: number } => item !== null)
      .sort((a, b) => b.version - a.version)
      .map((item) => join(this.dir, item.entry));
  }

  private async pruneVersions(origin: string): Promise<void> {
    if (this.keepVersions <= 0) {
      for (const path of await this.listVersionFiles(origin))
        await unlink(path).catch(() => undefined);
      return;
    }
    const files = await this.listVersionFiles(origin);
    for (const path of files.slice(this.keepVersions)) {
      await unlink(path).catch(() => undefined);
    }
  }
}

export function normalizeOrigin(origin: string): string {
  const trimmed = origin.trim();
  try {
    return new URL(trimmed).origin;
  } catch {
    return trimmed.replace(/\/+$/u, '');
  }
}

async function atomicWriteJson(targetPath: string, value: unknown, logger: Logger): Promise<void> {
  const dir = dirname(targetPath);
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

  // Windows 上偶发 EPERM（杀毒/索引占用）：退化为「删除 + rename」，仍保留临时文件完整性。
  try {
    await rm(targetPath, { force: true });
    await rename(tmpPath, targetPath);
  } catch {
    await rm(tmpPath, { force: true });
    logger.error('记忆原子写入失败', {
      targetPath,
      dir,
      error: lastError instanceof Error ? lastError.message : String(lastError),
    });
    throw new BrowserAgentError('MEMORY_CORRUPTED', `记忆写入失败：${targetPath}`, {
      cause: lastError,
    });
  }
}

interface ReadMemoryResult {
  memory: StateMachineMemory | null;
  error: string | null;
}

async function tryReadMemory(path: string): Promise<ReadMemoryResult> {
  try {
    const raw = await readFile(path, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    const memory = validateMemory(parsed);
    return memory === null ? { memory: null, error: '结构校验失败' } : { memory, error: null };
  } catch (error) {
    return { memory: null, error: (error as Error).message };
  }
}

export function validateMemory(value: unknown): StateMachineMemory | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record['schemaVersion'] !== 1) return null;
  if (typeof record['origin'] !== 'string' || record['origin'].length === 0) return null;
  if (typeof record['version'] !== 'number' || !Number.isFinite(record['version'])) return null;
  if (typeof record['updatedAt'] !== 'string') return null;
  if (typeof record['partial'] !== 'boolean') return null;
  const statesValue = record['states'];
  if (statesValue === null || typeof statesValue !== 'object' || Array.isArray(statesValue))
    return null;
  const transitionsValue = record['transitions'];
  if (!Array.isArray(transitionsValue)) return null;

  const states: Record<string, AppState> = {};
  for (const [id, value] of Object.entries(statesValue as Record<string, unknown>)) {
    const state = validateState(value);
    if (state === null) return null;
    states[id] = state;
  }
  const transitions: Transition[] = [];
  for (const item of transitionsValue) {
    const transition = validateTransition(item);
    if (transition === null) return null;
    transitions.push(transition);
  }

  return {
    schemaVersion: 1,
    origin: record['origin'],
    version: record['version'],
    updatedAt: record['updatedAt'],
    partial: record['partial'],
    states,
    transitions,
  };
}

function validateState(value: unknown): AppState | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const requiredStrings = ['id', 'urlPattern', 'semanticFingerprint', 'firstSeenAt', 'lastSeenAt'];
  for (const key of requiredStrings) {
    if (typeof record[key] !== 'string') return null;
  }
  if (!Array.isArray(record['operations'])) return null;
  if (!Array.isArray(record['destructiveOps'])) return null;
  const state: AppState = {
    id: record['id'] as string,
    urlPattern: record['urlPattern'] as string,
    semanticFingerprint: record['semanticFingerprint'] as string,
    operations: record['operations'] as AppState['operations'],
    destructiveOps: (record['destructiveOps'] as unknown[]).filter(
      (item): item is string => typeof item === 'string',
    ),
    firstSeenAt: record['firstSeenAt'] as string,
    lastSeenAt: record['lastSeenAt'] as string,
  };
  if (Array.isArray(record['signature'])) {
    state.signature = (record['signature'] as unknown[]).filter(
      (item): item is string => typeof item === 'string',
    );
  }
  if (typeof record['title'] === 'string') state.title = record['title'];
  return state;
}

function validateTransition(value: unknown): Transition | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record['from'] !== 'string' ||
    typeof record['opId'] !== 'string' ||
    typeof record['to'] !== 'string' ||
    typeof record['observedCount'] !== 'number' ||
    typeof record['lastObservedAt'] !== 'string'
  ) {
    return null;
  }
  return {
    from: record['from'],
    opId: record['opId'],
    to: record['to'],
    observedCount: record['observedCount'],
    lastObservedAt: record['lastObservedAt'],
  };
}

/** 供测试/工具使用：不落盘地构造空记忆。 */
export function createEmptyMemory(origin: string): StateMachineMemory {
  return emptyMemory(origin);
}
