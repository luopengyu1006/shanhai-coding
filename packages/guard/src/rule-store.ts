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
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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

  constructor(opts: FilePermissionRuleStoreOptions) {
    this.path = join(opts.dataDir, opts.filename ?? PERMISSION_RULES_FILENAME);
  }

  get filePath(): string {
    return this.path;
  }

  load(): PermissionRule[] {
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

  save(rules: readonly PermissionRule[]): void {
    const payload = {
      version: SCHEMA_VERSION,
      rules: rules.filter(isPersistableRule).map(serializeRule),
    };
    mkdirSync(dirname(this.path), { recursive: true });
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
      ...(rule.match.commandPattern !== undefined
        ? { commandPattern: rule.match.commandPattern }
        : {}),
    },
    effect: rule.effect,
    fingerprint: rule.fingerprint,
    hitCount: rule.hitCount,
    createdAt: rule.createdAt,
    ...(rule.note !== undefined ? { note: rule.note } : {}),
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
  };
  if (!isPersistableRule(rule)) return null;
  return rule;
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
