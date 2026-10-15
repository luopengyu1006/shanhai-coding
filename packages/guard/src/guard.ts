import type {
  AllowScope,
  AuthorizeOutcome,
  AuthorizeRequest,
  PermissionDetail,
  PermissionEffect,
  PermissionRule,
  PermissionTier,
  YoloConfirmation,
} from '@shanhai/contracts';
import { canonicalStringify } from '@shanhai/contracts';
import { sha256Hex } from '@shanhai/contracts/utils/sha256';

export interface GuardState {
  rules: PermissionRule[];
  yolo: {
    active: boolean;
    workspaceRoot: string | null;
    expiresAt: string | null;
    understoodRisks: string[];
  };
}

export interface GuardOptions {
  workspaceRoot: string;
  additionalRoots?: string[];
}

export class Guard {
  private readonly workspaceRoot: string;
  private readonly additionalRoots: string[];
  private readonly rules = new Map<string, PermissionRule>();
  private yolo: GuardState['yolo'] = {
    active: false,
    workspaceRoot: null,
    expiresAt: null,
    understoodRisks: [],
  };

  constructor(opts: GuardOptions) {
    this.workspaceRoot = opts.workspaceRoot;
    this.additionalRoots = opts.additionalRoots ?? [];
  }

  async authorize(req: AuthorizeRequest): Promise<AuthorizeOutcome> {
    const detail = req.detail;
    const viaYolo = this.authorizeViaYolo(req);
    if (viaYolo !== null) return viaYolo;

    const viaRule = this.authorizeViaRule(detail);
    if (viaRule !== null) return viaRule;

    if (detail.tier === 'read' && !this.isOutsideWorkspace(req)) {
      return { allowed: true, via: 'tier_readonly' };
    }
    return { allowed: 'ask', request: detail };
  }

  private authorizeViaYolo(req: AuthorizeRequest): AuthorizeOutcome | null {
    if (!this.isYoloEnabled() || !this.yoloAppliesForWorkspace()) return null;
    const detail = req.detail;
    if (detail.tier === 'destructive') return { allowed: 'ask', request: detail };
    if (this.isOutsideWorkspace(req)) return { allowed: 'ask', request: detail };
    if (detail.tier === 'execute') return { allowed: true, via: 'yolo' };
    if (detail.tier === 'write' || detail.tier === 'network' || detail.tier === 'read') {
      return { allowed: true, via: 'yolo' };
    }
    return null;
  }

  private authorizeViaRule(detail: PermissionDetail): AuthorizeOutcome | null {
    for (const r of this.rules.values()) {
      if (!this.matchesRule(r, detail)) continue;
      if (r.effect === 'allow') {
        r.hitCount += 1;
        return { allowed: true, via: 'rule', ruleId: r.id };
      }
      if (r.effect === 'deny') return { allowed: false, reason: 'denied_by_rule' };
    }
    return null;
  }

  listRules(scope?: AllowScope): PermissionRule[] {
    const all = [...this.rules.values()];
    return scope ? all.filter((r) => r.scope === scope) : all;
  }

  async addRule(
    input: Omit<PermissionRule, 'id' | 'createdAt' | 'hitCount'>,
  ): Promise<PermissionRule> {
    const rule: PermissionRule = {
      ...input,
      id: `pr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      createdAt: new Date().toISOString(),
      hitCount: 0,
    };
    this.rules.set(rule.id, rule);
    return { ...rule };
  }

  async removeRule(id: string): Promise<void> {
    this.rules.delete(id);
  }

  isYoloEnabled(): boolean {
    if (!this.yolo.active) return false;
    if (this.yolo.expiresAt != null && Date.now() > Date.parse(this.yolo.expiresAt)) {
      this.yolo.active = false;
      return false;
    }
    return true;
  }

  async setYolo(on: boolean, confirmation: YoloConfirmation): Promise<void> {
    this.yolo = {
      active: on,
      workspaceRoot: confirmation.workspaceRoot,
      expiresAt: confirmation.expiresAt ?? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      understoodRisks: confirmation.understoodRisks,
    };
  }

  private yoloAppliesForWorkspace(): boolean {
    return this.yolo.workspaceRoot === this.workspaceRoot;
  }

  private isOutsideWorkspace(_req: AuthorizeRequest): boolean {
    const args = _req.detail.args as
      | { path?: string; cwd?: string; pathGlobs?: string[] }
      | undefined;
    const candidates = [args?.path, args?.cwd, ...(args?.pathGlobs ?? [])].filter(
      (s): s is string => typeof s === 'string',
    );
    if (candidates.length === 0) return false;
    return candidates.some((p) => !this.isInsideAllowedRoot(p));
  }

  private isInsideAllowedRoot(p: string): boolean {
    const norm = normalizePath(p);
    if (normalizePath(this.workspaceRoot) === norm) return true;
    if (norm.startsWith(`${normalizePath(this.workspaceRoot)}/`)) return true;
    return this.additionalRoots.some(
      (r) => norm === normalizePath(r) || norm.startsWith(`${normalizePath(r)}/`),
    );
  }

  private matchesRule(r: PermissionRule, detail: PermissionDetail): boolean {
    return (
      this.matchesToolName(r, detail) &&
      this.matchesArgPatterns(r, detail) &&
      this.matchesPathGlobs(r, detail)
    );
  }

  private matchesToolName(r: PermissionRule, detail: PermissionDetail): boolean {
    const expected = r.match.toolName;
    if (Array.isArray(expected)) {
      return (expected as readonly string[]).includes(detail.toolName);
    }
    return expected === detail.toolName;
  }

  private matchesArgPatterns(r: PermissionRule, detail: PermissionDetail): boolean {
    if (!r.match.argPatterns) return true;
    const args = detail.args as Record<string, unknown>;
    for (const [k, pat] of Object.entries(r.match.argPatterns)) {
      const v = args?.[k];
      if (typeof v !== 'string') return false;
      if (!new RegExp(pat).test(v)) return false;
    }
    return true;
  }

  private matchesPathGlobs(r: PermissionRule, detail: PermissionDetail): boolean {
    const globs = r.match.pathGlobs;
    if (!globs || globs.length === 0) return true;
    const args = detail.args as { path?: string };
    const path = args?.path;
    if (!path) return false;
    return globs.some((g) => picomatchLite(g, path));
  }
}

export function normalizePath(p: string): string {
  let s = p.replace(/\\/g, '/');
  const isWin = process.platform === 'win32';
  if (isWin) s = s.toLowerCase();
  s = s.replace(/\/+/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

function picomatchLite(pattern: string, str: string): boolean {
  const norm = normalizePath(str);
  const re = new RegExp(
    '^' +
      pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '::DOUBLESTAR::')
        .replace(/\*/g, '[^/]*')
        .replace(/::DOUBLESTAR::/g, '.*') +
      '$',
  );
  return re.test(norm);
}

export function makeFingerprint(req: AuthorizeRequest): string {
  const detail = req.detail;
  const normArgs = normalizeArgs(detail.args);
  return sha256Hex(canonicalStringify({ toolName: detail.toolName, args: normArgs }));
}

function normalizeArgs(args: unknown): unknown {
  if (args === null || typeof args !== 'object') return args;
  const obj = args as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string') {
      const cleaned = v
        .replace(/(?:[A-Z]:)?[/\\][^\s'")\]]+/g, (m) =>
          m
            .replace(/users\/[^/]+/i, 'users/<user>')
            .replace(/home\/[^/]+/i, 'home/<user>')
            .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, '<ts>'),
        )
        .replace(/users\/[^/]+/i, 'users/<user>')
        .replace(/home\/[^/]+/i, 'home/<user>');
      out[k] = cleaned;
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function describeFingerprint(rule: Pick<PermissionRule, 'match'>): string {
  return sha256Hex(canonicalStringify(rule));
}

export function defaultPermissionEffect(tier: PermissionTier): PermissionEffect {
  if (tier === 'read') return 'allow';
  if (tier === 'write') return 'ask';
  if (tier === 'execute') return 'ask';
  if (tier === 'network') return 'ask';
  return 'ask';
}
