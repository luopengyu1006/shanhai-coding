/**
 * PreviewHost — 阶段 A.10
 *
 * 在 dev 模式下读 URL `?preview=<name>`，渲染对应组件 demo。
 * 非 dev 模式：返回 null（生产环境不暴露入口）。
 *
 * 同时展示 preview 列表（左侧导航），方便 Agent / 设计师快速跳转。
 */
import type { ReactNode } from 'react';
import { PREVIEWS, findPreview } from './registry.ts';

export function PreviewHost(): ReactNode {
  // 防御：仅在 dev 暴露
  if (!import.meta.env.DEV) return null;

  if (typeof window === 'undefined') {
    return <PreviewNotAvailable reason="no-window" />;
  }
  const params = new URLSearchParams(window.location.search);
  const name = params.get('preview');
  if (!name) {
    return <PreviewIndex />;
  }
  const entry = findPreview(name);
  if (!entry) {
    return <PreviewNotFound name={name} />;
  }
  const Component = entry.Component;
  return (
    <div className="zh-preview-host">
      <PreviewNav active={name} />
      <main className="zh-preview-main">
        <h1 className="zh-preview-title">{entry.label}</h1>
        <div className="zh-preview-stage">
          <Component />
        </div>
      </main>
    </div>
  );
}

function PreviewIndex(): ReactNode {
  return (
    <div className="zh-preview-host">
      <PreviewNav active={null} />
      <main className="zh-preview-main">
        <h1 className="zh-preview-title">组件预览</h1>
        <p style={{ color: 'var(--zh-ink-mute)', fontSize: 13 }}>
          从左侧选择组件；URL <code>?preview=&lt;name&gt;</code> 可深链。
        </p>
        <ul className="zh-preview-grid">
          {PREVIEWS.map((p) => (
            <li key={p.name}>
              <a href={`?preview=${p.name}`} className="zh-preview-card">
                <span className="zh-preview-card-name">{p.label}</span>
                <span className="zh-preview-card-id">{p.name}</span>
              </a>
            </li>
          ))}
        </ul>
      </main>
    </div>
  );
}

function PreviewNotFound({ name }: { name: string }): ReactNode {
  return (
    <div className="zh-preview-host">
      <PreviewNav active={null} />
      <main className="zh-preview-main">
        <h1 className="zh-preview-title">未找到 preview: {name}</h1>
        <p style={{ color: 'var(--zh-ink-mute)', fontSize: 13 }}>
          可用：{PREVIEWS.map((p) => p.name).join(', ')}
        </p>
      </main>
    </div>
  );
}

function PreviewNotAvailable({ reason }: { reason: string }): ReactNode {
  return (
    <div className="zh-preview-host">
      <main className="zh-preview-main">
        <h1 className="zh-preview-title">Preview 不可用</h1>
        <p style={{ color: 'var(--zh-ink-mute)', fontSize: 13 }}>{reason}</p>
      </main>
    </div>
  );
}

function PreviewNav({ active }: { active: string | null }): ReactNode {
  return (
    <nav className="zh-preview-nav" aria-label="preview 导航">
      <header className="zh-preview-nav-head">
        <span className="zh-preview-nav-title">Previews</span>
        <a href={active ? '?' : ''} className="zh-preview-nav-home">
          索引
        </a>
      </header>
      <ul>
        {PREVIEWS.map((p) => (
          <li key={p.name}>
            <a
              href={`?preview=${p.name}`}
              data-active={p.name === active ? 'true' : 'false'}
              className="zh-preview-nav-link"
            >
              {p.label}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
