import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ChatMessage,
  computeHunks,
  Dashboard,
  DiffViewer,
  InputBox,
  PermissionDialog,
  SessionList,
  ToolCard,
  YoloBanner,
} from './layout.tsx';

describe('Renderer UI components', () => {
  it('ChatMessage renders role + text', () => {
    const html = renderToStaticMarkup(
      // biome-ignore lint/a11y/useValidAriaRole: role 是 ChatMessage 的自定义 prop，并非 DOM ARIA role
      <ChatMessage id="m1" role="user" text="hi" timestamp="2026-09-23T10:00:00.000Z" />,
    );
    expect(html).toContain('user');
    expect(html).toContain('hi');
  });

  it('ToolCard shows status + duration', () => {
    const html = renderToStaticMarkup(
      <ToolCard
        name="read_file"
        argsSummary="{}"
        status="succeeded"
        durationMs={42}
        isError={false}
      />,
    );
    expect(html).toContain('read_file');
    expect(html).toContain('42ms');
  });

  it('ToolCard with error sets data-error=true', () => {
    const html = renderToStaticMarkup(
      <ToolCard name="x" argsSummary="{}" status="failed" isError />,
    );
    expect(html).toContain('data-error="true"');
  });

  it('PermissionDialog hidden when not visible', () => {
    const html = renderToStaticMarkup(
      <PermissionDialog
        visible={false}
        tool="x"
        tier="write"
        argsSummary=""
        onDecide={() => undefined}
      />,
    );
    expect(html).toBe('');
  });

  it('PermissionDialog shows tier + commands when visible', () => {
    const html = renderToStaticMarkup(
      <PermissionDialog
        visible
        tool="run_command"
        tier="execute"
        argsSummary="ls"
        command="ls"
        onDecide={() => undefined}
      />,
    );
    expect(html).toContain('run_command');
    expect(html).toContain('A · 允许一次');
    expect(html).toContain('D · 拒绝');
  });

  it('DiffViewer renders old + new lines and computes hunks', () => {
    const html = renderToStaticMarkup(
      <DiffViewer original="a\nb\nc" modified="a\nB\nc" path="x.ts" />,
    );
    expect(html).toContain('x.ts');
    expect(html).toContain('diff-row-deleted');
    expect(html).toContain('diff-row-added');
  });

  it('computeHunks counts adds/deletes', () => {
    const h = computeHunks('a\nb\nc', 'a\nB\nc');
    expect(h.length).toBeGreaterThan(0);
    const total = h.reduce(
      (acc, h) => ({ adds: acc.adds + h.additions, dels: acc.dels + h.deletions }),
      { adds: 0, dels: 0 },
    );
    expect(total.adds).toBe(1);
    expect(total.dels).toBe(1);
  });

  it('InputBox renders textarea + send/interrupt buttons', () => {
    const html = renderToStaticMarkup(
      <InputBox
        placeholder="ask"
        onSend={() => undefined}
        onInterrupt={() => undefined}
        busy={false}
      />,
    );
    expect(html).toContain('placeholder="ask"');
    expect(html).toContain('发送');
    expect(html).toContain('中断');
  });

  it('SessionList highlights active session', () => {
    const html = renderToStaticMarkup(
      <SessionList
        sessions={[{ id: 'a', title: 'A', updatedAt: '2026-09-23T10:00:00.000Z' }]}
        activeSessionId="a"
        onSelect={() => undefined}
        onCreate={() => undefined}
      />,
    );
    expect(html).toContain('class="active"');
  });

  it('Dashboard shows usage ratio and cost breakdown', () => {
    const html = renderToStaticMarkup(
      <Dashboard
        contextUsageRatio={0.42}
        cachedRatio={0.6}
        promptCost={0.001}
        completionCost={0.002}
        cachedCost={0.0001}
        totalCost={0.0031}
      />,
    );
    expect(html).toContain('缓存命中率 60.0%');
    expect(html).toContain('Total: $0.0031');
  });

  it('YoloBanner hidden when inactive', () => {
    const html = renderToStaticMarkup(
      <YoloBanner visible={false} workspace={null} remainingMs={null} />,
    );
    expect(html).toBe('');
  });

  it('YoloBanner shows workspace + remaining when active', () => {
    const html = renderToStaticMarkup(
      <YoloBanner visible workspace="/home/u/ws" remainingMs={Date.UTC(2026, 8, 23, 12, 0, 0)} />,
    );
    expect(html).toContain('/home/u/ws');
  });
});
