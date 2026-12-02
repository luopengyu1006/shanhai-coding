// ============================================================================
// session/session-grouping.ts — 会话按项目分组纯函数
//
//  设计动机：
//    - 侧栏从扁平会话列表改为「项目分组 + 折叠」结构
//    - 分组逻辑是纯展示派生，不侵入 store / IPC / 存储
//    - 分组键用 workspaceRoot（而非 projectKey）—— sessions 列表已返回 workspaceRoot
//      且 projectKey 是 workspaceRoot 的稳定 hash，二者一一对应
//
//  分组排序：
//    1. 激活项目排第一（activeRoot 匹配）
//    2. 其余项目按 lastOpenedAt 倒序（有元数据的）或组内最新会话 updatedAt 倒序
//    3. 「未分组」桶排最后（无 workspaceRoot 的会话）
// ============================================================================

/** 侧栏会话条目（与 AppProps.sessions 元素一致） */
export interface SidebarSession {
  id: string;
  title: string;
  updatedAt: string;
  workspaceRoot?: string;
}

/** 项目元数据（与 WorkspaceProjectItem 一致，避免跨包 import） */
export interface ProjectMeta {
  root: string;
  name: string;
  lastOpenedAt: string;
  active: boolean;
  missing: boolean;
}

/** 分组后的项目块 */
export interface ProjectGroup {
  /** 分组键 = workspaceRoot（规范化绝对路径） */
  root: string;
  /** 项目名（来自元数据 name 或 workspaceRoot basename） */
  name: string;
  /** 该项目下的会话列表（组内按 updatedAt 倒序） */
  sessions: SidebarSession[];
  /** 是否为当前激活项目 */
  active: boolean;
  /** 目录是否已不存在 */
  missing: boolean;
  /** 会话数 */
  sessionCount: number;
}

/** 未分组块（无 workspaceRoot 的会话） */
export interface UngroupedSection {
  /** 固定标识，渲染层据此区分 */
  root: '__ungrouped__';
  sessions: SidebarSession[];
  sessionCount: number;
}

/**
 * 从 workspaceRoot 提取项目名（目录 basename）。
 * 兼容 Windows `\\` 和 Unix `/` 分隔符。
 */
export function projectNameFromRoot(root: string): string {
  const parts = root.split(/[\\/]/).filter((p) => p.length > 0);
  return parts[parts.length - 1] ?? root;
}

/**
 * 按项目分组会话列表。
 *
 * @param sessions      全部会话（需带 workspaceRoot）
 * @param projects      已注册项目元数据（可空 = 降级为扁平列表）
 * @param runningIds    运行中会话 id 集合（用于排序：有运行中会话的项目优先置顶）
 * @returns 分组结果；projects 为空时返回 null（调用方降级为扁平列表）
 */
export function groupSessionsByProject(
  sessions: readonly SidebarSession[],
  projects: readonly ProjectMeta[] | undefined,
  runningIds?: readonly string[],
): { groups: ProjectGroup[]; ungrouped: UngroupedSection } | null {
  // 无项目元数据 → 降级为扁平列表（向后兼容旧装配 / 测试）
  if (!projects || projects.length === 0) return null;

  // 1. 按 workspaceRoot 分桶
  const bucket = new Map<string, SidebarSession[]>();
  const ungroupedList: SidebarSession[] = [];

  for (const s of sessions) {
    const root = s.workspaceRoot;
    if (!root) {
      ungroupedList.push(s);
      continue;
    }
    const list = bucket.get(root);
    if (list) list.push(s);
    else bucket.set(root, [s]);
  }

  // 2. 构建项目元数据查找表
  const metaMap = new Map<string, ProjectMeta>();
  for (const p of projects) metaMap.set(p.root, p);

  // 构建运行集合
  const runningSet = runningIds ? new Set(runningIds) : null;

  // 3. 构建分组
  const groups: ProjectGroup[] = [];

  // 3a. 有运行中会话的项目排第一

  // 3b. 其余有会话的项目
  for (const [root, sessList] of bucket) {
    const meta = metaMap.get(root);
    groups.push({
      root,
      name: meta?.name ?? projectNameFromRoot(root),
      sessions: [...sessList].sort(byUpdatedAtDesc),
      active: false,
      missing: meta?.missing ?? false,
      sessionCount: sessList.length,
    });
  }

  // 3c. 注册了但无会话的项目（空项目，可选展示）
  for (const p of projects) {
    if (!bucket.has(p.root)) {
      groups.push({
        root: p.root,
        name: p.name,
        sessions: [],
        active: false,
        missing: p.missing,
        sessionCount: 0,
      });
    }
  }

  // 4. 分组排序：有运行中会话的排第一，其余按 lastOpenedAt 倒序
  //    无元数据的项目（sessions 有 root 但 projects 没登记）排最后
  groups.sort((a, b) => {
    const runningA = runningSet != null && a.sessions.some((s) => runningSet!.has(s.id));
    const runningB = runningSet != null && b.sessions.some((s) => runningSet!.has(s.id));
    if (runningA && !runningB) return -1;
    if (!runningA && runningB) return 1;
    const metaA = metaMap.get(a.root);
    const metaB = metaMap.get(b.root);
    const timeA = metaA ? Date.parse(metaA.lastOpenedAt) : 0;
    const timeB = metaB ? Date.parse(metaB.lastOpenedAt) : 0;
    if (timeA !== timeB) return timeB - timeA;
    return a.name.localeCompare(b.name);
  });

  // 5. 未分组
  const ungrouped: UngroupedSection = {
    root: '__ungrouped__',
    sessions: ungroupedList,
    sessionCount: ungroupedList.length,
  };

  return { groups, ungrouped };
}

/** 按 updatedAt 倒序排序（时间缺失排最后，同时间按 id 升序兜底） */
function byUpdatedAtDesc(a: SidebarSession, b: SidebarSession): number {
  const msA = Date.parse(a.updatedAt ?? '');
  const msB = Date.parse(b.updatedAt ?? '');
  const validA = Number.isFinite(msA) ? msA : null;
  const validB = Number.isFinite(msB) ? msB : null;
  if (validA === null && validB === null) return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  if (validA === null) return 1;
  if (validB === null) return -1;
  if (validA !== validB) return validB - validA;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
