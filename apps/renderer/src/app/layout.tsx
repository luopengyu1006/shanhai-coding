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
        <h2 className="permission-card-title">需要确认：{tool}</h2>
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
          <li
            key={s.id}
            data-active={activeSessionId === s.id ? 'true' : 'false'}
            data-session-id={s.id}
          >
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

// SPEC §11.2 + §19 M5-15 — YOLO 模式完整 UI 面板
//
//   §11.2 不可豁免项（YOLO 不覆盖）：
//     1) tier='destructive' 的工具（rm -rf / mkfs / shutdown 等）
//     2) 工作区外的写入（任何 path 不在 workspaceRoot 下）
//
//   本组件（纯展示，§0.1 硬规则 9）：
//     * 警示条 + TTL 倒计时（parent 提供 currentTimeMs / expiresAt；纯函数式渲染，无副作用）
//     * 工作区路径确认
//     * 风险清单勾选（parent 提供 understoodRisks[]）
//     * 不可豁免项清单（destructive + outside-workspace）
//     * 关闭按钮（onDisable）

/**
 * SPEC §11.2 不可豁免项的 UI 标识常量。
 *   每项的语义是「即使 YOLO 开启，仍需要用户逐次确认」。
 */
export const NON_WAIVABLE_PRESETS = [
  {
    key: 'tier_destructive',
    label: 'destructive 等级工具（如 rm -rf / mkfs / shutdown / git push --force 等）',
  },
  {
    key: 'outside_workspace',
    label: '工作区外的写入（任何 path 不在 workspaceRoot 之下）',
  },
] as const;

export interface YoloRiskItem {
  /** 风险项稳定标识（父组件用 key 控制勾选状态） */
  key: string;
  /** 风险项标题 */
  label: string;
  /** 详情描述（可选） */
  detail?: string;
  /** 用户是否已勾选确认（仅展示用，state 由 parent 管理） */
  checked: boolean;
}

export interface YoloPanelProps {
  /** YOLO 是否激活（false 时整面板不渲染） */
  visible: boolean;
  /** 当前生效的工作区根（与 Guard.yolo.workspaceRoot 一致） */
  workspaceRoot: string;
  /** YOLO 到期时间（ISO 字符串；null = 永不过期） */
  expiresAt: string | null;
  /** 当前时间（毫秒）。由父组件提供，便于测试确定性 */
  currentTimeMs: number;
  /** 用户勾选过的风险清单 */
  understoodRisks: readonly YoloRiskItem[];
  /** 不可豁免项（来自 §11.2 规则）；为空时使用 NON_WAIVABLE_PRESETS */
  nonWaivableItems?: readonly { key: string; label: string }[];
  /** 用户切换某项勾选状态（key 即 understoodRisks[].key） */
  onToggleRisk?: (key: string, next: boolean) => void;
  /** 用户点「关闭 YOLO」 */
  onDisable?: () => void;
  /** 用户点「确认开启」/「续期」（parent 用于校验全部勾选 + 路径匹配） */
  onConfirm?: () => void;
}

function formatTtl(remainingMs: number): string {
  if (remainingMs <= 0) return '00:00:00';
  const totalSeconds = Math.floor(remainingMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number): string => (n < 10 ? `0${n}` : `${n}`);
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

export function YoloPanel({
  visible,
  workspaceRoot,
  expiresAt,
  currentTimeMs,
  understoodRisks,
  nonWaivableItems,
  onToggleRisk,
  onDisable,
  onConfirm,
}: YoloPanelProps): ReactNode | null {
  if (!visible) return null;
  const remainingMs = expiresAt != null ? Date.parse(expiresAt) - currentTimeMs : null;
  const expired = remainingMs != null && remainingMs <= 0;
  const items = nonWaivableItems ?? NON_WAIVABLE_PRESETS;
  const allChecked = understoodRisks.length > 0 && understoodRisks.every((r) => r.checked);

  return (
    <section
      aria-label="YOLO 模式"
      className="yolo-panel"
      data-expired={expired ? 'true' : 'false'}
      data-active="true"
    >
      <header className="yolo-panel-header">
        <span className="yolo-warning-icon" aria-hidden="true">
          ⚠️
        </span>
        <h3 className="yolo-title">YOLO 全自主模式已开启</h3>
        <span className="yolo-ttl" data-testid="yolo-ttl" aria-live="polite">
          {remainingMs != null ? `TTL 剩余 ${formatTtl(remainingMs)}` : 'TTL 永不过期'}
        </span>
        <button type="button" className="yolo-disable" onClick={onDisable} disabled={!onDisable}>
          关闭 YOLO
        </button>
      </header>

      <div className="yolo-workspace">
        <span className="yolo-label">工作区：</span>
        <code className="yolo-workspace-path" data-testid="yolo-workspace">
          {workspaceRoot}
        </code>
      </div>

      <div className="yolo-risks">
        <h4 className="yolo-section-title">风险清单（必须全部勾选才能开启/续期）</h4>
        <ul className="yolo-risk-list">
          {understoodRisks.map((risk) => (
            <li
              key={risk.key}
              className="yolo-risk-item"
              data-checked={risk.checked ? 'true' : 'false'}
            >
              <label>
                <input
                  type="checkbox"
                  checked={risk.checked}
                  disabled={!onToggleRisk}
                  onChange={(e) => onToggleRisk?.(risk.key, e.currentTarget.checked)}
                />
                <span className="yolo-risk-label">{risk.label}</span>
                {risk.detail ? <span className="yolo-risk-detail">{risk.detail}</span> : null}
              </label>
            </li>
          ))}
        </ul>
        {understoodRisks.length === 0 ? <p className="yolo-empty">尚未配置风险清单</p> : null}
      </div>

      <div className="yolo-nonwaivable">
        <h4 className="yolo-section-title">不可豁免项（即便 YOLO 开启，这些操作仍需每次确认）</h4>
        <ul className="yolo-nonwaivable-list" data-testid="yolo-nonwaivable">
          {items.map((item) => (
            <li key={item.key} className="yolo-nonwaivable-item">
              <span className="yolo-nonwaivable-marker" aria-hidden="true">
                🔒
              </span>
              <span className="yolo-nonwaivable-label">{item.label}</span>
            </li>
          ))}
        </ul>
      </div>

      <footer className="yolo-panel-footer">
        <button
          type="button"
          className="yolo-confirm"
          onClick={onConfirm}
          disabled={!onConfirm || !allChecked || expired}
          data-testid="yolo-confirm"
        >
          确认开启 / 续期
        </button>
        {expired ? (
          <span className="yolo-expired-warning">YOLO 已到期，所有写操作恢复为「每次确认」</span>
        ) : null}
      </footer>
    </section>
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

// SPEC §10.4 规则 3 / §19 M5-05 / §47 — 未提交 snapshot 检测的恢复提示横幅
//
//   进程被 SIGKILL 时 capture 写到一半；FileBackupSnapshot 留下 .pending.json。
//   下次启动时：
//     1) boot 调用 recovery-service.selfHealOnBoot()（已有 §10.4 规则 1）
//     2) boot 同时调 runtime.probeUncommittedSnapshot() 检测 SIGKILL 残留
//     3) renderer 展示 UncommittedSnapshotBanner —— 用户选择：
//        - 「保留当前 worktree」（保留未完成的写操作）：调 onKeep() → clearUncommittedSnapshot
//        - 「回滚到 checkpoint」（撤销半成品）：调 onRollback() → 调 snapshot.restore + clearUncommittedSnapshot
//     4) 用户做决定前 banner 不可关闭（强制二选一）。
//
//   §0.1 纪律：
//     * 纯展示组件，无副作用；事件由调用方通过 props 注入。
//     * 仅在 visible=true 时渲染；否则返回 null。
//     * 不可豁免项无（用户必须显式决策）。

export interface UncommittedSnapshotBannerProps {
  /** probeUncommittedSnapshot() 的结果 */
  probe: {
    hasUncommitted: boolean;
    checkpointId?: string;
    reason?: string;
  } | null;
  /** 用户点「保留当前」 → 父组件调 clearUncommittedSnapshot() */
  onKeep?(): void;
  /** 用户点「回滚」 → 父组件调 checkpoint_restore(checkpointId) + clearUncommittedSnapshot() */
  onRollback?(): void;
  /** 父组件是否正在处理用户决定（按钮 disabled） */
  busy?: boolean;
}

export function UncommittedSnapshotBanner({
  probe,
  onKeep,
  onRollback,
  busy,
}: UncommittedSnapshotBannerProps): ReactNode | null {
  if (!probe?.hasUncommitted) return null;
  return (
    <div
      role="alert"
      aria-live="assertive"
      className="uncommitted-banner"
      data-testid="uncommitted-snapshot-banner"
    >
      <div className="uncommitted-icon" aria-hidden="true">
        ⚠️
      </div>
      <div className="uncommitted-body">
        <h3 className="uncommitted-title">上次会话异常中断，可能存在未完成的写操作</h3>
        <p className="uncommitted-detail">
          检测到 checkpoint
          {probe.checkpointId ? (
            <code className="uncommitted-id" data-testid="uncommitted-checkpoint-id">
              {probe.checkpointId.slice(0, 16)}
            </code>
          ) : (
            <span>（无 id）</span>
          )}
          的 pending 标记
          {probe.reason ? (
            <span className="uncommitted-reason">{probe.reason}</span>
          ) : null}
          。 请选择：
        </p>
        <div className="uncommitted-actions">
          <button
            type="button"
            className="uncommitted-keep"
            onClick={onKeep}
            disabled={busy || !onKeep}
            data-testid="uncommitted-snapshot-keep"
          >
            保留当前（信任未完成的写）
          </button>
          <button
            type="button"
            className="uncommitted-rollback"
            onClick={onRollback}
            disabled={busy || !onRollback}
            data-testid="uncommitted-snapshot-rollback"
          >
            回滚到 checkpoint（撤销半成品）
          </button>
        </div>
      </div>
    </div>
  );
}
