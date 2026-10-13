// 一次性脚本：把 src/app/layout.tsx 按组件抽取到 src/components/ 子目录
// 自动探测每个 export 块（interface/const/function）的闭合 `}`，避免手算 to 行号
// 用法：node scripts/split-layout.mjs
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const repoRoot = resolve(root, '../..');
const rel = 'apps/renderer/src/app/layout.tsx';

const buf = execSync(`git -C "${repoRoot}" show HEAD:${rel}`);
const text = buf.toString('utf8').replace(/\r\n?/g, '\n');
const lines = text.split('\n');
console.log(`git HEAD ${rel}: ${lines.length} lines`);

/**
 * 找到 export 行 s.from 开始的顶层块的结束行号。
 * 顶层块结束 = 与 export 行缩进相同（通常 0）的下一个非空行，
 * 或者匹配的 { ... } 闭合（用于 function/interface 块）。
 */
function findEnd(startLineIdx, lines) {
  // 找到第一个 '{'（interface/function/const object），或 const = [...]
  const startLine = lines[startLineIdx];
  const idx = lines.findIndex((l, i) => i >= startLineIdx);
  if (idx === -1) return startLineIdx;
  // 简化：扫描 0 缩进的连续 export 块
  let depth = 0;
  let sawBrace = false;
  for (let i = startLineIdx; i < lines.length; i += 1) {
    const l = lines[i];
    for (const ch of l) {
      if (ch === '{') { depth += 1; sawBrace = true; }
      else if (ch === '}') { depth -= 1; }
    }
    if (sawBrace && depth === 0) return i + 1; // 1-based end
    if (!sawBrace && /^\s*\]/.test(l)) return i + 1;
  }
  return lines.length;
}

// 列出 layout.tsx 顶层 export 块，按顺序
function findTopLevelExports(lines) {
  const result = [];
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i];
    // 匹配 export function/interface/const/type + 任意首字母的标识符
    if (/^export (function|interface|const|type) [a-zA-Z]/.test(l)) {
      const end = findEnd(i, lines);
      result.push({ start: i + 1, end, decl: l });
    }
  }
  return result;
}

const blocks = findTopLevelExports(lines);
console.log('discovered top-level exports:');
for (const b of blocks) {
  console.log(`  ${b.start}-${b.end}  ${b.decl.slice(0, 80)}`);
}

const fileHeader = (target, originalRange) => `// ============================================================================
// ${target.split('/').slice(-2).join('/')}
// 阶段 A.4 抽取自 src/app/layout.tsx（原行 ${originalRange}）
// 仅迁移组件本体；事件 / 状态由调用方通过 props 注入，便于单元测试。
// ============================================================================

`;

// 名称 → 目标文件 + 额外 re-exports
const map = {
  ChatMessageProps: { file: 'src/components/chat/ChatMessage.tsx', reexports: [] },
  ChatMessage: { file: 'src/components/chat/ChatMessage.tsx', reexports: [] },
  ToolCardProps: { file: 'src/components/chat/ToolCard.tsx', reexports: [] },
  ToolCard: { file: 'src/components/chat/ToolCard.tsx', reexports: [] },
  InputBoxProps: { file: 'src/components/chat/InputBox.tsx', reexports: [] },
  InputBox: { file: 'src/components/chat/InputBox.tsx', reexports: [] },
  SessionListProps: { file: 'src/components/session/SessionList.tsx', reexports: [] },
  SessionList: { file: 'src/components/session/SessionList.tsx', reexports: [] },
  PermissionDialogProps: { file: 'src/components/permission/PermissionDialog.tsx', reexports: [] },
  PermissionDialog: { file: 'src/components/permission/PermissionDialog.tsx', reexports: [] },
  YoloBannerProps: { file: 'src/components/yolo/YoloBanner.tsx', reexports: [] },
  YoloBanner: { file: 'src/components/yolo/YoloBanner.tsx', reexports: [] },
  NON_WAIVABLE_PRESETS: { file: 'src/components/yolo/YoloPanel.tsx', reexports: [] },
  YoloRiskItem: { file: 'src/components/yolo/YoloPanel.tsx', reexports: [] },
  YoloPanelProps: { file: 'src/components/yolo/YoloPanel.tsx', reexports: [] },
  YoloPanel: { file: 'src/components/yolo/YoloPanel.tsx', reexports: [] },
  DiffViewerProps: { file: 'src/components/trace/DiffViewer.tsx', reexports: [] },
  DiffHunk: { file: 'src/components/trace/DiffViewer.tsx', reexports: [] },
  DiffViewer: { file: 'src/components/trace/DiffViewer.tsx', reexports: [] },
  computeHunks: { file: 'src/components/trace/DiffViewer.tsx', reexports: [] },
  CheckpointTimelineItem: { file: 'src/components/trace/CheckpointTimeline.tsx', reexports: [] },
  CheckpointTimelineProps: { file: 'src/components/trace/CheckpointTimeline.tsx', reexports: [] },
  CheckpointTimeline: { file: 'src/components/trace/CheckpointTimeline.tsx', reexports: [] },
  CheckpointDiffPreviewFile: { file: 'src/components/trace/CheckpointDiffPreview.tsx', reexports: [] },
  CheckpointDiffPreviewProps: { file: 'src/components/trace/CheckpointDiffPreview.tsx', reexports: [] },
  CheckpointDiffPreview: { file: 'src/components/trace/CheckpointDiffPreview.tsx', reexports: [] },
  UncommittedSnapshotBannerProps: { file: 'src/components/banners/UncommittedSnapshotBanner.tsx', reexports: [] },
  UncommittedSnapshotBanner: { file: 'src/components/banners/UncommittedSnapshotBanner.tsx', reexports: [] },
  DashboardProps: { file: 'src/components/dashboard/Dashboard.tsx', reexports: [] },
  Dashboard: { file: 'src/components/dashboard/Dashboard.tsx', reexports: [] },
};

// 按 target file 聚合
const fileMap = new Map();
for (const b of blocks) {
  const m = b.decl.match(/^export (?:function|interface|const|type) ([a-zA-Z][A-Za-z0-9_]+)/);
  if (!m) continue;
  const name = m[1];
  const target = map[name]?.file;
  if (!target) {
    console.log(`SKIP: no mapping for ${name}`);
    continue;
  }
  if (!fileMap.has(target)) fileMap.set(target, { ranges: [], names: [] });
  const entry = fileMap.get(target);
  entry.ranges.push([b.start, b.end]);
  entry.names.push(name);
}

function addImport(file) {
  if (file.includes('InputBox')) return "import type { FormEvent, ReactNode } from 'react';";
  return "import type { ReactNode } from 'react';";
}

for (const [file, info] of fileMap) {
  // 合并连续区间
  info.ranges.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const r of info.ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else merged.push([...r]);
  }
  const from = merged[0][0];
  const to = merged[merged.length - 1][1];
  const block = lines.slice(from - 1, to).join('\n');
  const banner = fileHeader(file, merged.map((r) => `${r[0]}-${r[1]}`).join(','));
  // 清理：去掉所有 SPEC 文件级注释和顶层 React import
  let body = block
    .replace(/^\/\/[^\n]*\n/gm, '')
    .replace(/^import type \{[^}]*\} from 'react';\s*\n/gm, '')
    .replace(/\n{3,}/g, '\n\n');
  const out = resolve(root, file);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, banner + addImport(file) + '\n\n' + body.trim() + '\n', 'utf8');
  console.log(`wrote ${file}  (${to - from + 1} source lines, ${info.names.length} exports: ${info.names.join(', ')})`);
}

// barrel
const barrelPath = resolve(root, 'src/app/layout.tsx');
const barrelLines = [];
for (const [file, info] of fileMap) {
  const stem = file.split('/').pop().replace('.tsx', '');
  const uniq = [...new Set(info.names)];
  // Props/Item/File 结尾的 identifier：interface/类型
  // 另加 DiffHunk 显式 list
  const KNOWN_TYPES = new Set(['DiffHunk']);
  const types = uniq.filter((n) => /(Props|Item|File)$/.test(n) || KNOWN_TYPES.has(n));
  // 剩下的为值
  const values = uniq.filter((n) => !types.includes(n));
  const target = `../${file.replace('src/', '')}`;
  if (values.length) barrelLines.push(`export { ${values.join(', ')} } from '${target}';`);
  if (types.length) barrelLines.push(`export type { ${types.join(', ')} } from '${target}';`);
}
const barrel = `// ============================================================================
// src/app/layout.tsx — Barrel re-export（阶段 A.4）
// 组件本体已抽取到 src/components/* 子目录；本文件保留 re-export 入口，
// 便于旧 import（main.tsx / layout.test.tsx）继续工作。
// 新代码请直接 import 自 src/components/{chat,session,...}。
// ============================================================================

${barrelLines.join('\n')}
`;
writeFileSync(barrelPath, barrel, 'utf8');
console.log(`wrote ${rel}  (barrel, ${barrel.split('\n').length} lines)`);
