// 路径归一化的唯一实现。guard / path-guard / workspace 三方共用，
//   避免「同一物理目录在不同模块算出不同字符串」导致边界误判与缓存不命中。

/**
 * 归一化路径字符串用于比较：
 *   - `\` → `/`
 *   - Windows 全小写（NTFS 大小写不敏感）
 *   - 折叠重复分隔符、去掉末尾分隔符
 *
 * 注意：只做字符串层面归一化，不访问文件系统。realpath 见 WorkspaceBinder。
 */
export function normalizePath(p: string): string {
  let s = p.replace(/\\/g, '/');
  const isWin = process.platform === 'win32';
  if (isWin) s = s.toLowerCase();
  s = s.replace(/\/+/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

/** p 是否等于 root 或位于 root 之下（两者都会先归一化） */
export function isPathInside(root: string, p: string): boolean {
  const nr = normalizePath(root);
  const np = normalizePath(p);
  return np === nr || np.startsWith(`${nr}/`);
}

/** 取 p 相对 root 的路径；不在 root 下返回 null */
export function relativeToRoot(root: string, p: string): string | null {
  if (!isPathInside(root, p)) return null;
  const nr = normalizePath(root);
  const np = normalizePath(p);
  if (np === nr) return '';
  return np.slice(nr.length + 1);
}
