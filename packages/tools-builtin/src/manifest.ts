import type {
  FailureRecoveryHint,
  ShanhaiError,
  TodoListItem,
  TodoPatchItemInput,
  TodoProgress,
  Tool,
  ToolEffect,
  ToolErrorPayload,
  ToolExample,
  ToolManifest,
  ToolOutputMeta,
  ToolResultContent,
  ToolServices,
  ViewEnvelope,
} from '@shanhai/contracts';
import { asArtifactId } from '@shanhai/contracts';

/** 构造统一的 ToolErrorPayload（避免每个工具重复对象字面量）。 */
export function mkToolError(payload: ToolErrorPayload): ToolErrorPayload {
  return payload;
}

/** 把 ToolErrorPayload 挂到 ShanhaiError.details（用稳定 key，避免字符串拼接漂移）。 */
export function withToolError(err: ShanhaiError, payload: ToolErrorPayload): ShanhaiError {
  if (err.details) {
    (err.details as Record<string, unknown>)[TOOL_ERROR_DETAIL_KEY] = payload;
  } else {
    // ShanhaiErrorInit.details 是 readonly；构造时直接传入。
    Object.assign(err, { details: { [TOOL_ERROR_DETAIL_KEY]: payload } });
  }
  return err;
}

/** 与 contracts.TOOL_ERROR_PAYLOAD_KEY 同义；本地化常量避免循环。 */
export const TOOL_ERROR_DETAIL_KEY = 'toolError';

/** 构造一个空的输出 meta（绝大多数 builtin 工具的默认起点）。 */
export function emptyMeta(): ToolOutputMeta {
  return { truncated: false };
}

export function truncatedMeta(opts: {
  totalItems: number;
  returnedItems: number;
  nextAction: string;
  artifactId?: string;
}): ToolOutputMeta {
  return {
    truncated: true,
    totalItems: opts.totalItems,
    returnedItems: opts.returnedItems,
    nextAction: opts.nextAction,
    ...(opts.artifactId ? { artifactId: opts.artifactId } : {}),
  };
}

/**
 * Strict schema for path-like fields. Rejects empty / leading-tilde /
 * workspaceRoot-prefixed paths (LLMs frequently write those by reflex).
 * Accepts POSIX / Windows drive / UNC share / relative.
 */
export function pathSchema(opts?: { fileOnly?: boolean; description?: string }): {
  type: 'string';
  minLength: number;
  pattern: string;
  description: string;
} {
  const pattern = opts?.fileOnly
    ? '^(/|[A-Za-z]:[/\\\\]|\\\\.|[^/\\\\]).*[^/\\\\]$'
    : '^(/|[A-Za-z]:[/\\\\]|\\\\.|[^/\\\\]).*$';
  return {
    type: 'string',
    minLength: 1,
    pattern,
    description:
      opts?.description ?? '工作区内绝对或相对路径；相对路径会以 ctx.workspaceRoot 为基准',
  };
}

/** shell 命令字段 schema：minLength + 至少 1 字符 + 不允许纯空白 */
export function commandSchema(opts?: { description?: string }): {
  type: 'string';
  minLength: 1;
  pattern: string;
  description: string;
} {
  return {
    type: 'string',
    minLength: 1,
    // 拒绝纯空白 / 控制字符；允许管道 / 重定向 / &&
    pattern: '^\\s*\\S.*$',
    description: opts?.description ?? '完整 shell 命令（含管道 / 重定向 / && 等）',
  };
}

/** glob pattern schema：限制字符集避免错写为 regex */
export function globPatternSchema(): {
  type: 'string';
  minLength: number;
  pattern: string;
  description: string;
} {
  return {
    type: 'string',
    minLength: 1,
    // glob 字符集：** * ? [] {} ；不允许 : / 等（防止路径里夹 glob）
    pattern: '^[\\w.*?\\[\\]{}/\\\\-]+$',
    description: 'glob 模式（** / * / ? / [] / {}），如 "**/*.ts"',
  };
}

/** grep pattern schema：必须有内容，不允许空字符串 */
export function grepPatternSchema(): {
  type: 'string';
  minLength: number;
  description: string;
} {
  return {
    type: 'string',
    minLength: 1,
    description: 'ripgrep 正则（默认大小写敏感；caseInsensitive=true 时忽略大小写）',
  };
}

/**
 * sharpenDescription() - canonicalize description / whenToUse / whenNotToUse
 * so every manifest answers: what, when, when-not.
 */
export function sharpenDescription(opts: {
  what: string;
  whenToUse: string[];
  whenNotToUse: string[];
  invariants?: string[];
}): { description: string; whenToUse: string; whenNotToUse: string } {
  const lines: string[] = [];
  lines.push(opts.what);
  if (opts.invariants && opts.invariants.length > 0) {
    lines.push(`约束：${opts.invariants.join('；')}。`);
  }
  lines.push(`适用：${opts.whenToUse.slice(0, 5).join('；')}。`);
  lines.push(`不适用：${opts.whenNotToUse.slice(0, 5).join('；')}。`);
  const description = lines.join(' ');
  return {
    description,
    whenToUse: opts.whenToUse[0] ?? opts.what,
    whenNotToUse: opts.whenNotToUse.slice(0, 3).join('；'),
  };
}

export interface ReadFileInput {
  path: string;
  offset?: number;
  limit?: number;
}

export interface ReadFileOutput {
  content: string;
  totalLines: number;
  totalBytes: number;
  /** 读到的内容的稳定 hash（sha256 hex，前 16 字符）；供 write_file / search_replace 冲突检测。 */
  contentHash: string;
  artifactId?: string;
  meta: ToolOutputMeta;
}

export interface WriteFileInput {
  path: string;
  content: string;
  /** 可选：read_file 返回的 contentHash，用于检测外部修改导致的覆盖冲突。 */
  expectedContentHash?: string;
}

export interface WriteFileOutput {
  bytes: number;
  lines: number;
  /** 写完后立即重算的 contentHash，模型可保留以备后续 edit。 */
  contentHash: string;
  meta: ToolOutputMeta;
}

export interface SearchReplaceInput {
  path: string;
  oldString: string;
  newString: string;
  replaceAll?: boolean;
  /** 可选：read_file 返回的 contentHash。detect 冲突。 */
  expectedContentHash?: string;
}

export interface SearchReplaceOutput {
  replacements: number;
  diffPreview: string;
  /** 替换后的内容 hash；模型可保留以备后续 edit。 */
  contentHash: string;
  /** 当 oldString 找不到时，给出的最相似行候选（最多 5 条）。 */
  suggestions?: Array<{ line: number; snippet: string; similarity: number }>;
  meta: ToolOutputMeta;
}

export interface ListDirInput {
  path: string;
  depth?: number;
  ignore?: string[];
}

export interface ListDirOutput {
  entries: Array<{ path: string; type: 'file' | 'dir'; size: number }>;
  meta: ToolOutputMeta;
}

export interface GlobInput {
  pattern: string;
  path?: string;
}

export interface GlobOutput {
  files: Array<{ path: string; mtimeMs: number }>;
  meta: ToolOutputMeta;
}

export interface GrepInput {
  pattern: string;
  path?: string;
  /** 文件 glob 过滤；可传单个字符串或数组，`!` 前缀表示排除 */
  glob?: string | string[];
  caseInsensitive?: boolean;
  /** 按字面量而非正则匹配（搜 `foo(` / `a.b` 等含元字符的串） */
  fixedStrings?: boolean;
  /** 命中行前后附带的上下文行数（0..10） */
  contextLines?: number;
  /** 跳过前 N 条命中（分页；配 meta.nextAction 使用） */
  offset?: number;
  maxResults?: number;
}

export interface GrepHit {
  file: string;
  line: number;
  column: number;
  text: string;
  /** true = 上下文行（非命中行） */
  isContext?: boolean;
}

export interface GrepOutput {
  hits: GrepHit[];
  /** 本次返回的命中行数（不含上下文行） */
  totalHits: number;
  /** 完整扫描时的真实命中总数（rg --stats）；截断时为 undefined */
  totalMatches?: number;
  /** 是否还有下一页（可配 offset 继续取） */
  hasMore: boolean;
  meta: ToolOutputMeta;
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
  meta: ToolOutputMeta;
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
  meta: ToolOutputMeta;
}

export type RunCommandShell = 'auto' | 'cmd' | 'powershell' | 'bash' | 'sh';

export interface RunCommandInput {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  blocking?: boolean;
  /** 显式指定 shell 方言；auto 按平台 / 命令内容选择。 */
  shell?: RunCommandShell;
}

export interface RunCommandOutput {
  exitCode: number;
  /** stdout 可能被截断并外部化为 artifactId（见 meta.truncated）。 */
  stdout: string;
  stderr: string;
  durationMs: number;
  /**
   * S1: blocking=false 时返回子进程 OS PID，供后续 ps / kill 使用。
   *   之前用 `artifactId?: 'pid:xxx'` 字符串拼，LLM 会误用 artifact_read 读它。
   *   拆出独立 processId 字段后类型上不可能互串。
   *   注意：当前 backend 不在 terminal registry 中挂载，pid 仅供 OS 命令查询；
   *   后续 W4-B3 会把后台分支 delegate 到 terminal_create 复用 registry。
   */
  processId?: number;
  /**
   * stdout/stderr 截断外化时是 artifact id（可通过 artifact_read 取回）。
   * 不会与 processId 同义同时出现。
   */
  artifactId?: string;
  meta: ToolOutputMeta;
}

export interface TodoItem {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
  priority: 'low' | 'medium' | 'high';
}

export interface TodoWriteInput {
  items: TodoItem[];
  /**
   * 缺省 false：items 只覆盖「工作集」（pending / in_progress），已完成/已取消项作为历史保留，
   *   避免模型看不到已完成项时回写把它们静默删掉。
   * true：连同历史一起清空（真正的全量覆盖）。
   */
  pruneCompleted?: boolean;
}

export interface TodoWriteOutput {
  /** 本次写入的工作集条目数（不含保留的历史项） */
  count: number;
  /** 写入后全量统计（含保留的已完成 / 已取消历史） */
  progress: TodoProgress;
  meta: ToolOutputMeta;
}

/** todo_read 无入参。 */
export type TodoReadInput = Record<string, never>;

export interface TodoReadOutput {
  /** 全量清单（pending / in_progress / completed / cancelled），按 position 排序 */
  items: TodoListItem[];
  progress: TodoProgress;
  meta: ToolOutputMeta;
}

/** todo_patch：按 id 增量改状态（不新建条目）。 */
export interface TodoPatchInput {
  patches: TodoPatchItemInput[];
}

export interface TodoPatchOutput {
  /** 实际更新的条目数 */
  updated: number;
  /** 更新后全量统计 */
  progress: TodoProgress;
  meta: ToolOutputMeta;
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
  /** 「其他（自行输入）」的自由文本：key = 问题下标（模型据此区分选项与用户原话） */
  custom?: Record<string, string>;
  meta: ToolOutputMeta;
}

export interface FinishRunInput {
  summary: string;
  status?: 'completed' | 'failed';
}

export interface FinishRunOutput {
  status: string;
  meta: ToolOutputMeta;
}

export interface ArtifactReadInput {
  artifactId: string;
  offset?: number;
  limit?: number;
  section?: string;
  expectSha8?: string;
  /**
   * 2026-11-18：一次读完整个 artifact（按 token 预算自动截断）。
   *   实测模型对 4592 行 / 54k tokens 的附件会碎片式读 7-10 次（每次 40-950 行），
   *   还乱跳 offset；给出「whole」让它一次拿全，减少轮次与重复。
   */
  whole?: boolean;
}

export interface ArtifactReadOutput {
  content: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  /**
   * 2026-11-18：本次返回的 token 估算 + 读完还差多少。
   *   实测模型对「行数」没有 token 直觉（950 行 ≈ 24k tokens），
   *   读 7-10 次把 120k tokens 灌进上下文。这里直接给预算信息。
   */
  tokensThisCall?: number;
  tokensRemaining?: number;
  /** whole=true 时是否因单次上限被截断（需要继续 offset 读）。 */
  truncatedByBudget?: boolean;
  /** 2026-11-18：section 与 offset 冲突被忽略时的说明。 */
  note?: string;
  digestOk: boolean;
  /** 当前 artifact 的真实 sha8；调用方下次可直接作为 expectSha8。 */
  sha8?: string;
  section?: string;
  hasMore: boolean;
  meta: ToolOutputMeta;
}

export interface ArtifactListInput {
  sessionId?: string;
  query?: string;
  hotLimit?: number;
}

export interface ArtifactListRow {
  id: string;
  alias: string;
  path: string;
  toolName: string;
  kind: string;
  tokens: number;
  totalBytes: number;
  scope: string;
  state: string;
  age: string;
  preview: string;
  summary: string;
}

export interface ArtifactListOutput {
  artifacts: ArtifactListRow[];
  table: string;
  cold: number;
  meta: ToolOutputMeta;
}

export interface ArtifactStatInput {
  artifactId: string;
}

export interface ArtifactStatSection {
  name: string;
  startLine: number;
  endLine: number;
}

export interface ArtifactStatOutput {
  artifactId: string;
  alias: string;
  kind: string;
  path: string;
  toolName: string;
  source: string;
  scope: string;
  coverage?: string;
  /**
   * 2026-11-18（附件实测）：source=attachment 时 path 只是原始文件名（display 用），
   * 模型曾据此去文件系统全盘找文件、最后误报「读不到附件」。
   * note 显式声明「不在文件系统、只能 artifact_read」，消除歧义。
   */
  note?: string;
  /** 2026-11-18：读取计划（多少行 / 单次建议多少行 / 约几次 / 顺序读的 offset）。 */
  readPlan?: string;
  tokens: number;
  lines: number;
  bytes: number;
  sha8: string;
  age: string;
  state: string;
  sections: ArtifactStatSection[];
  sectionsTruncated: boolean;
  meta: ToolOutputMeta;
}

export interface ArtifactFindInput {
  query?: string;
  pathPrefix?: string;
  state?: string;
  kind?: string;
  toolName?: string;
  limit?: number;
}

export interface ArtifactFindOutput {
  table: string;
  matched: number;
  cold: number;
  artifacts: ArtifactListRow[];
  /**
   * ADR-0088：给 UI 的结构化视图。
   *   pipeline 会把它剥离到 PipelineOutput.view，模型只看到上面的文本字段。
   */
  __view?: ViewEnvelope;
  meta: ToolOutputMeta;
}

export interface ReportProgressInput {
  label: string;
  done?: number;
  total?: number | null;
}

export interface ReportProgressOutput {
  emitted: boolean;
  meta: ToolOutputMeta;
}

export interface ScratchpadWriteInput {
  content: string;
}

export interface ScratchpadWriteOutput {
  written: boolean;
  meta: ToolOutputMeta;
}

/**
 * P1-8：在集合装配处为工具补 `requiredCapabilities`（硬依赖）。
 *   选择阶段会裁剪、执行前会 fail-fast；适用于「整组工具共享同一硬依赖」的场景
 *   （如 memory_* 全部依赖 ctx.services.memory），避免逐个 manifest 重复声明。
 */
export function withRequiredCapabilities(tool: Tool, ...caps: Array<keyof ToolServices>): Tool {
  return { ...tool, manifest: { ...tool.manifest, requiredCapabilities: [...caps] } };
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
  /** 调用样例，渲染进模型上下文帮模型少猜。 */
  examples?: ToolExample[];
  /** 失败恢复指引（按 ShanhaiError.code 路由）。 */
  failureRecovery?: FailureRecoveryHint[];
  /** 与本工具在语义上重叠 / 二选一的工具名。 */
  conflictsWith?: string[];
  /** 工具运行所需的 ctx.services 字段名（如 'retrieval' / 'memory'）。 */
  requiredCapabilities?: Array<keyof ToolServices>;
  /**
   * 声明式副作用（§11.1）。Guard 据此判定权限，不再猜 args 键名——
   *   目标路径在执行期才算出的工具（create_skill）必须声明，否则会被误判。
   */
  effects?: ToolEffect[];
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
    ...(opts.examples ? { examples: opts.examples } : {}),
    ...(opts.failureRecovery ? { failureRecovery: opts.failureRecovery } : {}),
    ...(opts.conflictsWith ? { conflictsWith: opts.conflictsWith } : {}),
    ...(opts.requiredCapabilities ? { requiredCapabilities: opts.requiredCapabilities } : {}),
    ...(opts.effects ? { effects: opts.effects } : {}),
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
