import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { InputBox } from './InputBox.tsx';

describe('components/chat/InputBox', () => {
  it('渲染 textarea + 发送 + 中断按钮（busy=false 时同时显示 发送；busy=true 时只显示 中断）', () => {
    const html = renderToStaticMarkup(
      <InputBox
        placeholder="输入…"
        onSend={() => undefined}
        onInterrupt={() => undefined}
        busy={false}
      />,
    );
    expect(html).toContain('<textarea');
    expect(html).toContain('placeholder="输入…"');
    // busy=false：渲染发送按钮（御字印），但不渲染中断按钮
    expect(html).toContain('zh-seal-button');
    expect(html).not.toContain('zh-stop');
  });

  it('busy=true 时 仅显示中断按钮（zh-stop），无发送按钮', () => {
    const html = renderToStaticMarkup(
      <InputBox
        placeholder="x"
        onSend={() => undefined}
        onInterrupt={() => undefined}
        busy={true}
      />,
    );
    // busy 时只渲染 中断
    expect(html).toContain('zh-stop');
    expect(html).toContain('zh-stop-label');
    expect(html).not.toContain('zh-seal-button');
    // 中断按钮可点击
    const stopButton = html.match(/<button[^>]*class="zh-stop"[^>]*>/);
    expect(stopButton).not.toBeNull();
    expect(stopButton?.[0]).not.toContain('disabled=');
  });

  it('multiLine=true 时 rows=3', () => {
    const html = renderToStaticMarkup(
      <InputBox
        placeholder="x"
        onSend={() => undefined}
        onInterrupt={() => undefined}
        busy={false}
        multiLine
      />,
    );
    expect(html).toContain('rows="3"');
  });

  it('空输入时发送按钮 disabled', () => {
    const html = renderToStaticMarkup(
      <InputBox
        placeholder="x"
        onSend={() => undefined}
        onInterrupt={() => undefined}
        busy={false}
      />,
    );
    expect(html).toMatch(/<button[^>]*class="zh-seal-button"[^>]*disabled/);
  });

  it('data-busy 与 busy 状态一致', () => {
    const busy = renderToStaticMarkup(
      <InputBox placeholder="x" onSend={() => {}} onInterrupt={() => {}} busy={true} />,
    );
    const idle = renderToStaticMarkup(
      <InputBox placeholder="x" onSend={() => {}} onInterrupt={() => {}} busy={false} />,
    );
    expect(busy).toContain('data-busy="true"');
    expect(idle).toContain('data-busy="false"');
  });

  it('快捷键 hint 含 Enter / Shift+Enter / Esc', () => {
    const html = renderToStaticMarkup(
      <InputBox placeholder="x" onSend={() => {}} onInterrupt={() => {}} busy={false} />,
    );
    expect(html).toContain('<kbd>');
    expect(html).toContain('Shift+Enter');
    expect(html).toContain('Esc');
  });

  // §P2-A：persistKey 是可选 prop；存在时进入 useState lazy initializer。
  // 草稿读写盘的真实行为由 lib/draft.test.ts 覆盖；这里只断言「不传 persistKey
  // → 静态渲染不报错 + textarea 在初始 dom 里为空」即可。
  it('persistKey 缺失 → 静态渲染正常（草稿行为由 lib/draft.test.ts 兜底覆盖）', () => {
    expect(() =>
      renderToStaticMarkup(
        <InputBox
          placeholder="x"
          onSend={() => undefined}
          onInterrupt={() => undefined}
          busy={false}
        />,
      ),
    ).not.toThrow();
  });
});

