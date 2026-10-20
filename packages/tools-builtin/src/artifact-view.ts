import type { ArtifactListRow, ArtifactStatSection } from './manifest.ts';

export interface ArtifactMetaLike {
  artifactId: string;
  alias: string;
  path: string;
  kind: string;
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
  state: string;
  sections: Array<{ name: string; startLine: number; endLine: number; kind?: string }>;
  sectionsTruncated: boolean;
}

export interface ArtifactRow extends ArtifactListRow {
  mtimeMs: number;
}

const SCOPE_MAX_CHARS = 28;
const DEFAULT_HOT_LIMIT = 20;

export function formatAge(nowMs: number, thenMs: number): string {
  const delta = Math.max(0, nowMs - thenMs);
  const minutes = Math.floor(delta / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function toArtifactRow(meta: ArtifactMetaLike, nowMs = Date.now()): ArtifactRow {
  const scope =
    meta.scope.length > SCOPE_MAX_CHARS
      ? `${meta.scope.slice(0, SCOPE_MAX_CHARS - 1)}…`
      : meta.scope;
  return {
    id: meta.artifactId,
    alias: meta.alias,
    path: meta.path,
    toolName: meta.toolName,
    kind: meta.kind,
    tokens: meta.tokens,
    totalBytes: meta.bytes,
    scope,
    state: meta.state,
    age: formatAge(nowMs, meta.mtimeMs),
    preview: '',
    summary: scope,
    mtimeMs: meta.mtimeMs,
  };
}

export function renderArtifactTable(
  metas: readonly ArtifactMetaLike[],
  opts?: { nowMs?: number; hotLimit?: number; activeIds?: string[]; includeHeader?: boolean },
): { table: string; shown: number; cold: number } {
  const nowMs = opts?.nowMs ?? Date.now();
  const hotLimit = Math.max(1, opts?.hotLimit ?? DEFAULT_HOT_LIMIT);
  const active = new Set(opts?.activeIds ?? []);
  if (metas.length === 0) return { table: '(no artifacts)', shown: 0, cold: 0 };

  const ordered = [...metas].sort((a, b) => {
    const aActive = active.has(a.alias) || active.has(a.artifactId);
    const bActive = active.has(b.alias) || active.has(b.artifactId);
    if (aActive !== bActive) return aActive ? -1 : 1;
    return b.mtimeMs - a.mtimeMs;
  });

  const hot = ordered.slice(0, hotLimit);
  const cold = ordered.length - hot.length;
  const rows: string[] = [];
  if (opts?.includeHeader !== false) rows.push('id|path|tok|scope|age|state');
  for (const meta of hot) {
    const row = toArtifactRow(meta, nowMs);
    rows.push(`${row.alias}|${row.path}|${row.tokens}|${row.scope}|${row.age}|${row.state}`);
  }
  if (cold > 0) rows.push(`+${cold} more (artifact_find)`);
  return { table: rows.join('\n'), shown: hot.length, cold };
}

export function collectSections(meta: ArtifactMetaLike, max = 40): ArtifactStatSection[] {
  return meta.sections.slice(0, max).map((s) => ({
    name: s.name,
    startLine: s.startLine,
    endLine: s.endLine,
  }));
}
