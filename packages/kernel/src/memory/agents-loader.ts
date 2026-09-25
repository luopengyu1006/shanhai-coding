// SPEC §7.5 / §19 M3-07 — AGENTS.md 体系加载器
//   §7.5 文件布局（规范性）：
//     <workspace>/
//     ├─ AGENTS.md                      # 根级：项目总纲（必读）
//     ├─ .shanhai/
//     │  ├─ rules/                      # 强制规则，全部注入
//     │  │  ├─ 000-critical.md
//     │  │  └─ 010-style.md
//     │  ├─ knowledge/                  # 按需召回的背景知识
//     │  │  ├─ architecture.md
//     │  │  └─ deployment.md
//     │  ├─ ignore                      # 类似 .gitignore
//     │  └─ local.md                    # git-ignored
//     └─ packages/foo/AGENTS.md         # 目录级：就近懒加载
//
//   §7.5 加载规则（规范性）：
//     1) 启动时读取根 AGENTS.md + .shanhai/rules/*.md（按文件名字典序）+ .shanhai/local.md
//     2) 目录级 AGENTS.md：工具调用涉及某路径时，向上查找所有 AGENTS.md
//     3) .shanhai/knowledge/*.md：不自动注入，走语义召回
//     4) 总量超预算时按优先级裁剪
//     5) .shanhai/ignore 与 .gitignore 合并
//     6) 文件变更监听（chokidar 接入）— M5-10；本卡 NOOP

import type { FileSystemPort } from './markdown-serializer.ts';

// ─── 1. 类型 ──────────────────────────────────────────
export type AgentsDocKind = 'root' | 'rules' | 'local' | 'directory' | 'knowledge';

export interface AgentsDoc {
  path: string;
  kind: AgentsDocKind;
  // §7.5 「强制约定 / 禁区」段可被裁剪优先保留
  priority: 'critical' | 'high' | 'normal' | 'low';
  content: string;
  // §7.5 索引标题（front-matter 的 # 一级标题）
  title?: string;
  // §7.5 索引 tags
  tags: string[];
  loadedAt: string;
}

export interface AgentsLoaderOptions {
  workspaceRoot: string;
  fs: FileSystemPort;
  // 缓存上次加载的文件 mtime/内容指纹，避免重复 IO
  cache?: Map<string, { mtimeMs: number; content: string }>;
}

export interface DirectoryLookupOptions {
  // 文件路径（绝对或相对于 workspaceRoot）
  filePath: string;
  workspaceRoot: string;
  fs: FileSystemPort;
  // 已注入缓存：防止目录级 AGENTS.md 重复注入
  alreadyInjected?: Set<string>;
}

// ─── 2. 路径派生 ──────────────────────────────────────
export const ROOT_AGENTS_MD = 'AGENTS.md';
export const SHANHAI_DIR = '.shanhai';
export const SHANHAI_RULES_DIR = '.shanhai/rules';
export const SHANHAI_KNOWLEDGE_DIR = '.shanhai/knowledge';
export const SHANHAI_LOCAL_MD = '.shanhai/local.md';
export const SHANHAI_IGNORE = '.shanhai/ignore';

// ─── 3. 加载根级 ──────────────────────────────────────
export async function loadRootAgents(opts: AgentsLoaderOptions): Promise<AgentsDoc | null> {
  return loadSingle(opts.workspaceRoot, ROOT_AGENTS_MD, 'root', 'high', opts.fs);
}

export async function loadLocalAgents(opts: AgentsLoaderOptions): Promise<AgentsDoc | null> {
  return loadSingle(opts.workspaceRoot, SHANHAI_LOCAL_MD, 'local', 'normal', opts.fs);
}

async function loadSingle(
  workspaceRoot: string,
  relPath: string,
  kind: AgentsDocKind,
  priority: AgentsDoc['priority'],
  fs: FileSystemPort,
): Promise<AgentsDoc | null> {
  const path = `${workspaceRoot}/${relPath}`;
  if (!(await fs.exists(path))) return null;
  try {
    const content = await fs.readFile(path);
    const { title, tags } = parseFrontmatter(content);
    return {
      path,
      kind,
      priority,
      content,
      ...(title ? { title } : {}),
      tags,
      loadedAt: new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

// ─── 4. 加载 rules/*.md ─────────────────────────────
export async function loadRules(opts: AgentsLoaderOptions): Promise<AgentsDoc[]> {
  const dir = `${opts.workspaceRoot}/${SHANHAI_RULES_DIR}`;
  const out: AgentsDoc[] = [];
  try {
    const files = await opts.fs.listDir(dir);
    const sorted = files.filter((f) => f.endsWith('.md')).sort();
    for (const file of sorted) {
      const basename = file.split('/').pop() ?? file;
      const priority =
        basename.startsWith('000-') || basename.startsWith('010-') ? 'critical' : 'high';
      try {
        const content = await opts.fs.readFile(file);
        const { title, tags } = parseFrontmatter(content);
        out.push({
          path: file,
          kind: 'rules',
          priority,
          content,
          ...(title ? { title } : {}),
          tags,
          loadedAt: new Date().toISOString(),
        });
      } catch {}
    }
  } catch {
    return out;
  }
  return out;
}

// ─── 5. 列 knowledge/*.md ───────────────────────────
// §7.5 加载规则 3：knowledge/*.md 不自动注入，走语义召回
export async function listKnowledge(opts: AgentsLoaderOptions): Promise<AgentsDoc[]> {
  const dir = `${opts.workspaceRoot}/${SHANHAI_KNOWLEDGE_DIR}`;
  const out: AgentsDoc[] = [];
  try {
    const files = await opts.fs.listDir(dir);
    for (const file of files) {
      if (!file.endsWith('.md')) continue;
      try {
        const content = await opts.fs.readFile(file);
        const { title, tags } = parseFrontmatter(content);
        out.push({
          path: file,
          kind: 'knowledge',
          priority: 'low',
          content,
          ...(title ? { title } : {}),
          tags,
          loadedAt: new Date().toISOString(),
        });
      } catch {}
    }
  } catch {
    return out;
  }
  return out;
}

// ─── 6. 目录级就近懒加载 ─────────────────────────────
// §7.5 加载规则 2：向上查找 filePath → workspaceRoot 之间所有 AGENTS.md
export async function loadDirectoryAgents(opts: DirectoryLookupOptions): Promise<AgentsDoc[]> {
  const out: AgentsDoc[] = [];
  // 标准化为相对于 workspaceRoot
  const relPath = opts.filePath.startsWith(opts.workspaceRoot)
    ? opts.filePath.slice(opts.workspaceRoot.length).replace(/^\/+/, '')
    : opts.filePath;
  // 逐层向上
  const segments = relPath.split('/').filter(Boolean);
  let cursor = '';
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i] ?? '';
    cursor = cursor ? `${cursor}/${seg}` : seg;
    if (!cursor) continue;
    const candidate = `${opts.workspaceRoot}/${cursor}/AGENTS.md`;
    if (opts.alreadyInjected?.has(candidate)) continue;
    if (!(await opts.fs.exists(candidate))) continue;
    try {
      const content = await opts.fs.readFile(candidate);
      const { title, tags } = parseFrontmatter(content);
      out.push({
        path: candidate,
        kind: 'directory',
        priority: 'high',
        content,
        ...(title ? { title } : {}),
        tags,
        loadedAt: new Date().toISOString(),
      });
      opts.alreadyInjected?.add(candidate);
    } catch {}
  }
  return out;
}

// ─── 7. 顶层加载 ────────────────────────────────────
export interface LoadAllResult {
  root: AgentsDoc | null;
  rules: AgentsDoc[];
  local: AgentsDoc | null;
  knowledge: AgentsDoc[];
}

export async function loadAll(opts: AgentsLoaderOptions): Promise<LoadAllResult> {
  const [root, rules, local, knowledge] = await Promise.all([
    loadRootAgents(opts),
    loadRules(opts),
    loadLocalAgents(opts),
    listKnowledge(opts),
  ]);
  return {
    root,
    rules,
    local,
    knowledge,
  };
}

// ─── 8. 预算裁剪 ──────────────────────────────────────
// §7.5 加载规则 4：总容量超 projectKnowledgeCap（默认 0.08 × window）时按优先级裁剪
//   priority: critical > high > normal > low
export interface BudgetPruneOptions {
  capTokens: number;
  // 保守估算：默认 1 char ≈ 1 token（§5.5 宁高不低，避免注入超窗）；可显式放宽
  charsPerToken?: number;
}

export interface BudgetPruneResult {
  kept: AgentsDoc[];
  omitted: AgentsDoc[];
}

const PRIORITY_ORDER: Record<AgentsDoc['priority'], number> = {
  critical: 0,
  high: 1,
  normal: 2,
  low: 3,
};

export function pruneAgentsByBudget(
  docs: readonly AgentsDoc[],
  opts: BudgetPruneOptions,
): BudgetPruneResult {
  const charsPerToken = opts.charsPerToken ?? 1;
  // 排序：critical > high > normal > low；同级保留原顺序（根 > rules > 目录 > local）
  const sorted = [...docs].sort((a, b) => {
    const pa = PRIORITY_ORDER[a.priority];
    const pb = PRIORITY_ORDER[b.priority];
    if (pa !== pb) return pa - pb;
    return 0;
  });

  const kept: AgentsDoc[] = [];
  const omitted: AgentsDoc[] = [];
  let used = 0;
  for (const d of sorted) {
    const tokens = Math.ceil(d.content.length / charsPerToken);
    if (used + tokens > opts.capTokens) {
      omitted.push(d);
      continue;
    }
    kept.push(d);
    used += tokens;
  }
  return { kept, omitted };
}

// ─── 9. 合并 .shanhai/ignore + .gitignore ─────────────
export async function loadIgnorePatterns(
  fs: FileSystemPort,
  workspaceRoot: string,
): Promise<string[]> {
  const out: string[] = [];
  for (const rel of [SHANHAI_IGNORE, '.gitignore']) {
    const path = `${workspaceRoot}/${rel}`;
    if (!(await fs.exists(path))) continue;
    try {
      const content = await fs.readFile(path);
      for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        out.push(trimmed);
      }
    } catch {}
  }
  return out;
}

// ─── 10. Front-matter 解析（简化）────────────────────
// 仅支持 # Title / tags: [a, b] / ---
function parseTagList(raw: string | undefined): string[] {
  const tags: string[] = [];
  for (const t of (raw ?? '').split(',').map((t) => t.trim())) {
    if (t) tags.push(t);
  }
  return tags;
}

function parseYamlHead(content: string): { title?: string; tags: string[] } {
  if (!content.startsWith('---')) return { tags: [] };
  const end = content.indexOf('\n---', 3);
  if (end <= 0) return { tags: [] };
  const fm = content.slice(3, end);
  const titleMatch = fm.match(/^title:\s*(.+)$/m);
  const title = titleMatch ? titleMatch[1]?.trim() : undefined;
  const tagsMatch = fm.match(/^tags:\s*\[(.+)\]$/m);
  const tags = tagsMatch ? parseTagList(tagsMatch[1]) : [];
  return { ...(title ? { title } : {}), tags };
}

function parseFrontmatter(content: string): { title?: string; tags: string[] } {
  // 1) --- YAML 头（简化：只读 title + tags）
  const head = parseYamlHead(content);

  // 2) 第一个 # 一级标题作为 title 兜底
  let title = head.title;
  if (!title) {
    const m = content.match(/^#\s+(.+)$/m);
    if (m) title = m[1]?.trim();
  }

  return { ...(title ? { title } : {}), tags: head.tags };
}

// ─── 11. 注入块渲染 ──────────────────────────────────
export interface RenderAgentsBlockOptions {
  // 「强制约定」「禁区」段在内容里被识别为优先保留
  preserveSections?: ('强制约定' | '禁区' | '架构概览' | '常用命令' | '领域术语')[];
}

export interface RenderAgentsBlockResult {
  block: string;
  tokens: number;
}

export function renderAgentsBlock(
  docs: readonly AgentsDoc[],
  opts?: RenderAgentsBlockOptions,
): RenderAgentsBlockResult {
  if (docs.length === 0) return { block: '', tokens: 0 };
  const sections: string[] = [];
  for (const d of docs) {
    const header = `[${d.kind}] ${d.path}${d.title ? ` — ${d.title}` : ''}`;
    let body = d.content;
    // 提取「强制约定 / 禁区」段
    if (opts?.preserveSections && opts.preserveSections.length > 0) {
      const extracted = extractSections(body, opts.preserveSections);
      if (extracted) body = extracted;
    }
    sections.push(`${header}\n${body}`);
  }
  const block = sections.join('\n\n---\n\n');
  return {
    block,
    tokens: Math.ceil(block.length / 3),
  };
}

function extractSections(content: string, names: readonly string[]): string | null {
  const lines = content.split('\n');
  const out: string[] = [];
  let inSection = false;
  let currentSection: string | null = null;
  for (const line of lines) {
    const heading = line.match(/^##\s+(.+)$/);
    if (heading) {
      const h = heading[1]?.trim() ?? '';
      if (names.some((n) => h.includes(n))) {
        inSection = true;
        currentSection = h;
        out.push(line);
        continue;
      } else {
        inSection = false;
        currentSection = null;
        continue;
      }
    }
    if (inSection || currentSection) out.push(line);
  }
  return out.length > 0 ? out.join('\n') : null;
}

// ─── 12. 工厂 ─────────────────────────────────────────
export interface AgentsLoaderOptionsFull {
  workspaceRoot: string;
  fs: FileSystemPort;
}

export function createAgentsLoader(opts: AgentsLoaderOptionsFull) {
  return {
    loadRoot: () => loadRootAgents(opts),
    loadRules: () => loadRules(opts),
    loadLocal: () => loadLocalAgents(opts),
    listKnowledge: () => listKnowledge(opts),
    loadAll: () => loadAll(opts),
    loadDirectory: (filePath: string, alreadyInjected?: Set<string>) =>
      loadDirectoryAgents({ ...opts, filePath, ...(alreadyInjected ? { alreadyInjected } : {}) }),
    loadIgnorePatterns: () => loadIgnorePatterns(opts.fs, opts.workspaceRoot),
  };
}
