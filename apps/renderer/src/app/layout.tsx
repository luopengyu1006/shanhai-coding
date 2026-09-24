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

export function computeHunks(original: string, modified: string): DiffHunk[] {
  const o = original.split('\n');
  const m = modified.split('\n');
  const hunks: DiffHunk[] = [];
  let i = 0;
  let j = 0;
  while (i < o.length || j < m.length) {
    if (o[i] === m[j]) {
      i += 1;
      j += 1;
      continue;
    }
    const start = j + 1;
    let additions = 0;
    let deletions = 0;
    while (i < o.length && o[i] !== m[j]) {
      deletions += 1;
      i += 1;
    }
    while (j < m.length && (i >= o.length || o[i] !== m[j])) {
      additions += 1;
      j += 1;
    }
    hunks.push({ startLine: start, endLine: j, additions, deletions });
  }
  return hunks;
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
            <tr key={`o-${i}`} className="diff-row-deleted">
              <td className="line-no">{i + 1}</td>
              <td className="marker">-</td>
              <td className="code">{line}</td>
            </tr>
          ))}
          {modified.split('\n').map((line, i) => (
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
    const value = e.currentTarget.value.trim();
    if (!value) return;
    onSend(value);
    e.currentTarget.value = '';
  }
  return (
    <form onSubmit={handleSubmit} className="input-box">
      <textarea placeholder={placeholder} rows={multiLine ? 3 : 1} />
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
