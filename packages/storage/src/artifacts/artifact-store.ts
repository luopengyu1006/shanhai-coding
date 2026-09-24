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
import { newArtifactId, sha256Hex } from '@shanhai/contracts';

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
    if (externalized) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, input.content, 'utf-8');
    }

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
    let removed = 0;
    let reclaimed = 0;
    if (!existsSync(this.opts.baseDir)) return { removedFiles: 0, reclaimedBytes: 0 };
    const subs = readdirSync(this.opts.baseDir);
    for (const sid of subs) {
      if (sessionIds && !sessionIds.includes(sid as SessionId)) continue;
      const dir = join(this.opts.baseDir, sid);
      if (!existsSync(dir)) continue;
      const files = readdirSync(dir);
      let total = 0;
      for (const f of files) {
        const p = join(dir, f);
        try {
          total += statSync(p).size;
        } catch {
          // skip
        }
      }
      if (total > this.opts.maxBytesPerSession) {
        const sorted = files
          .map((f) => ({ f, path: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs }))
          .sort((a, b) => a.mtime - b.mtime);
        for (const e of sorted) {
          try {
            const sz = statSync(e.path).size;
            unlinkSync(e.path);
            reclaimed += sz;
            removed += 1;
            total -= sz;
            if (total <= this.opts.maxBytesPerSession) break;
          } catch {
            // skip
          }
        }
      }
    }
    return { removedFiles: removed, reclaimedBytes: reclaimed };
  }

  filePath(sessionId: string, artifactId: string, mimeType: string): string {
    const ext = mimeType === 'application/json' ? 'json' : mimeType === 'image/png' ? 'png' : 'txt';
    return join(this.opts.baseDir, sessionId, `${artifactId}.${ext}`);
  }

  private findArtifactFile(artifactId: string): string | null {
    if (!existsSync(this.opts.baseDir)) return null;
    for (const sid of readdirSync(this.opts.baseDir)) {
      const candidate = join(this.opts.baseDir, sid, `${artifactId}.txt`);
      if (existsSync(candidate)) return candidate;
      const cand2 = join(this.opts.baseDir, sid, `${artifactId}.json`);
      if (existsSync(cand2)) return cand2;
    }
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
