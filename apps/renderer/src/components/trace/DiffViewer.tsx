// ============================================================================
// trace/DiffViewer.tsx
// 阶段 A.4 抽取自 src/app/layout.tsx（原行 112-120,122-127,197-202,204-263）
// 仅迁移组件本体；事件 / 状态由调用方通过 props 注入，便于单元测试。
// ============================================================================

import type { ReactNode } from 'react';

export interface DiffViewerProps {
  original: string;
  modified: string;
  path: string;
  onAcceptHunk?: (hunkIndex: number) => void;
  onRejectHunk?: (hunkIndex: number) => void;
  onAcceptFile?: () => void;
  onRejectFile?: () => void;
}

export interface DiffHunk {
  startLine: number;
  endLine: number;
  additions: number;
  deletions: number;
}

type DiffOp = { kind: 'equal' | 'del' | 'add'; oIdx: number; mIdx: number };

function buildLcsTable(o: string[], m: string[]): number[][] {
  const n = o.length;
  const mm = m.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(mm + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = dp[i];
    const next = dp[i + 1];
    if (!row || !next) continue;
    for (let j = mm - 1; j >= 0; j -= 1) {
      row[j] = o[i] === m[j] ? (next[j + 1] ?? 0) + 1 : Math.max(next[j] ?? 0, row[j + 1] ?? 0);
    }
  }
  return dp;
}

function buildEditScript(o: string[], m: string[], dp: number[][]): DiffOp[] {
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < o.length && j < m.length) {
    if (o[i] === m[j]) {
      ops.push({ kind: 'equal', oIdx: i, mIdx: j });
      i += 1;
      j += 1;
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      ops.push({ kind: 'del', oIdx: i, mIdx: j });
      i += 1;
    } else {
      ops.push({ kind: 'add', oIdx: i, mIdx: j });
      j += 1;
    }
  }
  while (i < o.length) {
    ops.push({ kind: 'del', oIdx: i, mIdx: j });
    i += 1;
  }
  while (j < m.length) {
    ops.push({ kind: 'add', oIdx: i, mIdx: j });
    j += 1;
  }
  return ops;
}

function groupHunks(ops: DiffOp[]): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | null = null;
  for (const op of ops) {
    if (op.kind === 'equal') {
      if (current) hunks.push(current);
      current = null;
      continue;
    }
    if (!current) {
      current = { startLine: op.mIdx + 1, endLine: op.mIdx, additions: 0, deletions: 0 };
    }
    if (op.kind === 'add') {
      current.additions += 1;
      current.endLine = op.mIdx + 1;
    } else {
      current.deletions += 1;
    }
  }
  if (current) hunks.push(current);
  return hunks;
}

export function computeHunks(original: string, modified: string): DiffHunk[] {
  const o = original.split('\n');
  const m = modified.split('\n');
  const dp = buildLcsTable(o, m);
  return groupHunks(buildEditScript(o, m, dp));
}

export function DiffViewer({
  original,
  modified,
  path,
  onAcceptHunk,
  onRejectHunk,
  onAcceptFile,
  onRejectFile,
}: DiffViewerProps): ReactNode {
  const hunks = computeHunks(original, modified);
  return (
    <section className="diff-viewer" data-path={path}>
      <header>
        <span className="path">{path}</span>
        <button type="button" onClick={onAcceptFile}>
          全部接受
        </button>
        <button type="button" onClick={onRejectFile}>
          全部拒绝
        </button>
      </header>
      <table>
        <tbody>
          {original.split('\n').map((line, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: diff 行按位置对齐，索引即稳定标识
            <tr key={`o-${i}`} className="diff-row-deleted">
              <td className="line-no">{i + 1}</td>
              <td className="marker">-</td>
              <td className="code">{line}</td>
            </tr>
          ))}
          {modified.split('\n').map((line, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: diff 行按位置对齐，索引即稳定标识
            <tr key={`m-${i}`} className="diff-row-added">
              <td className="line-no">{i + 1}</td>
              <td className="marker">+</td>
              <td className="code">{line}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <footer>
        {hunks.map((h, idx) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: hunk 序号即其稳定标识
          <div className="hunk-controls" key={idx}>
            <span>
              hunk {idx + 1}: +{h.additions}/-{h.deletions}
            </span>
            <button type="button" onClick={() => onAcceptHunk?.(idx)}>
              接受
            </button>
            <button type="button" onClick={() => onRejectHunk?.(idx)}>
              拒绝
            </button>
          </div>
        ))}
      </footer>
    </section>
  );
}
