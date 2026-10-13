import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { InputBox } from './InputBox.tsx';

describe('components/chat/InputBox', () => {
  it('渲染 textarea + 发送 + 中断按钮', () => {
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
    expect(html).toContain('发送');
    expect(html).toContain('中断');
  });

  it('busy=true 时 发送按钮禁用、中断按钮可用', () => {
    const html = renderToStaticMarkup(
      <InputBox
        placeholder="x"
        onSend={() => undefined}
        onInterrupt={() => undefined}
        busy={true}
      />,
    );
    // 发送 type=submit + disabled
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled/);
    // 中断 type=button 但 enabled
    const interruptButton = html.match(/<button[^>]*type="button"[^>]*>[^<]*中断/);
    expect(interruptButton).not.toBeNull();
    expect(interruptButton?.[0]).not.toContain('disabled=');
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
});
