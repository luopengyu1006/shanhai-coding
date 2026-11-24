import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { formatSessionDate, SessionList, sessionProjectLabel } from './SessionList.tsx';

describe('components/session/SessionList', () => {
  const sessions = [
    { id: 'a', title: 'A', updatedAt: '2026-10-13T10:00:00.000Z' },
    { id: 'b', title: 'B', updatedAt: '2026-10-13T11:00:00.000Z' },
  ];

  it('渲染所有会话条目', () => {
    const html = renderToStaticMarkup(
      <SessionList
        sessions={sessions}
        activeSessionId="a"
        onSelect={() => undefined}
        onCreate={() => undefined}
      />,
    );
    expect(html).toContain('A');
    expect(html).toContain('B');
    expect(html).toContain('+ 新建会话');
  });

  it('data-active 跟随 activeSessionId 切换', () => {
    const html = renderToStaticMarkup(
      <SessionList
        sessions={sessions}
        activeSessionId="a"
        onSelect={() => undefined}
        onCreate={() => undefined}
      />,
    );
    expect(html).toMatch(/<li[^>]*data-active="true"[^>]*data-session-id="a"/);
    expect(html).toMatch(/<li[^>]*data-active="false"[^>]*data-session-id="b"/);
  });

  it('展示会话绑定的项目名（多项目并行）', () => {
    const html = renderToStaticMarkup(
      <SessionList
        sessions={[
          { ...sessions[0]!, workspaceRoot: 'd:/work/alpha' },
          { ...sessions[1]!, workspaceRoot: 'd:/work/beta' },
        ]}
        activeSessionId="a"
        onSelect={() => undefined}
        onCreate={() => undefined}
      />,
    );
    expect(html).toContain('session-item-project');
    expect(html).toContain('alpha');
    expect(html).toContain('beta');
    expect(html.match(/data-testid="session-item-project"/g)).toHaveLength(2);
  });

  it('未绑定目录时不渲染项目徽标', () => {
    const html = renderToStaticMarkup(
      <SessionList
        sessions={sessions}
        activeSessionId="a"
        onSelect={() => undefined}
        onCreate={() => undefined}
      />,
    );
    expect(html).not.toContain('session-item-project');
  });

  it('sessionProjectLabel 兼容两种分隔符', () => {
    expect(sessionProjectLabel('d:/work/alpha')).toBe('alpha');
    expect(sessionProjectLabel('d:\\work\\beta')).toBe('beta');
    expect(sessionProjectLabel(undefined)).toBe('');
  });

  // docs/PLAN-multi-session-parallel P5：并行运行徽标
  it('runningIds 内会话渲染徽标 + data-running="true"', () => {
    const html = renderToStaticMarkup(
      <SessionList
        sessions={sessions}
        activeSessionId="a"
        onSelect={() => undefined}
        onCreate={() => undefined}
        runningIds={['a']}
      />,
    );
    expect(html).toMatch(/<li[^>]*data-running="true"[^>]*data-session-id="a"/);
    expect(html).toMatch(/<li[^>]*data-running="false"[^>]*data-session-id="b"/);
    expect(html).toContain('session-running-badge');
    expect(html).toContain('session-running-dot');
  });

  it('runningIds 为空 / 未传 → 无徽标', () => {
    const html = renderToStaticMarkup(
      <SessionList
        sessions={sessions}
        activeSessionId="a"
        onSelect={() => undefined}
        onCreate={() => undefined}
      />,
    );
    expect(html).not.toContain('session-running-badge');
  });

  // §Sidebar-result-badge：运行结束后的静态「结果未读」标识
  it('resultBadges 内会话渲染静态徽标 + data-badge', () => {
    const html = renderToStaticMarkup(
      <SessionList
        sessions={sessions}
        activeSessionId="a"
        onSelect={() => undefined}
        onCreate={() => undefined}
        resultBadges={{ b: 'completed' }}
      />,
    );
    expect(html).toContain('session-result-badge');
    expect(html).toContain('data-badge="completed"');
    // 只有 b 有徽标，a 没有
    expect(html.match(/data-testid="session-result-badge"/g)).toHaveLength(1);
  });

  it('resultBadges 未传 → 无结果徽标', () => {
    const html = renderToStaticMarkup(
      <SessionList
        sessions={sessions}
        activeSessionId="a"
        onSelect={() => undefined}
        onCreate={() => undefined}
      />,
    );
    expect(html).not.toContain('session-result-badge');
  });

  it('运行中的会话不显示结果徽标（呼吸红点已表达状态）', () => {
    const html = renderToStaticMarkup(
      <SessionList
        sessions={sessions}
        activeSessionId="a"
        onSelect={() => undefined}
        onCreate={() => undefined}
        runningIds={['b']}
        resultBadges={{ b: 'completed' }}
      />,
    );
    // b 正在跑 → 只有呼吸徽标，没有静态结果徽标
    expect(html).toContain('session-running-badge');
    expect(html).not.toContain('session-result-badge');
  });

  it('四种徽标 kind 各自带 data-badge', () => {
    const html = renderToStaticMarkup(
      <SessionList
        sessions={[
          { id: 'a', title: 'A', updatedAt: '2026-10-13T10:00:00.000Z' },
          { id: 'b', title: 'B', updatedAt: '2026-10-13T11:00:00.000Z' },
        ]}
        activeSessionId={null}
        onSelect={() => undefined}
        onCreate={() => undefined}
        resultBadges={{ a: 'completed', b: 'failed' }}
      />,
    );
    expect(html).toContain('data-badge="completed"');
    expect(html).toContain('data-badge="failed"');
  });
});

// ─── §C+.7 — formatSessionDate（紧凑日期格式） ───────────────────────────

describe('formatSessionDate', () => {
  const NOW = new Date('2026-10-14T12:00:00.000Z');

  it('当天 → HH:mm', () => {
    expect(formatSessionDate('2026-10-14T03:30:00.000Z', NOW)).toMatch(/^\d{2}:\d{2}$/);
  });

  it('昨天 → "昨天"', () => {
    expect(formatSessionDate('2026-10-13T08:00:00.000Z', NOW)).toBe('昨天');
  });

  it('今年更早 → MM-DD', () => {
    // 用「远超 7 天前」的输入避开时区换日影响
    expect(formatSessionDate('2026-09-01T00:00:00.000Z', NOW)).toBe('09-01');
  });

  it('跨年 → YYYY-MM-DD', () => {
    expect(formatSessionDate('2025-12-31T08:00:00.000Z', NOW)).toBe('2025-12-31');
  });

  it('空字符串 → 空字符串', () => {
    expect(formatSessionDate('', NOW)).toBe('');
    expect(formatSessionDate('not-a-date', NOW)).toBe('');
  });
});
