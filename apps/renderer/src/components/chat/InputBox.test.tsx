import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { InputBox } from './InputBox.tsx';

describe('components/chat/InputBox', () => {
  it('渲染 textarea + 发送 + 中断按钮（busy=false 只显示 发送；busy=true 同时显示 中断 + 排队）', () => {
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

  it('busy=true 时同时显示 中断按钮（zh-stop）与排队发送按钮', () => {
    const html = renderToStaticMarkup(
      <InputBox
        placeholder="x"
        onSend={() => undefined}
        onInterrupt={() => undefined}
        busy={true}
      />,
    );
    // P1：运行中保留发送入口（文案改为「排队」），否则用户无法继续输入
    expect(html).toContain('zh-stop');
    expect(html).toContain('zh-stop-label');
    expect(html).toContain('zh-seal-button');
    expect(html).toContain('aria-label="排队发送"');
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

  it('快捷键说明默认收起为 ? 图标（不常驻占宽）', () => {
    const html = renderToStaticMarkup(
      <InputBox placeholder="x" onSend={() => {}} onInterrupt={() => {}} busy={false} />,
    );
    // 只保留一个可点击入口
    expect(html).toContain('input-help-trigger');
    expect(html).toContain('aria-label="快捷键说明"');
    expect(html).toContain('aria-expanded="false"');
    // 默认收起：说明文字与面板都不占布局
    expect(html).not.toContain('input-help-popover');
    expect(html).not.toContain('Shift + Enter');
    expect(html).not.toContain('Esc');
  });

  it('字符计数平时隐藏（未接近上限）', () => {
    const html = renderToStaticMarkup(
      <InputBox placeholder="x" onSend={() => {}} onInterrupt={() => {}} busy={false} />,
    );
    expect(html).not.toContain('input-counter');
  });

  it('中断按钮带 title / aria-label，便于纯图标场景理解', () => {
    const html = renderToStaticMarkup(
      <InputBox placeholder="x" onSend={() => {}} onInterrupt={() => {}} busy={true} />,
    );
    const stopButton = html.match(/<button[^>]*class="zh-stop"[^>]*>/);
    expect(stopButton?.[0]).toContain('aria-label="中断当前任务"');
    expect(stopButton?.[0]).toContain('title="中断当前任务（Esc）"');
  });

  it('footerStartSlot 渲染到砚台左下（不传时保持旧布局）', () => {
    const withSlot = renderToStaticMarkup(
      <InputBox
        placeholder="x"
        onSend={() => {}}
        onInterrupt={() => {}}
        busy={false}
        footerStartSlot={<span>QUICK</span>}
      />,
    );
    expect(withSlot).toContain('data-has-start="true"');
    expect(withSlot).toContain('QUICK');

    const withoutSlot = renderToStaticMarkup(
      <InputBox placeholder="x" onSend={() => {}} onInterrupt={() => {}} busy={false} />,
    );
    expect(withoutSlot).toContain('data-has-start="false"');
    expect(withoutSlot).not.toContain('input-actions-start');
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

  // A.4 重构后的形态契约：.input-actions 必须嵌套在 .input-box-frame 内，
  // 这样 CSS 才能用 absolute 把它贴到输入框右下角浮层。
  it('.input-actions 嵌套在 .input-box-frame 内（右下角浮层结构）', () => {
    const html = renderToStaticMarkup(
      <InputBox
        placeholder="x"
        onSend={() => undefined}
        onInterrupt={() => undefined}
        busy={false}
      />,
    );
    // 取 form 顶层 → 子节点应该是唯一的 input-box-frame
    const frameOpen = html.match(/<form[^>]*class="input-box"[^>]*>([\s\S]*?)<\/form>/);
    expect(frameOpen).not.toBeNull();
    const body = frameOpen?.[1] ?? '';
    // frame 的 class 名要在 form 直系子节点位置出现
    expect(body).toContain('class="input-box-frame"');
    // actions 必须出现在 frame 内部，不在 form / frame 平级
    expect(body.indexOf('class="input-box-frame"')).toBeLessThan(
      body.indexOf('class="input-actions"'),
    );
    // actions 必然在 frame 闭合之前
    expect(body.indexOf('class="input-actions"')).toBeLessThan(body.lastIndexOf('</div>'));
  });

  it('附件入口：渲染「附」按钮 + 隐藏 file input，初始无附件条', () => {
    const html = renderToStaticMarkup(
      <InputBox
        placeholder="x"
        onSend={() => undefined}
        onInterrupt={() => undefined}
        busy={false}
      />,
    );
    expect(html).toContain('input-attach-trigger');
    expect(html).toContain('aria-label="添加附件"');
    expect(html).toContain('type="file"');
    expect(html).toContain('data-drag-active="false"');
    expect(html).not.toContain('input-attachments');
  });

  it('form 带 data-multiline 属性（multiLine=true 时为 "true"，否则 "false"）', () => {
    const multi = renderToStaticMarkup(
      <InputBox
        placeholder="x"
        onSend={() => undefined}
        onInterrupt={() => undefined}
        busy={false}
        multiLine
      />,
    );
    expect(multi).toContain('data-multiline="true"');
    const single = renderToStaticMarkup(
      <InputBox
        placeholder="x"
        onSend={() => undefined}
        onInterrupt={() => undefined}
        busy={false}
      />,
    );
    expect(single).toContain('data-multiline="false"');
  });
});
