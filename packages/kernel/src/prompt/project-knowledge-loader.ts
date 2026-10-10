// J-1 / ADR-0033 · L1.1：项目知识装载器（system.project 段）。
//   §5.4 / §19 M3-09：项目知识（AGENTS.md + .shanhai/rules/*.md + package.json 顶层字段）
//   注入 system prompt。让 LLM 知道自己在哪个项目 + 项目约定。
//
// 设计要点：
// - 同步 IO（node:fs），无外部依赖；
// - 文件缺失 → 优雅降级（renderedBlock 不空，列出"已检查但未发现"）；
// - 字符上限（AGENTS.md 8000 字符 / 每个 rule 2000 字符 / 总长 12000 字符）
//   保证 prompt 不被项目规则文件拖爆；
// - path 显示相对 workspaceRoot（LLM 看到的是相对路径，更直观）；
// - package.json 只读顶层字段（name / version / description），避免暴露 scripts
//   里的敏感命令或路径。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';

export interface LoadProjectKnowledgeOptions {
  workspaceRoot: string;
  /** 字符上限；超限时截断并加 marker */
  maxChars?: number;
  /** AGENTS.md 单文件字符上限；超限截断 */
  maxAgentsChars?: number;
  /** 每个 rule 文件字符上限；超限截断 */
  maxRuleChars?: number;
  /** 最大 rule 文件数（防止项目恶意列出 1000 个 rule） */
  maxRuleFiles?: number;
}

const DEFAULT_MAX_CHARS = 12_000;
const DEFAULT_AGENTS_CHARS = 8_000;
const DEFAULT_RULE_CHARS = 2_000;
const DEFAULT_MAX_RULE_FILES = 10;

const TRUNCATED_MARKER = '\n\n…(truncated to fit budget)…\n';

interface LoadedFile {
  readonly relPath: string;
  readonly bytes: number;
  readonly content: string;
  readonly truncated: boolean;
}

interface ProjectKnowledgeInternal {
  readonly files: ReadonlyArray<LoadedFile>;
  readonly totalChars: number;
  readonly truncated: boolean;
}

/**
 * 装载项目知识，返回可直接塞进 system.project 段的 markdown block。
 *
 * 注意：返回值是已经格式化好的 markdown；调用方不需要再做任何包装。
 */
export function loadProjectKnowledge(opts: LoadProjectKnowledgeOptions): {
  renderedBlock: string;
  filesLoaded: number;
  truncated: boolean;
} {
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  const maxAgentsChars = opts.maxAgentsChars ?? DEFAULT_AGENTS_CHARS;
  const maxRuleChars = opts.maxRuleChars ?? DEFAULT_RULE_CHARS;
  const maxRuleFiles = opts.maxRuleFiles ?? DEFAULT_MAX_RULE_FILES;

  const loaded = collectFiles(opts.workspaceRoot, maxAgentsChars, maxRuleChars, maxRuleFiles);
  const final = enforceBudget(loaded, maxChars);

  return {
    renderedBlock: render(opts.workspaceRoot, final.files, final.totalChars, final.truncated),
    filesLoaded: final.files.length,
    truncated: final.truncated,
  };
}

function collectFiles(
  workspaceRoot: string,
  maxAgentsChars: number,
  maxRuleChars: number,
  maxRuleFiles: number,
): ProjectKnowledgeInternal {
  const files: LoadedFile[] = [
    ...loadAgentsFile(workspaceRoot, maxAgentsChars),
    ...loadRuleFiles(workspaceRoot, maxRuleChars, maxRuleFiles),
    ...loadPackageJsonFile(workspaceRoot),
  ];
  const totalChars = files.reduce((sum, f) => sum + f.content.length, 0);
  return { files, totalChars, truncated: false };
}

function loadAgentsFile(workspaceRoot: string, maxAgentsChars: number): LoadedFile[] {
  const path = join(workspaceRoot, 'AGENTS.md');
  if (!existsSync(path)) return [];
  const raw = safeRead(path);
  if (raw == null) return [];
  const truncated = raw.length > maxAgentsChars;
  return [
    {
      relPath: 'AGENTS.md',
      bytes: raw.length,
      content: truncated ? `${raw.slice(0, maxAgentsChars)}${TRUNCATED_MARKER}` : raw,
      truncated,
    },
  ];
}

function loadRuleFiles(
  workspaceRoot: string,
  maxRuleChars: number,
  maxRuleFiles: number,
): LoadedFile[] {
  const rulesDir = join(workspaceRoot, '.shanhai', 'rules');
  if (!existsSync(rulesDir)) return [];
  const stat = safeStat(rulesDir);
  if (stat == null || !stat.isDirectory()) return [];

  const entries = safeReaddir(rulesDir)
    .filter((n) => n.endsWith('.md'))
    .sort()
    .slice(0, maxRuleFiles);

  const files: LoadedFile[] = [];
  for (const entry of entries) {
    const full = join(rulesDir, entry);
    const raw = safeRead(full);
    if (raw == null) continue;
    const truncated = raw.length > maxRuleChars;
    files.push({
      relPath: relative(workspaceRoot, full).split(sep).join('/'),
      bytes: raw.length,
      content: truncated ? `${raw.slice(0, maxRuleChars)}${TRUNCATED_MARKER}` : raw,
      truncated,
    });
  }
  return files;
}

function safeStat(path: string): ReturnType<typeof statSync> | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

function safeReaddir(path: string): readonly string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

function loadPackageJsonFile(workspaceRoot: string): LoadedFile[] {
  const path = join(workspaceRoot, 'package.json');
  if (!existsSync(path)) return [];
  const raw = safeRead(path);
  if (raw == null) return [];
  const parsed = parsePackageJsonSafely(raw);
  if (parsed == null) return [];
  const rendered = renderPackageJson(parsed);
  if (rendered == null) return [];
  return [
    {
      relPath: 'package.json',
      bytes: raw.length,
      content: rendered,
      truncated: false,
    },
  ];
}

function enforceBudget(
  loaded: ProjectKnowledgeInternal,
  maxChars: number,
): ProjectKnowledgeInternal {
  if (loaded.totalChars <= maxChars) return loaded;
  // 从最大文件开始截断；保留 path / header / 开头若干字符
  const sorted = [...loaded.files].sort((a, b) => b.content.length - a.content.length);
  let remaining = maxChars;
  const trimmed = sorted.map((f) => {
    if (remaining <= 200) {
      // 预算只够 file header，跳过内容
      remaining -= 50;
      return { ...f, content: `…(skipped — budget exhausted)…`, truncated: true };
    }
    if (f.content.length <= remaining) {
      remaining -= f.content.length;
      return f;
    }
    const allowed = Math.max(200, remaining - 50);
    remaining -= allowed;
    return {
      ...f,
      content: `${f.content.slice(0, allowed)}${TRUNCATED_MARKER}`,
      truncated: true,
    };
  });
  const totalChars = trimmed.reduce((sum, f) => sum + f.content.length, 0);
  return { files: trimmed, totalChars, truncated: true };
}

function safeRead(path: string): string | null {
  try {
    return readFileSync(path, 'utf-8');
  } catch {
    return null;
  }
}

interface ParsedPackageJson {
  name?: unknown;
  version?: unknown;
  description?: unknown;
  type?: unknown;
  private?: unknown;
}

function parsePackageJsonSafely(raw: string): ParsedPackageJson | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed == null || typeof parsed !== 'object') return null;
    return parsed as ParsedPackageJson;
  } catch {
    return null;
  }
}

function renderPackageJson(pkg: ParsedPackageJson): string | null {
  const fields: string[] = [];
  if (typeof pkg.name === 'string') fields.push(`name: ${pkg.name}`);
  if (typeof pkg.version === 'string') fields.push(`version: ${pkg.version}`);
  if (typeof pkg.description === 'string') fields.push(`description: ${pkg.description}`);
  if (typeof pkg.type === 'string') fields.push(`type: ${pkg.type}`);
  if (pkg.private === true) fields.push('private: true');
  if (fields.length === 0) return null;
  return fields.join('\n');
}

function render(
  workspaceRoot: string,
  files: ReadonlyArray<LoadedFile>,
  totalChars: number,
  truncated: boolean,
): string {
  if (files.length === 0) {
    return [
      '# 项目知识（未发现）',
      '',
      `- workspace: \`${workspaceRoot}\``,
      `- 已检查 \`AGENTS.md\`、\`.shanhai/rules/*.md\`、\`package.json\`：均不存在`,
      '',
      '无需特殊项目约定即可继续执行。',
    ].join('\n');
  }
  const header = [
    '# 项目知识',
    '',
    `- workspace: \`${workspaceRoot}\``,
    `- 已装载 ${files.length} 个文件（${totalChars} 字符${truncated ? '；超出预算已截断' : ''}）`,
    '',
  ];
  const sections: string[] = [];
  for (const f of files) {
    sections.push(`## ${f.relPath}${f.truncated ? '（已截断）' : ''}`);
    sections.push('');
    sections.push('```');
    sections.push(f.content);
    sections.push('```');
    sections.push('');
  }
  return [...header, ...sections].join('\n');
}

/**
 * 列出 `.shanhai/rules/*.md` 文件路径（用于 CLI / desktop 列项目约定给用户审阅）。
 * 返 [相对 workspaceRoot 的 path]；空目录 / 不存在返 []。
 */
export function listProjectRuleFiles(workspaceRoot: string): readonly string[] {
  const rulesDir = join(workspaceRoot, '.shanhai', 'rules');
  if (!existsSync(rulesDir)) return [];
  try {
    const stat = statSync(rulesDir);
    if (!stat.isDirectory()) return [];
    return readdirSync(rulesDir)
      .filter((n) => n.endsWith('.md'))
      .sort()
      .map((n) => relative(workspaceRoot, join(rulesDir, n)).split(sep).join('/'));
  } catch {
    return [];
  }
}

/**
 * 单文件读取（用于 CLI `shanhai config show-rules <name>` 之类场景）。
 */
export function readProjectRuleFile(workspaceRoot: string, relPath: string): string | null {
  const rulesDir = join(workspaceRoot, '.shanhai', 'rules');
  const full = join(rulesDir, basename(relPath));
  if (!full.startsWith(rulesDir)) return null;
  return safeRead(full);
}
