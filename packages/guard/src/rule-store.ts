/**
 * 权限规则持久化（§19 M5-16 / ADR-0045 续）。
 *
 *   Guard 的规则表默认是内存态；本模块提供「落盘 + 启动恢复」端口，让用户在
 *   设置页看到的规则（本会话 / 项目 / 全局允许）在重启后仍然存在。
 *
 *   设计要点：
 *     1) Guard 只依赖 `PermissionRuleStore` 接口，不直接碰文件系统 —— 便于测试
 *        注入内存实现，也避免 guard 包耦合 desktop 的 dataDir 约定。
 *     2) FilePermissionRuleStore 用「tmp + rename」原子写；文件损坏 / 字段非法
 *        一律 fail-closed（丢该条），不阻断启动。
 *     3) 只持久化 session / project / global 三种长期 scope。
 *        once 是单次授权、run 由 Guard.runAllowances（内存 TTL）负责，落盘只会
 *        产生永远匹配不上的垃圾规则。
 *     4) 读取时强制校验绑定关系：session 规则必须有 sessionId，project 规则必须
 *        有 projectKey —— 否则该规则永远不该生效，直接丢弃。
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  AllowScope,
  PermissionEffect,
  PermissionRule,
  RunId,
  SessionId,
} from '@shanhai/contracts';

export const PERMISSION_RULES_FILENAME = 'permission-rules.json';
const SCHEMA_VERSION = 1;
/** 锁文件等待上限；超时后退化为「无锁写入」（可用性优先于严格串行） */
const LOCK_TIMEOUT_MS = 2000;
/** 锁文件超过该时长视为进程崩溃留下的陈锁 */
const LOCK_STALE_MS = 5000;
const LOCK_RETRY_INTERVAL_MS = 10;

/** Guard ←→ 持久化介质的最小端口。 */
export interface PermissionRuleStore {
  load(): PermissionRule[];
  save(rules: readonly PermissionRule[]): void;
}

export interface FilePermissionRuleStoreOptions {
  dataDir: string;
  /** 缺省 permission-rules.json（与 permission-settings.json 同目录） */
  filename?: string;
}

export class FilePermissionRuleStore implements PermissionRuleStore {
  private readonly path: string;
  private readonly lockPath: string;
  /**
   * 本实例「最后一次看到」的磁盘规则 id 集合。
   *   save 时用它识别本地删除（known - local = 墓碑），避免把其它窗口
   *   删除的规则又写回去；同时在合并后更新为最新集合。
   */
  private knownIds = new Set<string>();

  constructor(opts: FilePermissionRuleStoreOptions) {
    this.path = join(opts.dataDir, opts.filename ?? PERMISSION_RULES_FILENAME);
    this.lockPath = `${this.path}.lock`;
  }

  get filePath(): string {
    return this.path;
  }

  load(): PermissionRule[] {
    const out = this.readFromDisk();
    this.knownIds = new Set(out.map((r) => r.id));
    return out;
  }

  /**
   * 并发安全保存：锁文件串行化 → 重新读盘 → 合并本地变更 → 原子写。
   *
   *   合并规则（多窗口 / 多进程共享同一 dataDir）：
   *     - 本地存在的 id → 以本地为准（覆盖磁盘同 id）
   *     - 本地删除（knownIds - 本地 id）→ 从磁盘结果中剔除（墓碑）
   *     - 仅磁盘存在的 id（其它窗口新增）→ 保留
   *     - 仅本地存在的 id（本地新增）→ 追加
   */
  save(rules: readonly PermissionRule[]): void {
    const local = rules.filter(isPersistableRule);
    mkdirSync(dirname(this.path), { recursive: true });
    const lockFd = this.acquireLock();
    try {
      const latest = this.readFromDisk();
      const localById = new Map(local.map((r) => [r.id, r]));
      const latestById = new Map(latest.map((r) => [r.id, r]));
      const tombstones = new Set([...this.knownIds].filter((id) => !localById.has(id)));

      const merged: PermissionRule[] = [];
      for (const [id, rule] of latestById) {
        const mine = localById.get(id);
        if (mine !== undefined) {
          merged.push(mine);
        } else if (!tombstones.has(id)) {
          merged.push(rule);
        }
      }
      for (const [id, rule] of localById) {
        if (!latestById.has(id)) merged.push(rule);
      }
      this.writeRules(merged);
      this.knownIds = new Set(merged.map((r) => r.id));
    } finally {
      if (lockFd !== null) {
        try {
          closeSync(lockFd);
        } catch {
          /* ignore */
        }
        try {
          rmSync(this.lockPath, { force: true });
        } catch {
          /* ignore */
        }
      }
    }
  }

  /** 读取并校验磁盘内容；损坏 / 非法条目一律丢弃（fail-closed）。 */
  private readFromDisk(): PermissionRule[] {
    try {
      if (!existsSync(this.path)) return [];
      const parsed: unknown = JSON.parse(readFileSync(this.path, 'utf-8'));
      if (!isRecord(parsed) || !Array.isArray(parsed['rules'])) return [];
      const out: PermissionRule[] = [];
      const seen = new Set<string>();
      for (const raw of parsed['rules']) {
        const rule = sanitizeRule(raw);
        if (rule === null || seen.has(rule.id)) continue;
        seen.add(rule.id);
        out.push(rule);
      }
      return out;
    } catch {
      // 文件损坏 / 权限不足 → 当作空表；不阻断启动
      return [];
    }
  }

  private writeRules(rules: readonly PermissionRule[]): void {
    const payload = {
      version: SCHEMA_VERSION,
      rules: rules.map(serializeRule),
    };
    const body = JSON.stringify(payload, null, 2);
    const tmp = `${this.path}.tmp`;
    try {
      writeFileSync(tmp, body, 'utf-8');
      renameSync(tmp, this.path);
    } catch {
      // Windows / 只读挂载等场景 rename 可能失败：退化为直接覆盖，仍保证可用性
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
      writeFileSync(this.path, body, 'utf-8');
    }
  }

  /**
   * 以 O_EXCL 创建锁文件；等待期间清理陈锁。超时返回 null（退化为无锁写入）。
   */
  private acquireLock(): number | null {
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    for (;;) {
      try {
        return openSync(this.lockPath, 'wx');
      } catch (e) {
        if (!isEexist(e)) return null;
        try {
          const st = statSync(this.lockPath);
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
            rmSync(this.lockPath, { force: true });
            continue;
          }
        } catch {
          // 锁文件刚被释放 / 无法 stat → 立即重试
          continue;
        }
        if (Date.now() >= deadline) return null;
        sleepSync(LOCK_RETRY_INTERVAL_MS);
      }
    }
  }
}

function isEexist(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: string }).code === 'EEXIST';
}

/** 同步休眠（Node 主线程可用 Atomics.wait；避免引入异步 save 破坏端口契约） */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 长期 scope 才落盘（once 单次、run 由 runAllowances 管）。 */
export function isPersistableRule(rule: PermissionRule): boolean {
  if (rule.scope !== 'session' && rule.scope !== 'project' && rule.scope !== 'global') {
    return false;
  }
  if (rule.scope === 'session') return typeof rule.sessionId === 'string' && rule.sessionId !== '';
  if (rule.scope === 'project')
    return typeof rule.projectKey === 'string' && rule.projectKey !== '';
  return true;
}

function serializeRule(rule: PermissionRule): PermissionRule {
  return {
    id: rule.id,
    scope: rule.scope,
    projectKey: rule.projectKey,
    sessionId: rule.sessionId,
    ...(rule.runId !== undefined ? { runId: rule.runId } : {}),
    match: {
      toolName: Array.isArray(rule.match.toolName)
        ? [...(rule.match.toolName as readonly string[])]
        : rule.match.toolName,
      ...(rule.match.argsHash !== undefined ? { argsHash: rule.match.argsHash } : {}),
      ...(rule.match.pattern !== undefined ? { pattern: rule.match.pattern } : {}),
      ...(rule.match.argPatterns !== undefined
        ? { argPatterns: { ...rule.match.argPatterns } }
        : {}),
      ...(rule.match.pathGlobs !== undefined ? { pathGlobs: [...rule.match.pathGlobs] } : {}),
      ...(rule.match.classKey !== undefined ? { classKey: rule.match.classKey } : {}),
      ...(rule.match.dirRoots !== undefined ? { dirRoots: [...rule.match.dirRoots] } : {}),
      ...(rule.match.commandPattern !== undefined
        ? { commandPattern: rule.match.commandPattern }
        : {}),
    },
    effect: rule.effect,
    fingerprint: rule.fingerprint,
    hitCount: rule.hitCount,
    createdAt: rule.createdAt,
    ...(rule.note !== undefined ? { note: rule.note } : {}),
    ...(rule.enabled !== undefined ? { enabled: rule.enabled } : {}),
    ...(rule.source !== undefined ? { source: rule.source } : {}),
    ...(rule.lastHitAt !== undefined ? { lastHitAt: rule.lastHitAt } : {}),
  };
}

function sanitizeRule(raw: unknown): PermissionRule | null {
  if (!isRecord(raw)) return null;
  if (typeof raw['id'] !== 'string' || raw['id'] === '') return null;
  if (!isScope(raw['scope'])) return null;
  if (!isEffect(raw['effect'])) return null;
  if (typeof raw['createdAt'] !== 'string' || raw['createdAt'] === '') return null;

  const match = sanitizeMatch(raw['match']);
  if (match === null) return null;

  const projectKey = typeof raw['projectKey'] === 'string' ? raw['projectKey'] : null;
  const sessionId = typeof raw['sessionId'] === 'string' ? (raw['sessionId'] as SessionId) : null;
  const runId = typeof raw['runId'] === 'string' ? (raw['runId'] as RunId) : null;

  const rule: PermissionRule = {
    id: raw['id'],
    scope: raw['scope'],
    projectKey,
    sessionId,
    ...(runId !== null ? { runId } : {}),
    match,
    effect: raw['effect'],
    fingerprint: typeof raw['fingerprint'] === 'string' ? raw['fingerprint'] : '',
    hitCount:
      typeof raw['hitCount'] === 'number' &&
      Number.isFinite(raw['hitCount']) &&
      raw['hitCount'] >= 0
        ? Math.floor(raw['hitCount'])
        : 0,
    createdAt: raw['createdAt'],
    ...(typeof raw['note'] === 'string' ? { note: raw['note'] } : {}),
    ...(typeof raw['enabled'] === 'boolean' ? { enabled: raw['enabled'] } : {}),
    ...(isSource(raw['source']) ? { source: raw['source'] } : {}),
    ...(typeof raw['lastHitAt'] === 'string' && raw['lastHitAt'] !== ''
      ? { lastHitAt: raw['lastHitAt'] as NonNullable<PermissionRule['lastHitAt']> }
      : {}),
  };
  if (!isPersistableRule(rule)) return null;
  return rule;
}

function isSource(value: unknown): value is 'user' | 'remote' | 'system' {
  return value === 'user' || value === 'remote' || value === 'system';
}

function sanitizeMatch(value: unknown): PermissionRule['match'] | null {
  if (!isRecord(value)) return null;
  const toolName = value['toolName'];
  const toolNameOk =
    typeof toolName === 'string' ||
    (Array.isArray(toolName) && toolName.every((t) => typeof t === 'string'));
  if (!toolNameOk) return null;

  const match: PermissionRule['match'] = {
    toolName: Array.isArray(toolName) ? [...(toolName as readonly string[])] : (toolName as string),
  };
  if (typeof value['argsHash'] === 'string') match.argsHash = value['argsHash'];
  if (typeof value['pattern'] === 'string') match.pattern = value['pattern'];
  if (isStringRecord(value['argPatterns'])) match.argPatterns = { ...value['argPatterns'] };
  if (isStringArray(value['pathGlobs'])) match.pathGlobs = [...value['pathGlobs']];
  if (typeof value['classKey'] === 'string') match.classKey = value['classKey'];
  if (isStringArray(value['dirRoots'])) match.dirRoots = [...value['dirRoots']];
  if (typeof value['commandPattern'] === 'string') match.commandPattern = value['commandPattern'];
  return match;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isScope(value: unknown): value is AllowScope {
  return (
    value === 'once' ||
    value === 'run' ||
    value === 'session' ||
    value === 'project' ||
    value === 'global'
  );
}

function isEffect(value: unknown): value is PermissionEffect {
  return value === 'allow' || value === 'deny' || value === 'ask';
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((v) => typeof v === 'string');
}
