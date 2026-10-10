// SPEC §14.2 Renderer 骨架 + 关键面板
// 仅使用 React 18 + Tailwind + shadcn/ui（这里以最小可编译的 React 组件实现骨架，CSS 主题走 CSS 变量桥接）
// 该实现保持纯函数式、无副作用、纯展示；事件与状态从 store 注入便于单元测试。

import type { FormEvent, ReactNode } from 'react';

export interface ChatMessageProps {
  id: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  text: string;
  streaming?: boolean;
  timestamp: string;
}

export function ChatMessage({ role, text, streaming }: ChatMessageProps): ReactNode {
  return (
    <div className={`message message-${role}`} data-streaming={streaming ? 'true' : 'false'}>
      <span className="role">{role}</span>
      <span className="text">{text}</span>
    </div>
  );
}

export interface ToolCardProps {
  name: string;
  argsSummary: string;
  status:
    | 'pending'
    | 'awaiting_permission'
    | 'running'
    | 'succeeded'
    | 'failed'
    | 'denied'
    | 'aborted'
    | 'externalized';
  durationMs?: number;
  resultPreview?: string;
  isError: boolean;
}

export function ToolCard({
  name,
  argsSummary,
  status,
  durationMs,
  resultPreview,
  isError,
}: ToolCardProps): ReactNode {
  return (
    <details className="tool-card" data-status={status} data-error={isError ? 'true' : 'false'}>
      <summary>
        <span className="tool-name">{name}</span>
        <span className="tool-args">{argsSummary}</span>
        <span className="tool-status">{status}</span>
        {durationMs != null ? <span className="tool-duration">{durationMs}ms</span> : null}
      </summary>
      {resultPreview ? <pre className="tool-preview">{resultPreview}</pre> : null}
    </details>
  );
}

export interface PermissionDialogProps {
  visible: boolean;
  tool: string;
  tier: 'read' | 'write' | 'execute' | 'network' | 'destructive';
  argsSummary: string;
  diffPreview?: string;
  command?: string;
  onDecide(decision: 'allow' | 'deny' | 'allow_session' | 'allow_project' | 'allow_global'): void;
}

export function PermissionDialog({
  visible,
  tool,
  tier,
  argsSummary,
  diffPreview,
  command,
  onDecide,
}: PermissionDialogProps): ReactNode | null {
  if (!visible) return null;
  return (
    <div role="dialog" aria-modal="true" className="permission-dialog">
      <div className={`permission-card tier-${tier}`}>
        <h3>需要确认：{tool}</h3>
        <p>等级：{tier}</p>
        <p>{argsSummary}</p>
        {diffPreview ? <pre>{diffPreview}</pre> : null}
        {command ? <code>{command}</code> : null}
        <div className="permission-actions">
          <button type="button" onClick={() => onDecide('allow')}>
            A · 允许一次
          </button>
          <button type="button" onClick={() => onDecide('allow_session')}>
            S · 本会话允许
          </button>
          <button type="button" onClick={() => onDecide('deny')}>
            D · 拒绝
          </button>
          <button type="button" onClick={() => onDecide('allow_project')}>
            P · 项目允许
          </button>
          <button type="button" onClick={() => onDecide('allow_global')}>
            G · 全局允许
          </button>
        </div>
      </div>
    </div>
  );
}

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

export interface InputBoxProps {
  placeholder: string;
  onSend(text: string): void;
  onInterrupt(): void;
  busy: boolean;
  multiLine?: boolean;
}

export function InputBox({
  placeholder,
  onSend,
  onInterrupt,
  busy,
  multiLine,
}: InputBoxProps): ReactNode {
  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const raw = new FormData(form).get('input');
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value) return;
    onSend(value);
    form.reset();
  }
  return (
    <form onSubmit={handleSubmit} className="input-box">
      <textarea name="input" placeholder={placeholder} rows={multiLine ? 3 : 1} />
      <div className="input-actions">
        <button type="submit" disabled={busy}>
          发送
        </button>
        <button type="button" onClick={onInterrupt} disabled={!busy}>
          中断
        </button>
      </div>
    </form>
  );
}

export interface SessionListProps {
  sessions: Array<{ id: string; title: string; updatedAt: string }>;
  activeSessionId: string | null;
  onSelect(id: string): void;
  onCreate(): void;
}

export function SessionList({
  sessions,
  activeSessionId,
  onSelect,
  onCreate,
}: SessionListProps): ReactNode {
  return (
    <aside className="session-list">
      <header>
        <button type="button" onClick={onCreate}>
          + 新建会话
        </button>
      </header>
      <ul>
        {sessions.map((s) => (
          <li key={s.id} className={activeSessionId === s.id ? 'active' : ''}>
            <button type="button" className="session-item" onClick={() => onSelect(s.id)}>
              <span className="title">{s.title}</span>
              <span className="updated">{s.updatedAt}</span>
            </button>
          </li>
        ))}
      </ul>
    </aside>
  );
}

export interface DashboardProps {
  contextUsageRatio: number;
  cachedRatio: number;
  promptCost: number;
  completionCost: number;
  cachedCost: number;
  totalCost: number;
}

export function Dashboard({
  contextUsageRatio,
  cachedRatio,
  promptCost,
  completionCost,
  cachedCost,
  totalCost,
}: DashboardProps): ReactNode {
  return (
    <aside className="dashboard">
      <h3>Token / 费用</h3>
      <div className="bar" data-usage={contextUsageRatio}>
        <span className="used" style={{ width: `${Math.min(1, contextUsageRatio) * 100}%` }} />
      </div>
      <p>缓存命中率 {(cachedRatio * 100).toFixed(1)}%</p>
      <ul>
        <li>Prompt: ${promptCost.toFixed(4)}</li>
        <li>Cached: ${cachedCost.toFixed(4)}</li>
        <li>Completion: ${completionCost.toFixed(4)}</li>
        <li>Total: ${totalCost.toFixed(4)}</li>
      </ul>
    </aside>
  );
}

export interface YoloBannerProps {
  visible: boolean;
  workspace: string | null;
  remainingMs: number | null;
}

export function YoloBanner({ visible, workspace, remainingMs }: YoloBannerProps): ReactNode | null {
  if (!visible) return null;
  const remaining = remainingMs != null ? new Date(remainingMs).toISOString().slice(11, 19) : '∞';
  return (
    <div role="alert" className="yolo-banner">
      ⚠️ YOLO 全自主模式 · 工作区: {workspace ?? '?'} · 剩余 {remaining}
    </div>
  );
}

// SPEC §19 M5-04 — 快照时间线 + diff 预览 UI 组件
//
//   CheckpointTimeline — 按时间倒序列出 checkpoint，每行可触发 diff 预览 / restore。
//   CheckpointDiffPreview — 把 checkpoint_diff 工具的输出渲染成「文件 diff 列表」
//   （单击展开 unified diff；rollback 按钮触发 checkpoint_restore 二次确认）。
//
//   §0.1 纪律：
//     * 纯展示组件，无副作用；事件与状态由调用方通过 props 注入。
//     * 时间线按 createdAt DESC 排序（最近的在最上）。
//     * restore 必须 dryRun 走一次后才显示「确认回滚」按钮（§11.5 安全性）。

export interface CheckpointTimelineItem {
  id: string;
  reason: string;
  fileCount: number;
  sizeBytes: number;
  createdAt: string;
  message: string;
}

export interface CheckpointTimelineProps {
  checkpoints: readonly CheckpointTimelineItem[];
  activeCheckpointId: string | null;
  backend: 'shadow_git' | 'file_backup' | 'disabled';
  onSelect(id: string): void;
  onRestoreDryRun(id: string, paths?: readonly string[]): void;
  onRestoreConfirm(id: string, paths?: readonly string[]): void;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function reasonLabel(reason: string): string {
  switch (reason) {
    case 'run_start':
      return '启动';
    case 'before_write_batch':
      return '写前';
    case 'before_dangerous':
      return '危险前';
    case 'periodic':
      return '周期';
    case 'manual':
      return '手动';
    default:
      return reason;
  }
}

export function CheckpointTimeline({
  checkpoints,
  activeCheckpointId,
  backend,
  onSelect,
  onRestoreDryRun,
  onRestoreConfirm,
}: CheckpointTimelineProps): ReactNode {
  const disabled = backend === 'disabled';
  const sorted = [...checkpoints].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return (
    <section className="checkpoint-timeline" data-backend={backend}>
      <header>
        <h3>快照时间线</h3>
        <span className="backend-tag">{backend}</span>
      </header>
      {disabled ? (
        <p className="empty">快照不可用：disabled 后端（无 shadow_git / file_backup）</p>
      ) : sorted.length === 0 ? (
        <p className="empty">暂无 checkpoint</p>
      ) : (
        <ol>
          {sorted.map((c) => {
            const isActive = c.id === activeCheckpointId;
            return (
              <li key={c.id} className={isActive ? 'active' : ''}>
                <button type="button" className="select" onClick={() => onSelect(c.id)}>
                  <span className="reason">{reasonLabel(c.reason)}</span>
                  <span className="time">{c.createdAt.slice(0, 19).replace('T', ' ')}</span>
                  <span className="meta">
                    {c.fileCount} 文件 · {formatSize(c.sizeBytes)}
                  </span>
                  <span className="msg">{c.message}</span>
                </button>
                <button
                  type="button"
                  className="restore-dry"
                  onClick={() => onRestoreDryRun(c.id)}
                  disabled={disabled}
                >
                  预览回滚
                </button>
                {isActive ? (
                  <button
                    type="button"
                    className="restore-confirm"
                    onClick={() => onRestoreConfirm(c.id)}
                    disabled={disabled}
                  >
                    确认回滚
                  </button>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

export interface CheckpointDiffPreviewFile {
  path: string;
  changeType: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
  unifiedDiff?: string;
}

export interface CheckpointDiffPreviewProps {
  fromCheckpointId: string;
  toCheckpointId: string | 'worktree';
  files: readonly CheckpointDiffPreviewFile[];
  totalAdditions: number;
  totalDeletions: number;
  // 仅「确认回滚」二次确认用；不渲染 dryRun 状态
  onAcceptRestore?(): void;
}

function changeTypeLabel(t: CheckpointDiffPreviewFile['changeType']): string {
  switch (t) {
    case 'added':
      return '新增';
    case 'modified':
      return '修改';
    case 'deleted':
      return '删除';
    case 'renamed':
      return '改名';
    default:
      return t;
  }
}

export function CheckpointDiffPreview({
  fromCheckpointId,
  toCheckpointId,
  files,
  totalAdditions,
  totalDeletions,
  onAcceptRestore,
}: CheckpointDiffPreviewProps): ReactNode {
  return (
    <section className="checkpoint-diff-preview">
      <header>
        <h3>Diff 预览</h3>
        <span className="from">{fromCheckpointId.slice(0, 12)}</span>
        <span>→</span>
        <span className="to">
          {toCheckpointId === 'worktree' ? 'worktree' : toCheckpointId.slice(0, 12)}
        </span>
        <span className="totals">
          添加 {totalAdditions} / 删除 {totalDeletions}
        </span>
      </header>
      {files.length === 0 ? (
        <p className="empty">无差异</p>
      ) : (
        <ul>
          {files.map((f) => (
            <li key={f.path} data-change={f.changeType}>
              <details>
                <summary>
                  <span className="badge">{changeTypeLabel(f.changeType)}</span>
                  <span className="path">{f.path}</span>
                  <span className="counts">
                    添加 {f.additions} / 删除 {f.deletions}
                  </span>
                </summary>
                {f.unifiedDiff ? (
                  <pre className="unified-diff">{f.unifiedDiff}</pre>
                ) : (
                  <p className="no-diff">
                    （未展开 unified diff；调 checkpoint_diff 时设 includeUnified=true）
                  </p>
                )}
              </details>
            </li>
          ))}
        </ul>
      )}
      {onAcceptRestore ? (
        <footer>
          <button type="button" className="accept-restore" onClick={onAcceptRestore}>
            确认回滚到 {fromCheckpointId.slice(0, 12)}
          </button>
        </footer>
      ) : null}
    </section>
  );
}
