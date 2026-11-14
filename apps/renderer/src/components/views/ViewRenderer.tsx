// biome-ignore-all lint/suspicious/noArrayIndexKey: ViewSpec 行是静态投影，不会重排
// ============================================================================
// ViewRenderer —— ViewSpec → React（ADR-0088）
//
//   兜底链（必须完整，任何一环都不能返回空白）：
//     未知 kind / custom 未注册 / 渲染异常
//       → markdown(source / props.source)
//       → fallbackText（工具结果原文）
//       → 「当前版本无法展示该视图」
//
//   ViewSpec 是纯数据；本文件是唯一的 HTML 化边界，不接受任意 JSX/HTML。
// ============================================================================

import type { ViewEnvelope, ViewSpec } from '@shanhai/contracts';
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Markdown } from '../../lib/markdown.tsx';
import { ResourceCard } from '../resource/ResourceCard.tsx';
import { CodeBlock } from './CodeBlock.tsx';

export interface ViewRendererProps {
  envelope: ViewEnvelope;
  fallbackText?: string;
  workspaceRoot?: string;
}

export function ViewRenderer({
  envelope,
  fallbackText,
  workspaceRoot,
}: ViewRendererProps): ReactNode {
  const view = envelope.view;
  const fallback = <ViewFallback {...(fallbackText !== undefined ? { text: fallbackText } : {})} />;

  // 版本兼容：不认识的高版本直接走兜底，不尝试猜测新语义。
  if (envelope.version > 1) return fallback;

  switch (view.kind) {
    case 'markdown':
      return <Markdown source={view.source} {...(workspaceRoot ? { workspaceRoot } : {})} />;
    case 'code':
      return (
        <CodeBlock
          code={view.source}
          {...(view.language !== undefined ? { language: view.language } : {})}
        />
      );
    case 'table':
      return <ViewTable view={view} />;
    case 'keyvalue':
      return <ViewKeyValue view={view} />;
    case 'list':
      return <ViewList view={view} />;
    case 'diff':
      return <ViewDiff view={view} />;
    case 'chart':
      return <ViewChart view={view} />;
    case 'image':
    case 'video':
    case 'audio':
    case 'html':
    case 'file':
    case 'pdf':
      return (
        <ResourceCard
          resource={{
            kind: view.kind,
            path: view.path,
            ...(view.title !== undefined ? { title: view.title } : {}),
            ...(view.mime !== undefined ? { mime: view.mime } : {}),
          }}
          {...(workspaceRoot ? { workspaceRoot } : {})}
          compact
        />
      );
    case 'custom': {
      const source = view.props['source'];
      if (typeof source === 'string') {
        return <Markdown source={source} {...(workspaceRoot ? { workspaceRoot } : {})} />;
      }
      return fallback;
    }
    default:
      return fallback;
  }
}

// ─── 基础视图 ────────────────────────────────────────────────────────────────

function ViewFrame({ caption, children }: { caption?: string; children: ReactNode }): ReactNode {
  return (
    <div className="zh-view">
      {caption !== undefined ? <div className="zh-view-caption">{caption}</div> : null}
      {children}
    </div>
  );
}

function ViewTable({ view }: { view: Extract<ViewSpec, { kind: 'table' }> }): ReactNode {
  const rows = view.rows.slice(0, 200);
  return (
    <ViewFrame {...(view.caption !== undefined ? { caption: view.caption } : {})}>
      <div className="zh-md-table-wrap">
        <table className="zh-md-table zh-view-table">
          <thead>
            <tr>
              {view.columns.map((c) => (
                <th key={c.key} style={c.align !== undefined ? { textAlign: c.align } : undefined}>
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={i}>
                {view.columns.map((c) => (
                  <td
                    key={c.key}
                    style={c.align !== undefined ? { textAlign: c.align } : undefined}
                  >
                    {String(row[c.key] ?? '')}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </ViewFrame>
  );
}

function ViewKeyValue({ view }: { view: Extract<ViewSpec, { kind: 'keyvalue' }> }): ReactNode {
  return (
    <ViewFrame {...(view.caption !== undefined ? { caption: view.caption } : {})}>
      <dl className="zh-view-kv">
        {view.items.map((item, i) => (
          <div className="zh-view-kv-row" key={`${item.label}:${i}`}>
            <dt>{item.label}</dt>
            <dd>{item.value}</dd>
          </div>
        ))}
      </dl>
    </ViewFrame>
  );
}

function ViewList({ view }: { view: Extract<ViewSpec, { kind: 'list' }> }): ReactNode {
  const Tag = view.ordered === true ? 'ol' : 'ul';
  return (
    <ViewFrame {...(view.caption !== undefined ? { caption: view.caption } : {})}>
      <Tag className="zh-view-list">
        {view.items.map((item, i) => (
          <li key={`${i}:${item}`}>{item}</li>
        ))}
      </Tag>
    </ViewFrame>
  );
}

function ViewDiff({ view }: { view: Extract<ViewSpec, { kind: 'diff' }> }): ReactNode {
  return (
    <ViewFrame>
      <div className="zh-view-diff-head">{view.path}</div>
      <pre className="zh-view-diff">
        {view.hunks.map((line, i) => (
          <div
            key={i}
            className="zh-view-diff-line"
            data-sign={line.startsWith('+') ? '+' : line.startsWith('-') ? '-' : undefined}
          >
            {line}
          </div>
        ))}
      </pre>
    </ViewFrame>
  );
}

function ViewChart({ view }: { view: Extract<ViewSpec, { kind: 'chart' }> }): ReactNode {
  const max = Math.max(...view.items.map((i) => i.value), 0);
  return (
    <ViewFrame {...(view.caption !== undefined ? { caption: view.caption } : {})}>
      <div className="zh-view-chart">
        {view.items.map((item, i) => {
          const ratio = max > 0 ? Math.max(0, Math.min(1, item.value / max)) : 0;
          return (
            <div className="zh-view-chart-row" key={`${i}:${item.label}`}>
              <span className="zh-view-chart-label" title={item.label}>
                {item.label}
              </span>
              <span className="zh-view-chart-track">
                <span
                  className="zh-view-chart-bar"
                  style={{ width: `${Math.round(ratio * 100)}%` }}
                />
              </span>
              <span className="zh-view-chart-value">{item.value}</span>
            </div>
          );
        })}
      </div>
    </ViewFrame>
  );
}

function ViewFallback({ text }: { text?: string }): ReactNode {
  const body = text?.trim() ?? '';
  if (body.length === 0) {
    return <div className="zh-view-fallback">当前版本无法展示该视图</div>;
  }
  return (
    <div className="zh-view">
      <pre className="zh-view-fallback">{body}</pre>
    </div>
  );
}

// ─── 错误边界：渲染器抛错不得吞掉工具结果 ──────────────────────────────────

export class ViewErrorBoundary extends Component<
  { fallbackText?: string; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    // 仅诊断；展示层已降级为纯文本。
    // eslint-disable-next-line no-console
    console.warn('[shanhai:view] render failed', error.message, info.componentStack);
  }

  override render(): ReactNode {
    if (this.state.failed) {
      return (
        <ViewFallback
          {...(this.props.fallbackText !== undefined ? { text: this.props.fallbackText } : {})}
        />
      );
    }
    return this.props.children;
  }
}
