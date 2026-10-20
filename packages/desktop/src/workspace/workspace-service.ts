/**
 * 工作区（项目目录）注册表 —— 把「用户选择的目录」持久化成可切换的项目列表。
 *
 * 设计要点：
 *   1) 落盘位置与 mcp.json / models.json 同源（<dataDir>/workspaces.json），
 *      便于备份与排查，不引入新的存储层依赖。
 *   2) root 一律经 WorkspaceBinder.bind 校验并归一化（realpath + Windows 小写），
 *      保证「同一目录只登记一次」，且作为后续越界判定的唯一基准。
 *   3) 只负责「记录 / 切换 / 移除」，不触碰 runtime；会话的 workspaceRoot
 *      由 IPC 层在 create / send 时读取 activeRoot 写入。
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { WorkspaceListResult, WorkspaceProjectView } from '@shanhai/contracts';
import { WorkspaceBinder } from '@shanhai/guard';

export interface WorkspaceRecord {
  /** 归一化后的绝对路径 */
  root: string;
  lastOpenedAt: string;
}

interface WorkspaceFile {
  version: 1;
  activeRoot: string | null;
  projects: WorkspaceRecord[];
}

export interface WorkspaceServiceOptions {
  dataDir: string;
  /** 无注册表 / 注册表为空时的初始项目（通常是 process.cwd()） */
  fallbackRoot?: string;
  /** 注入时钟便于测试 */
  now?: () => Date;
  /** 覆盖文件路径（测试用） */
  filePath?: string;
}

const FILE_NAME = 'workspaces.json';
const MAX_PROJECTS = 32;

export class WorkspaceService {
  private readonly filePath: string;
  private readonly now: () => Date;
  private state: WorkspaceFile;

  constructor(opts: WorkspaceServiceOptions) {
    this.filePath = opts.filePath ?? join(opts.dataDir, FILE_NAME);
    this.now = opts.now ?? (() => new Date());
    this.state = this.load(opts.fallbackRoot);
  }

  /** 当前激活项目根；无项目时 null（UI 提示先选择目录） */
  getActiveRoot(): string | null {
    return this.state.activeRoot;
  }

  list(): WorkspaceListResult {
    const projects = [...this.state.projects]
      .sort((a, b) => (a.lastOpenedAt < b.lastOpenedAt ? 1 : -1))
      .map((p) => this.toView(p));
    return { activeRoot: this.state.activeRoot, projects };
  }

  /**
   * 选择 / 切换项目。目录不存在、是文件、是磁盘根都会抛 WorkspaceBindingError，
   * 由 IPC 层翻译成用户可读错误（而不是静默把程序指到一个无效目录）。
   */
  open(root: string): WorkspaceListResult {
    const binder = WorkspaceBinder.bind({ root });
    const normalized = binder.root;
    const at = this.now().toISOString();
    const existing = this.state.projects.find((p) => p.root === normalized);
    if (existing) {
      existing.lastOpenedAt = at;
    } else {
      this.state.projects.unshift({ root: normalized, lastOpenedAt: at });
      if (this.state.projects.length > MAX_PROJECTS) {
        // 只淘汰最久未打开的，且不淘汰当前激活项
        const evictable = this.state.projects
          .filter((p) => p.root !== normalized)
          .sort((a, b) => (a.lastOpenedAt < b.lastOpenedAt ? -1 : 1));
        const victim = evictable[0];
        if (victim) {
          this.state.projects = this.state.projects.filter((p) => p.root !== victim.root);
        }
      }
    }
    this.state.activeRoot = normalized;
    this.save();
    return this.list();
  }

  /** 移除登记项；若移除的是当前项目，退到最近打开的下一个 */
  remove(root: string): WorkspaceListResult {
    const target = normalizeLoose(root);
    const remaining = this.state.projects.filter((p) => p.root !== target);
    this.state.projects = remaining;
    if (this.state.activeRoot === target) {
      const next = [...remaining].sort((a, b) => (a.lastOpenedAt < b.lastOpenedAt ? 1 : -1))[0];
      this.state.activeRoot = next?.root ?? null;
    }
    this.save();
    return this.list();
  }

  private toView(record: WorkspaceRecord): WorkspaceProjectView {
    return {
      root: record.root,
      name: projectName(record.root),
      lastOpenedAt: record.lastOpenedAt,
      active: record.root === this.state.activeRoot,
      missing: !isDirectory(record.root),
    };
  }

  private load(fallbackRoot: string | undefined): WorkspaceFile {
    const parsed = readState(this.filePath);
    if (parsed) return parsed;
    // 首次启动：把 fallbackRoot（进程 cwd）登记为初始项目，保持「开箱即用」
    const initial: WorkspaceFile = { version: 1, activeRoot: null, projects: [] };
    if (fallbackRoot && fallbackRoot.trim() !== '') {
      try {
        const binder = WorkspaceBinder.bind({ root: fallbackRoot });
        initial.activeRoot = binder.root;
        initial.projects.push({ root: binder.root, lastOpenedAt: this.now().toISOString() });
      } catch {
        // fallback 不可用（被删除 / 是磁盘根）→ 保持空，UI 引导用户选择
      }
    }
    return initial;
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      writeFileSync(this.filePath, `${JSON.stringify(this.state, null, 2)}\n`, 'utf-8');
    } catch (e) {
      // 落盘失败不应打断当前操作：内存态仍生效，下次启动可能回到旧值
      process.stderr.write(`[shanhai:workspace] save failed: ${(e as Error).message}\n`);
    }
  }
}

function readState(filePath: string): WorkspaceFile | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as Partial<WorkspaceFile>;
    const projects = Array.isArray(raw.projects)
      ? raw.projects
          .filter(
            (p): p is WorkspaceRecord =>
              !!p && typeof p.root === 'string' && typeof p.lastOpenedAt === 'string',
          )
          .map((p) => ({ root: normalizeLoose(p.root), lastOpenedAt: p.lastOpenedAt }))
      : [];
    const active =
      typeof raw.activeRoot === 'string'
        ? normalizeLoose(raw.activeRoot)
        : (projects[0]?.root ?? null);
    return {
      version: 1,
      activeRoot:
        active !== null && projects.some((p) => p.root === active)
          ? active
          : (projects[0]?.root ?? null),
      projects,
    };
  } catch {
    return null;
  }
}

function normalizeLoose(p: string): string {
  try {
    return WorkspaceBinder.bind({ root: p }).root;
  } catch {
    return p.replace(/\\/g, '/');
  }
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function projectName(root: string): string {
  const base = basename(root);
  return base.length > 0 ? base : root;
}
