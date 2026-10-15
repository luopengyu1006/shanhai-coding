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

export interface ArtifactStoreOptions {
  baseDir: string;
  inlineThreshold: number;
  maxBytesPerSession: number;
}

export interface PutResult {
  handle: ArtifactHandle;
  externalized: boolean;
}

export interface GcReport {
  removedFiles: number;
  reclaimedBytes: number;
}

export class ArtifactStore {
  private readonly opts: ArtifactStoreOptions;

  constructor(opts: ArtifactStoreOptions) {
    this.opts = opts;
  }

  async put(input: ArtifactInput): Promise<PutResult> {
    const id = newArtifactId();
    const bytes = Buffer.byteLength(input.content, 'utf-8');
    const lines = countLines(input.content);
    const sha = sha256Hex(input.content);
    const path = this.filePath(input.sessionId, id, input.mimeType);

    const externalized = bytes > this.opts.inlineThreshold || lines > 200;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, input.content, 'utf-8');

    const preview = makePreview(input.content);
    const summary = makeSummary(input.toolName, input.content);

    const handle: ArtifactHandle = {
      artifactId: id as unknown as ArtifactHandle['artifactId'],
      uri: `artifact://${id}`,
      totalBytes: bytes,
      totalLines: lines,
      preview,
      summary,
      digest: { sha256: sha },
    };
    return { handle, externalized };
  }

  async get(artifactId: string, range?: { offset: number; limit: number }): Promise<string> {
    const file = this.findArtifactFile(artifactId);
    if (!file) throw new Error(`artifact not found: ${artifactId}`);
    const content = readFileSync(file, 'utf-8');
    if (!range) return content;
    const lines = content.split('\n');
    return lines.slice(range.offset, range.offset + range.limit).join('\n');
  }

  async search(
    artifactId: string,
    pattern: string,
    maxHits: number,
  ): Promise<Array<{ line: number; text: string }>> {
    const content = await this.get(artifactId);
    const re = new RegExp(pattern, 'gm');
    const out: Array<{ line: number; text: string }> = [];
    let line = 1;
    let last = 0;
    for (const m of content.matchAll(re)) {
      if (m.index === undefined) break;
      while (last < m.index && content[last] !== '\n') {
        if (content[last] === '\n') line += 1;
        last += 1;
      }
      out.push({ line, text: m[0] });
      if (out.length >= maxHits) break;
    }
    return out;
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

  // 单会话目录的配额回收：仅当目录总字节超过 maxBytesPerSession 时，
  // 按 mtime 由旧到新逐个删除，直到回落至配额内。
  private gcSessionDir(dir: string): GcReport {
    const report: GcReport = { removedFiles: 0, reclaimedBytes: 0 };
    if (!existsSync(dir)) return report;
    const files = readdirSync(dir);
    let total = measureDirBytes(dir, files);
    if (total <= this.opts.maxBytesPerSession) return report;
    for (const path of sortPathsByMtimeAsc(dir, files)) {
      if (total <= this.opts.maxBytesPerSession) break;
      const reclaimed = removeFileSafely(path);
      if (reclaimed === null) continue;
      total -= reclaimed;
      report.removedFiles += 1;
      report.reclaimedBytes += reclaimed;
    }
    return report;
  }

  filePath(sessionId: string, artifactId: string, mimeType: string): string {
    const ext = mimeType === 'application/json' ? 'json' : mimeType === 'image/png' ? 'png' : 'txt';
    return join(this.opts.baseDir, sessionId, `${artifactId}.${ext}`);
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

function makePreview(text: string): string {
  const lines = text.split('\n');
  const head = lines.slice(0, 12).join('\n');
  const tail = lines.slice(-4).join('\n');
  if (lines.length <= 16) return head;
  return `${head}\n...[truncated]...\n${tail}`;
}

function makeSummary(toolName: string, content: string): string {
  const lines = countLines(content);
  const bytes = Buffer.byteLength(content, 'utf-8');
  if (toolName === 'grep') {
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
