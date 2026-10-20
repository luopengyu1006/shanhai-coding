import type { DocumentKind, SectionRange } from './section-map.ts';

export type ArtifactState = 'ok' | 'stale' | 'partial' | 'error' | 'pinned';

export interface ArtifactMeta {
  artifactId: string;
  alias: string;
  sessionId: string;
  path: string;
  kind: DocumentKind;
  toolName: string;
  source: string;
  scope: string;
  coverage?: string;
  tokens: number;
  lines: number;
  bytes: number;
  sha8: string;
  createdAtMs: number;
  mtimeMs: number;
  state: ArtifactState;
  sections: SectionRange[];
  sectionsTruncated: boolean;
}

export interface ManifestEntry {
  id: string;
  path: string;
  tok: number;
  scope: string;
  age: string;
  state: ArtifactState;
}

export interface ManifestQuery {
  text?: string;
  pathPrefix?: string;
  state?: ArtifactState;
  kind?: DocumentKind;
  toolName?: string;
  sinceMs?: number;
  limit?: number;
}

export interface RenderManifestOptions {
  nowMs?: number;
  hotLimit?: number;
  includeHeader?: boolean;
  activeIds?: string[];
}

export interface RenderedManifest {
  text: string;
  shown: number;
  cold: number;
}

const SCOPE_MAX_CHARS = 28;
const DEFAULT_HOT_LIMIT = 20;

export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  let cjk = 0;
  let units = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    units += ch.length;
    if (
      (cp >= 0x2e80 && cp <= 0x9fff) ||
      (cp >= 0xac00 && cp <= 0xd7af) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xff00 && cp <= 0xffef) ||
      (cp >= 0x3000 && cp <= 0x303f)
    ) {
      cjk += 1;
    }
  }
  const rest = Math.max(0, units - cjk);
  return Math.ceil(cjk / 1.6 + rest / 3.6);
}

export function formatAge(nowMs: number, thenMs: number): string {
  const delta = Math.max(0, nowMs - thenMs);
  const minutes = Math.floor(delta / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

export function toManifestEntry(meta: ArtifactMeta, nowMs = Date.now()): ManifestEntry {
  return {
    id: meta.alias,
    path: meta.path,
    tok: meta.tokens,
    scope: meta.scope,
    age: formatAge(nowMs, meta.mtimeMs),
    state: meta.state,
  };
}

export function renderManifest(
  metas: readonly ArtifactMeta[],
  opts?: RenderManifestOptions,
): RenderedManifest {
  const nowMs = opts?.nowMs ?? Date.now();
  const hotLimit = Math.max(1, opts?.hotLimit ?? DEFAULT_HOT_LIMIT);
  const active = new Set(opts?.activeIds ?? []);

  const ordered = [...metas].sort((a, b) => {
    const aActive = active.has(a.alias) || active.has(a.artifactId);
    const bActive = active.has(b.alias) || active.has(b.artifactId);
    if (aActive !== bActive) return aActive ? -1 : 1;
    return b.mtimeMs - a.mtimeMs;
  });

  if (ordered.length === 0) return { text: '(no artifacts)', shown: 0, cold: 0 };

  const hot = ordered.slice(0, hotLimit);
  const cold = ordered.length - hot.length;
  const rows: string[] = [];
  if (opts?.includeHeader !== false) rows.push('id|path|tok|scope|age|state');
  for (const meta of hot) {
    const e = toManifestEntry(meta, nowMs);
    rows.push(`${e.id}|${e.path}|${e.tok}|${e.scope}|${e.age}|${e.state}`);
  }
  if (cold > 0) rows.push(`+${cold} more (artifact_find)`);
  return { text: rows.join('\n'), shown: hot.length, cold };
}

export function matchManifestQuery(meta: ArtifactMeta, query: ManifestQuery): boolean {
  if (query.state && meta.state !== query.state) return false;
  if (query.kind && meta.kind !== query.kind) return false;
  if (query.toolName && meta.toolName !== query.toolName) return false;
  if (query.pathPrefix && !meta.path.startsWith(query.pathPrefix)) return false;
  if (query.sinceMs !== undefined && meta.mtimeMs < query.sinceMs) return false;
  if (query.text) {
    const needle = query.text.toLowerCase();
    const hay = `${meta.path} ${meta.scope} ${meta.toolName} ${meta.source}`.toLowerCase();
    if (!hay.includes(needle)) return false;
  }
  return true;
}

export function filterManifest(
  metas: readonly ArtifactMeta[],
  query: ManifestQuery,
): ArtifactMeta[] {
  const matched = metas.filter((m) => matchManifestQuery(m, query));
  const limit = query.limit ?? matched.length;
  return matched.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, Math.max(0, limit));
}

export function deriveScope(
  content: string,
  kind: DocumentKind,
  sections: readonly SectionRange[],
): string {
  const head = sections[0]?.name;
  switch (kind) {
    case 'markdown':
      return clip(head ?? firstNonEmptyLine(content) ?? 'markdown');
    case 'code': {
      const names = sections.map((s) => s.name).slice(0, 3);
      return clip(names.length > 0 ? `sym:${names.join(',')}` : 'code');
    }
    case 'json': {
      const keys = sections
        .filter((s) => s.kind === 'key')
        .map((s) => s.name)
        .slice(0, 3);
      return clip(keys.length > 0 ? `keys:${keys.join(',')}` : 'json');
    }
    case 'csv': {
      const header = (content.split(/\r?\n/, 1)[0] ?? '').split(',');
      return clip(`csv:${content.split(/\r?\n/).length}行/${header.length}列`);
    }
    case 'html':
      return clip(head ?? firstNonEmptyLine(stripTags(content)) ?? 'html');
    default:
      return clip(describeText(content));
  }
}

function describeText(content: string): string {
  const lines = content.split(/\r?\n/);
  let hits = 0;
  const files = new Set<string>();
  for (const line of lines) {
    const m = /^([^:\r\n]{2,200}):(\d+)[:-]/.exec(line);
    if (m?.[1]) {
      hits += 1;
      files.add(m[1]);
    }
  }
  if (hits > 0) return `命中 ${hits} 处/${files.size} 文件`;
  return firstNonEmptyLine(content) ?? 'text';
}

function firstNonEmptyLine(content: string): string | null {
  for (const line of content.split(/\r?\n/)) {
    const t = line.trim();
    if (t.length > 0) return t;
  }
  return null;
}

function stripTags(raw: string): string {
  return raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
}

function clip(raw: string, max = SCOPE_MAX_CHARS): string {
  const s = raw.replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1)}…`;
}

export interface CoverageInput {
  truncated: boolean;
  totalLines?: number;
  returnedLines?: number;
  note?: string;
}

export function buildCoverage(input: CoverageInput): string | undefined {
  if (input.note) return clip(input.note, 60);
  if (!input.truncated) return undefined;
  const total = input.totalLines ?? 0;
  const returned = input.returnedLines ?? 0;
  return clip(`不完整: 仅 ${returned}/${total} 行`, 60);
}
