import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { ArtifactHandle, ArtifactInput, Bytes, SessionId } from '@shanhai/contracts';
import { newArtifactId } from '@shanhai/contracts';
import { sha256Hex } from '@shanhai/contracts/utils/sha256';
import {
  type ArtifactMeta,
  type ArtifactState,
  buildCoverage,
  deriveScope,
  estimateTokens,
  filterManifest,
  type ManifestQuery,
} from './artifact-manifest.ts';
import { ArtifactMetrics } from './artifact-metrics.ts';
import {
  buildSectionMap,
  type DocumentKind,
  detectDocumentKind,
  locateSection,
  type SectionRange,
  sectionNames,
} from './section-map.ts';

export interface ArtifactStoreOptions {
  baseDir: string;
  inlineThreshold: number;
  maxBytesPerSession: number;
  metrics?: ArtifactMetrics;
}

export interface PutHints {
  path?: string;
  source?: string;
  scope?: string;
  coverage?: string;
  kind?: DocumentKind;
  truncated?: boolean;
  totalLines?: number;
  state?: ArtifactState;
}

export interface PutResult {
  handle: ArtifactHandle;
  externalized: boolean;
  meta: ArtifactMeta;
}

export interface GcReport {
  removedFiles: number;
  reclaimedBytes: number;
}

export interface ArtifactReadOptions {
  offset?: number;
  limit?: number;
  section?: string;
  expectSha8?: string;
}

export interface ArtifactReadResult {
  content: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  digestOk: boolean;
  /** 当前文件真实摘要（前 8 位）；expectSha8 过期时可用于提示调用方刷新。 */
  actualSha8: string;
  hasMore: boolean;
  section?: SectionRange;
}

export class ArtifactNotFoundError extends Error {
  readonly artifactId: string;
  constructor(artifactId: string) {
    super(`artifact not found: ${artifactId}`);
    this.name = 'ArtifactNotFoundError';
    this.artifactId = artifactId;
  }
}

export class ArtifactSectionNotFoundError extends Error {
  readonly section: string;
  readonly available: string[];
  constructor(section: string, available: string[]) {
    super(`section not found: ${section}`);
    this.name = 'ArtifactSectionNotFoundError';
    this.section = section;
    this.available = available;
  }
}

export class ArtifactStaleError extends Error {
  readonly expectedSha8: string;
  readonly actualSha8: string;
  constructor(expectedSha8: string, actualSha8: string) {
    super(`stale artifact: expected ${expectedSha8}, actual ${actualSha8}`);
    this.name = 'ArtifactStaleError';
    this.expectedSha8 = expectedSha8;
    this.actualSha8 = actualSha8;
  }
}

const META_SUFFIX = '.meta.json';
const META_CACHE_LIMIT = 512;

export class ArtifactStore {
  private readonly opts: ArtifactStoreOptions;
  private readonly metaCache = new Map<string, ArtifactMeta>();
  private readonly aliasSeq = new Map<string, number>();
  private readonly active = new Map<string, string[]>();
  readonly metrics: ArtifactMetrics;

  constructor(opts: ArtifactStoreOptions) {
    this.opts = opts;
    this.metrics = opts.metrics ?? new ArtifactMetrics();
  }

  async put(input: ArtifactInput, hints?: PutHints): Promise<PutResult> {
    const id = newArtifactId();
    const bytes = Buffer.byteLength(input.content, 'utf-8');
    const lines = countLines(input.content);
    const sha = sha256Hex(input.content);
    const path = this.filePath(input.sessionId, id, input.mimeType);

    const externalized = bytes > this.opts.inlineThreshold || lines > 200;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, input.content, 'utf-8');

    const kind = hints?.kind ?? detectDocumentKind(hints?.path ?? input.toolName, input.content);
    const sectionMap = buildSectionMap(input.content, kind);
    const alias = this.nextAlias(input.sessionId);
    const coverage =
      hints?.coverage !== undefined
        ? buildCoverage({ truncated: hints?.truncated ?? false, note: hints.coverage })
        : buildCoverage({
            truncated: hints?.truncated ?? false,
            totalLines: hints?.totalLines ?? lines,
            returnedLines: lines,
          });
    const meta: ArtifactMeta = {
      artifactId: id,
      alias,
      sessionId: input.sessionId,
      path: hints?.path ?? `${input.toolName}`,
      kind,
      toolName: input.toolName,
      source: hints?.source ?? input.toolName,
      scope: hints?.scope ?? deriveScope(input.content, kind, sectionMap.sections),
      ...(coverage !== undefined ? { coverage } : {}),
      tokens: estimateTokens(input.content),
      lines,
      bytes,
      sha8: sha.slice(0, 8),
      createdAtMs: Date.now(),
      mtimeMs: Date.now(),
      state: hints?.state ?? 'ok',
      sections: sectionMap.sections,
      sectionsTruncated: sectionMap.truncated,
    };
    this.writeMeta(meta);

    const handle: ArtifactHandle = {
      artifactId: id as unknown as ArtifactHandle['artifactId'],
      uri: `artifact://${id}`,
      totalBytes: bytes,
      totalLines: lines,
      preview: makePreview(input.toolName, input.content),
      summary: makeSummary(input.toolName, input.content),
      digest: { sha256: sha },
    };
    this.metrics.recordOutput(input.toolName, meta.tokens, externalized);
    return { handle, externalized, meta };
  }

  async get(
    artifactId: string,
    range?: { offset: number; limit: number },
    sessionId?: string,
  ): Promise<string> {
    const meta = this.loadMeta(artifactId, sessionId);
    const file = meta ? this.fileFor(meta) : this.findArtifactFile(artifactId);
    if (!file) throw new ArtifactNotFoundError(artifactId);
    const content = readFileSync(file, 'utf-8');
    if (!range) return content;
    const lines = content.split('\n');
    return lines.slice(range.offset, range.offset + range.limit).join('\n');
  }

  async read(
    artifactId: string,
    opts?: ArtifactReadOptions,
    sessionId?: string,
  ): Promise<ArtifactReadResult> {
    const meta = this.requireMeta(artifactId, sessionId);
    const file = this.fileFor(meta);
    if (!existsSync(file)) throw new ArtifactNotFoundError(artifactId);
    const full = readFileSync(file, 'utf-8');
    const actualSha8 = sha256Hex(full).slice(0, 8);
    const fileChanged = actualSha8 !== meta.sha8;
    if (fileChanged) {
      this.metrics.recordDigestMismatch();
      this.markStale(meta);
    }
    // expectSha8 是「按旧行号读错内容」的保护，不应该是硬失败：
    //   模型经常从旧响应里抄一个 sha8，硬报错会让本来可用的内容完全读不到。
    //   这里降级为 digestOk=false，由工具层把 actualSha8 和修复建议带给模型。
    const digestOk = !fileChanged && (!opts?.expectSha8 || opts.expectSha8 === actualSha8);

    const lines = full.split('\n');
    let startIdx = 0;
    let endIdx = lines.length;
    let section: SectionRange | undefined;
    if (opts?.section) {
      const found = locateSection(meta.sections, opts.section);
      if (!found) {
        throw new ArtifactSectionNotFoundError(opts.section, sectionNames(meta.sections, 30));
      }
      section = found;
      startIdx = found.startLine - 1;
      endIdx = found.endLine;
      this.metrics.recordSectionRead();
    }
    const offset = opts?.offset ?? 0;
    const limit = opts?.limit ?? endIdx - startIdx;
    const from = startIdx + Math.max(0, offset);
    const to = Math.min(endIdx, from + Math.max(0, limit));
    const content = lines.slice(from, to).join('\n');
    this.metrics.recordReadBack(estimateTokens(content));
    this.markActive(meta.sessionId, meta.alias);
    return {
      content,
      startLine: from + 1,
      endLine: Math.max(from + 1, to),
      totalLines: lines.length,
      digestOk,
      actualSha8,
      hasMore: to < endIdx,
      ...(section ? { section } : {}),
    };
  }

  async search(
    artifactId: string,
    pattern: string,
    maxHits: number,
    sessionId?: string,
  ): Promise<Array<{ line: number; text: string }>> {
    const content = await this.get(artifactId, undefined, sessionId);
    const re = new RegExp(pattern, 'gm');
    const out: Array<{ line: number; text: string }> = [];
    let line = 1;
    let last = 0;
    for (const m of content.matchAll(re)) {
      if (m.index === undefined) break;
      while (last < m.index) {
        if (content[last] === '\n') line += 1;
        last += 1;
      }
      out.push({ line, text: m[0] });
      if (out.length >= maxHits) break;
    }
    return out;
  }

  stat(artifactId: string, sessionId?: string): ArtifactMeta {
    this.metrics.recordStat();
    return this.requireMeta(artifactId, sessionId);
  }

  list(sessionId?: string): ArtifactMeta[] {
    const sessions = sessionId ? [sessionId] : this.sessionDirs();
    const out: ArtifactMeta[] = [];
    for (const sid of sessions) {
      out.push(...this.readSessionMetas(sid));
    }
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  find(query: ManifestQuery, sessionId?: string): ArtifactMeta[] {
    this.metrics.recordFind();
    return filterManifest(this.list(sessionId), query);
  }

  verify(artifactId: string, sha8: string): boolean {
    const meta = this.loadMeta(artifactId);
    if (!meta) return false;
    const file = this.fileFor(meta);
    if (!existsSync(file)) return false;
    const actual = sha256Hex(readFileSync(file, 'utf-8')).slice(0, 8);
    return actual === sha8;
  }

  markActive(sessionId: string, idOrAlias: string): void {
    const meta = this.loadMeta(idOrAlias, sessionId);
    const key = meta?.alias ?? idOrAlias;
    const list = this.active.get(sessionId) ?? [];
    const next = [key, ...list.filter((x) => x !== key)].slice(0, 12);
    this.active.set(sessionId, next);
  }

  activeIds(sessionId: string): string[] {
    return [...(this.active.get(sessionId) ?? [])];
  }

  async gc(sessionIds?: SessionId[]): Promise<GcReport> {
    if (!existsSync(this.opts.baseDir)) return { removedFiles: 0, reclaimedBytes: 0 };
    const report: GcReport = { removedFiles: 0, reclaimedBytes: 0 };
    for (const sid of readdirSync(this.opts.baseDir)) {
      if (sessionIds && !sessionIds.includes(sid as SessionId)) continue;
      const partial = this.gcSessionDir(join(this.opts.baseDir, sid));
      report.removedFiles += partial.removedFiles;
      report.reclaimedBytes += partial.reclaimedBytes;
    }
    return report;
  }

  filePath(sessionId: string, artifactId: string, mimeType: string): string {
    const ext = mimeType === 'application/json' ? 'json' : mimeType === 'image/png' ? 'png' : 'txt';
    return join(this.opts.baseDir, sessionId, `${artifactId}.${ext}`);
  }

  private gcSessionDir(dir: string): GcReport {
    const report: GcReport = { removedFiles: 0, reclaimedBytes: 0 };
    if (!existsSync(dir)) return report;
    const files = readdirSync(dir).filter((f) => !f.endsWith(META_SUFFIX));
    let total = measureDirBytes(dir, readdirSync(dir));
    if (total <= this.opts.maxBytesPerSession) return report;
    for (const path of sortPathsByMtimeAsc(dir, files)) {
      if (total <= this.opts.maxBytesPerSession) break;
      const reclaimed = removeFileSafely(path);
      if (reclaimed === null) continue;
      removeMetaSibling(path);
      total -= reclaimed;
      report.removedFiles += 1;
      report.reclaimedBytes += reclaimed;
    }
    return report;
  }

  private fileFor(meta: ArtifactMeta): string {
    const dir = join(this.opts.baseDir, meta.sessionId);
    for (const ext of ['txt', 'json', 'png']) {
      const candidate = join(dir, `${meta.artifactId}.${ext}`);
      if (existsSync(candidate)) return candidate;
    }
    return join(dir, `${meta.artifactId}.txt`);
  }

  private findArtifactFile(artifactId: string): string | null {
    if (!existsSync(this.opts.baseDir)) return null;
    for (const sid of readdirSync(this.opts.baseDir)) {
      for (const ext of ['txt', 'json', 'png']) {
        const candidate = join(this.opts.baseDir, sid, `${artifactId}.${ext}`);
        if (existsSync(candidate)) return candidate;
      }
    }
    return null;
  }

  private requireMeta(idOrAlias: string, sessionId?: string): ArtifactMeta {
    const meta = this.loadMeta(idOrAlias, sessionId);
    if (!meta) throw new ArtifactNotFoundError(idOrAlias);
    return meta;
  }

  private loadMeta(idOrAlias: string, sessionId?: string): ArtifactMeta | null {
    const cached = this.metaCache.get(idOrAlias);
    if (cached) return cached;
    for (const meta of this.metaCache.values()) {
      if (meta.alias === idOrAlias && (sessionId === undefined || meta.sessionId === sessionId)) {
        return meta;
      }
    }
    const sessions = sessionId ? [sessionId] : this.sessionDirs();
    for (const sid of sessions) {
      const byId = join(this.opts.baseDir, sid, `${idOrAlias}${META_SUFFIX}`);
      if (existsSync(byId)) {
        const meta = parseMeta(readFileSync(byId, 'utf-8'));
        if (meta) {
          this.cacheMeta(meta);
          return meta;
        }
      }
      for (const meta of this.readSessionMetas(sid)) {
        if (meta.alias === idOrAlias) {
          this.cacheMeta(meta);
          return meta;
        }
      }
    }
    return null;
  }

  private readSessionMetas(sessionId: string): ArtifactMeta[] {
    const dir = join(this.opts.baseDir, sessionId);
    if (!existsSync(dir)) return [];
    const out: ArtifactMeta[] = [];
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(META_SUFFIX)) continue;
      const meta = parseMeta(readFileSync(join(dir, file), 'utf-8'));
      if (meta) {
        this.cacheMeta(meta);
        out.push(meta);
      }
    }
    return out;
  }

  private cacheMeta(meta: ArtifactMeta): void {
    if (this.metaCache.size >= META_CACHE_LIMIT) {
      const oldest = this.metaCache.keys().next().value;
      if (oldest !== undefined) this.metaCache.delete(oldest);
    }
    this.metaCache.set(meta.artifactId, meta);
  }

  private writeMeta(meta: ArtifactMeta): void {
    const dir = join(this.opts.baseDir, meta.sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${meta.artifactId}${META_SUFFIX}`), JSON.stringify(meta), 'utf-8');
    this.cacheMeta(meta);
  }

  private markStale(meta: ArtifactMeta): void {
    if (meta.state === 'stale') return;
    this.writeMeta({ ...meta, state: 'stale' });
  }

  private nextAlias(sessionId: string): string {
    let seq = this.aliasSeq.get(sessionId);
    if (seq === undefined) {
      seq = this.countMetaFiles(sessionId);
    }
    const next = seq + 1;
    this.aliasSeq.set(sessionId, next);
    return `a${next}`;
  }

  private countMetaFiles(sessionId: string): number {
    const dir = join(this.opts.baseDir, sessionId);
    if (!existsSync(dir)) return 0;
    return readdirSync(dir).filter((f) => f.endsWith(META_SUFFIX)).length;
  }

  private sessionDirs(): string[] {
    if (!existsSync(this.opts.baseDir)) return [];
    return readdirSync(this.opts.baseDir).filter((name) => {
      try {
        return statSync(join(this.opts.baseDir, name)).isDirectory();
      } catch {
        return false;
      }
    });
  }
}

function parseMeta(raw: string): ArtifactMeta | null {
  try {
    const parsed = JSON.parse(raw) as Partial<ArtifactMeta>;
    if (typeof parsed.artifactId !== 'string' || typeof parsed.sessionId !== 'string') return null;
    return {
      artifactId: parsed.artifactId,
      alias: typeof parsed.alias === 'string' ? parsed.alias : parsed.artifactId.slice(0, 8),
      sessionId: parsed.sessionId,
      path: typeof parsed.path === 'string' ? parsed.path : '',
      kind: parsed.kind ?? 'text',
      toolName: typeof parsed.toolName === 'string' ? parsed.toolName : 'unknown',
      source: typeof parsed.source === 'string' ? parsed.source : '',
      scope: typeof parsed.scope === 'string' ? parsed.scope : '',
      ...(typeof parsed.coverage === 'string' ? { coverage: parsed.coverage } : {}),
      tokens: typeof parsed.tokens === 'number' ? parsed.tokens : 0,
      lines: typeof parsed.lines === 'number' ? parsed.lines : 0,
      bytes: typeof parsed.bytes === 'number' ? parsed.bytes : 0,
      sha8: typeof parsed.sha8 === 'string' ? parsed.sha8 : '',
      createdAtMs: typeof parsed.createdAtMs === 'number' ? parsed.createdAtMs : 0,
      mtimeMs: typeof parsed.mtimeMs === 'number' ? parsed.mtimeMs : 0,
      state: parsed.state ?? 'ok',
      sections: Array.isArray(parsed.sections) ? parsed.sections : [],
      sectionsTruncated: parsed.sectionsTruncated === true,
    };
  } catch {
    return null;
  }
}

function removeMetaSibling(path: string): void {
  const base = path.replace(/\.(txt|json|png)$/, '');
  try {
    unlinkSync(`${base}${META_SUFFIX}`);
  } catch {
    // meta 可能不存在
  }
}

function measureDirBytes(dir: string, files: string[]): number {
  let total = 0;
  for (const f of files) {
    try {
      total += statSync(join(dir, f)).size;
    } catch {
      // skip
    }
  }
  return total;
}

function sortPathsByMtimeAsc(dir: string, files: string[]): string[] {
  return files
    .map((f) => ({ path: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => a.mtime - b.mtime)
    .map((e) => e.path);
}

function removeFileSafely(path: string): number | null {
  try {
    const size = statSync(path).size;
    unlinkSync(path);
    return size;
  } catch {
    return null;
  }
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let n = 1;
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') n += 1;
  return n;
}

function makePreview(toolName: string, text: string): string {
  // §context-grep：grep 的 artifact 内容是 JSON；直接取前 12 行只会看到
  //   `{"hits":[{"file":...` 这样的噪音。这里按文件聚合前 8 条命中行。
  if (toolName === 'grep') {
    const payload = parseGrepArtifactPayload(text);
    if (payload !== null) {
      const hits = payload.hits.filter((h) => h.isContext !== true);
      const shown = hits.slice(0, 8).map((h) => {
        const line = h.text.length > 160 ? `${h.text.slice(0, 160)}…` : h.text;
        return `${h.file}:${h.line}: ${line}`;
      });
      const omitted = hits.length - shown.length;
      return `${shown.join('\n')}${
        omitted > 0 ? `\n...(${omitted} more hits; use artifact_read to fetch full output)` : ''
      }`;
    }
  }
  const lines = text.split('\n');
  const head = lines.slice(0, 12).join('\n');
  const tail = lines.slice(-4).join('\n');
  if (lines.length <= 16) return head;
  return `${head}\n...[truncated]...\n${tail}`;
}

interface GrepArtifactHit {
  file: string;
  line: number;
  text: string;
  isContext?: boolean;
}

interface GrepArtifactPayload {
  hits: GrepArtifactHit[];
  totalMatches?: number;
  hasMore: boolean;
}

function parseGrepArtifactPayload(content: string): GrepArtifactPayload | null {
  const trimmed = content.trimStart();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const rawHits = parsed['hits'];
    if (!Array.isArray(rawHits)) return null;
    const hits: GrepArtifactHit[] = [];
    for (const raw of rawHits) {
      if (raw === null || typeof raw !== 'object') continue;
      const h = raw as Record<string, unknown>;
      if (typeof h['file'] !== 'string' || typeof h['line'] !== 'number') continue;
      hits.push({
        file: h['file'],
        line: h['line'],
        text: typeof h['text'] === 'string' ? h['text'] : '',
        ...(h['isContext'] === true ? { isContext: true } : {}),
      });
    }
    if (hits.length === 0) return null;
    return {
      hits,
      ...(typeof parsed['totalMatches'] === 'number'
        ? { totalMatches: parsed['totalMatches'] }
        : {}),
      hasMore: parsed['hasMore'] === true,
    };
  } catch {
    return null;
  }
}

function makeSummary(toolName: string, content: string): string {
  const bytes = Buffer.byteLength(content, 'utf-8');
  const lines = countLines(content);
  if (toolName === 'grep') {
    const payload = parseGrepArtifactPayload(content);
    if (payload !== null) {
      const hits = payload.hits.filter((h) => h.isContext !== true);
      const files = new Set(hits.map((h) => h.file));
      const parts = [`grep: ${hits.length} hits in ${files.size} files`];
      if (payload.totalMatches !== undefined) parts.push(`totalMatches=${payload.totalMatches}`);
      if (payload.hasMore) parts.push('hasMore=true (use offset/maxResults for next page)');
      parts.push(`bytes=${bytes}`);
      return parts.join('; ');
    }
    // legacy line-oriented fallback（非 JSON 形态）
    const hits = (content.match(/^/gm) ?? []).length;
    const files = new Set<string>();
    for (const line of content.split('\n')) {
      const m = /^([^:]+):/.exec(line);
      if (m?.[1]) files.add(m[1]);
    }
    return `grep 命中 ${hits} 处，分布于 ${files.size} 个文件；bytes=${bytes}`;
  }
  if (toolName === 'read_file') {
    return `read_file: ${lines} 行, ${bytes} bytes`;
  }
  if (toolName === 'run_command') {
    return `shell: ${lines} 行输出，${bytes} bytes`;
  }
  return `${toolName}: ${lines} 行, ${bytes} bytes`;
}

export function externalizationDecision(
  bytes: Bytes,
  lines: number,
  inlineThreshold: number,
): boolean {
  return bytes > inlineThreshold || lines > 200;
}
