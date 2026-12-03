/**
 * MessageNavigator — 中间栏右侧的用户输入快捷导航条
 *
 * 设计：
 *   - 默认态：右侧一窄竖条，每条用户输入对应一个小横杠（朱砂色）
 *   - 悬浮态：向左展开一个浮层面板，每行展示一条用户输入的截断文本
 *   - 点击行/横杠：平滑滚动到该消息位置
 *
 * 颜色走 --zh-nav-* 变量（tokens.css 定义默认值，皮肤可覆盖）。
 */

import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';

interface NavMark {
  id: string;
  text: string;
  /** 0~1：在可滚动区间内的相对位置 */
  ratio: number;
}

export interface MessageNavigatorProps {
  /** .zh-messages 滚动容器 ref */
  scrollRef: React.RefObject<HTMLDivElement | null>;
  /** 当前会话消息列表（取 role='user' 的做导航标记） */
  messages: readonly { id: string; role: string; text: string }[];
}

export function MessageNavigator({ scrollRef, messages }: MessageNavigatorProps): ReactNode {
  const [marks, setMarks] = useState<NavMark[]>([]);
  const [panelOpen, setPanelOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  // 面板打开时滚到底部，默认展示最后几条
  useEffect(() => {
    if (panelOpen && panelRef.current) {
      panelRef.current.scrollTop = panelRef.current.scrollHeight;
    }
  }, [panelOpen]);

  const measure = useCallback(() => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const el = scrollRef.current;
      if (!el) return;
      const userMsgs = messages.filter((m) => m.role === 'user');
      if (userMsgs.length === 0) {
        setMarks([]);
        return;
      }
      const userEls = Array.from(el.querySelectorAll<HTMLElement>('.message-user'));
      const scrollable = Math.max(1, el.scrollHeight - el.clientHeight);
      const next: NavMark[] = [];
      for (let i = 0; i < userEls.length && i < userMsgs.length; i++) {
        const ue = userEls[i];
        if (!ue) continue;
        const msg = userMsgs[i];
        if (!msg) continue;
        const ratio = scrollable > 0 ? ue.offsetTop / scrollable : 0;
        next.push({
          id: msg.id,
          text: msg.text,
          ratio: Math.min(1, Math.max(0, ratio)),
        });
      }
      setMarks(next);
    });
  }, [scrollRef, messages]);

  useEffect(() => {
    measure();
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = (): void => measure();
    el.addEventListener('scroll', onScroll, { passive: true });
    const ro = new ResizeObserver(() => measure());
    ro.observe(el);
    const children = el.children;
    for (let i = 0; i < children.length; i++) {
      ro.observe(children[i] as Element);
    }
    return () => {
      el.removeEventListener('scroll', onScroll);
      ro.disconnect();
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, [measure, scrollRef]);

  const scrollToMessage = useCallback(
    (id: string): void => {
      const el = scrollRef.current;
      if (!el) return;
      const target = el.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    },
    [scrollRef],
  );

  if (marks.length === 0) return null;

  return (
    <nav
      className="zh-nav-strip"
      aria-label="用户输入导航"
      onMouseEnter={() => setPanelOpen(true)}
      onMouseLeave={() => {
        setPanelOpen(false);
        setActiveIdx(null);
      }}
    >
      {/* 悬浮展开面板 */}
      {panelOpen ? (
        <div className="zh-nav-panel" ref={panelRef} role="listbox" aria-label="用户输入导航">
          {marks.map((m, i) => (
            <div
              key={m.id}
              className={`zh-nav-row${activeIdx === i ? ' zh-nav-row--active' : ''}`}
              role="option"
              aria-selected={activeIdx === i}
              tabIndex={0}
              onClick={() => scrollToMessage(m.id)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  scrollToMessage(m.id);
                }
              }}
              onMouseEnter={() => setActiveIdx(i)}
            >
              <span className="zh-nav-row-idx">{i + 1}</span>
              <span className="zh-nav-row-text">{m.text || '(空消息)'}</span>
            </div>
          ))}
        </div>
      ) : null}

      {/* 竖条 + 横杠标记 */}
      <div className="zh-nav-marks">
        {marks.map((m, i) => (
          <button
            key={m.id}
            type="button"
            className={`zh-nav-mark${activeIdx === i ? ' zh-nav-mark--active' : ''}`}
            style={{ top: `${m.ratio * 100}%` }}
            aria-label={`跳转到第 ${i + 1} 条输入`}
            onClick={() => scrollToMessage(m.id)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                scrollToMessage(m.id);
              }
            }}
            onMouseEnter={() => setActiveIdx(i)}
          />
        ))}
      </div>
    </nav>
  );
}
