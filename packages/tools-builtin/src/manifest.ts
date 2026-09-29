import type { ToolManifest, ToolResultContent } from '@shanhai/contracts';
import { asArtifactId } from '@shanhai/contracts';

export interface ReadFileInput {
  path: string;
  offset?: number;
  limit?: number;
}

export interface ReadFileOutput {
  content: string;
  totalLines: number;
  totalBytes: number;
  artifactId?: string;
}

export interface WriteFileInput {
  path: string;
  content: string;
}

export interface WriteFileOutput {
  bytes: number;
  lines: number;
}

export interface SearchReplaceInput {
  path: string;
  oldString: string;
  newString: string;
  replaceAll?: boolean;
}

export interface SearchReplaceOutput {
  replacements: number;
  diffPreview: string;
}

export interface ListDirInput {
  path: string;
  depth?: number;
  ignore?: string[];
}

export interface ListDirOutput {
  entries: Array<{ path: string; type: 'file' | 'dir'; size: number }>;
}

export interface GlobInput {
  pattern: string;
  path?: string;
}

export interface GlobOutput {
  files: Array<{ path: string; mtimeMs: number }>;
}

export interface GrepInput {
  pattern: string;
  path?: string;
  glob?: string;
  caseInsensitive?: boolean;
  maxResults?: number;
}

export interface GrepHit {
  file: string;
  line: number;
  column: number;
  text: string;
}

export interface GrepOutput {
  hits: GrepHit[];
  totalHits: number;
}

export interface RetrievalSearchInput {
  query: string;
  topK?: number;
  /** §8.3 最小相似度阈值；缺省 0..1 全留 */
  minScore?: number;
  projectKey?: string;
}

export interface RetrievalSearchOutput {
  hits: Array<{
    id: string;
    filePath: string;
    startLine: number;
    endLine: number;
    snippet: string;
    score: number;
  }>;
  totalHits: number;
  /** §5.6.4 semantic channel 状态；enabled=false 时 hits=[]（与 degrade 语义一致） */
  channelEnabled: boolean;
}

export interface FileInfoInput {
  path: string;
}

export interface FileInfoOutput {
  size: number;
  mtimeMs: number;
  isBinary: boolean;
  lines: number;
  encoding: string;
}

export interface RunCommandInput {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  blocking?: boolean;
}

export interface RunCommandOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  artifactId?: string;
}

export interface TodoItem {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  priority: 'low' | 'medium' | 'high';
}

export interface TodoWriteInput {
  items: TodoItem[];
}

export interface TodoWriteOutput {
  count: number;
}

export interface AskUserInput {
  questions: Array<{
    question: string;
    header: string;
    options: Array<{ label: string; description: string }>;
    multiSelect: boolean;
  }>;
}

export interface AskUserOutput {
  answers: Record<string, string>;
}

export interface FinishRunInput {
  summary: string;
  status?: 'completed' | 'failed';
}

export interface FinishRunOutput {
  status: string;
}

export interface ArtifactReadInput {
  artifactId: string;
  offset?: number;
  limit?: number;
}

export interface ArtifactReadOutput {
  content: string;
  totalLines: number;
}

export interface ArtifactListInput {
  sessionId?: string;
}

export interface ArtifactListOutput {
  artifacts: Array<{
    id: string;
    toolName: string;
    totalBytes: number;
    preview: string;
    summary: string;
  }>;
}

export interface ReportProgressInput {
  label: string;
  done?: number;
  total?: number | null;
}

export interface ReportProgressOutput {
  emitted: boolean;
}

export interface ScratchpadWriteInput {
  content: string;
}

export interface ScratchpadWriteOutput {
  written: boolean;
}

export function makeManifest<_T>(opts: {
  name: string;
  title: string;
  description: string;
  whenToUse: string;
  whenNotToUse?: string;
  permission: 'read' | 'write' | 'execute' | 'destructive';
  stages: ToolManifest['stages'];
  tags: string[];
  concurrencySafe: boolean;
  externalizesResult?: boolean;
  origin: ToolManifest['origin'];
  cost: ToolManifest['cost'];
  schema: unknown;
}): ToolManifest {
  return {
    name: opts.name,
    version: '1.0.0',
    title: opts.title,
    description: opts.description,
    whenToUse: opts.whenToUse,
    ...(opts.whenNotToUse ? { whenNotToUse: opts.whenNotToUse } : {}),
    inputSchema: opts.schema,
    permission: opts.permission,
    cost: opts.cost,
    stages: opts.stages,
    tags: opts.tags,
    concurrencySafe: opts.concurrencySafe,
    externalizesResult: opts.externalizesResult ?? false,
    timeoutMs: 30_000,
    retryable: false,
    maxRetries: 0,
    requires: [],
    origin: opts.origin,
    cacheable: false,
    schemaTokens: 0,
  };
}

export function inlineResult(content: string): ToolResultContent {
  return { kind: 'inline', text: content };
}

export function externalizedRef(args: {
  artifactId: string;
  summary: string;
  preview: string;
  totalBytes: number;
}): ToolResultContent {
  return {
    kind: 'externalized',
    artifactId: asArtifactId(args.artifactId),
    summary: args.summary,
    preview: args.preview,
    totalBytes: args.totalBytes,
  };
}
