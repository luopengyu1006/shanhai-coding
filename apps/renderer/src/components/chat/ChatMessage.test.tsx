import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { formatTime, RunBubble, UserMessageBubble } from './ChatMessage.tsx';

// §v1.85 时区回归测试 — 不依赖 process.env.TZ：用 Intl.DateTimeFormat 显式指定
//   timeZone 来计算期望值，跨主机 TZ 都能稳定通过。
function expectedHHMM(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(iso));
  const hh = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const mm = parts.find((p) => p.type === 'minute')?.value ?? '00';
  return `${hh}:${mm}`;
}

describe('formatTime (§v1.85 时区修正)', () => {
  it('空串 → 空串', () => {
    expect(formatTime('')).toBe('');
  });

  it('非法 ISO → 空串（与 formatSessionDate 容错一致）', () => {
    expect(formatTime('not-a-date')).toBe('');
  });

  it('与进程本地 TZ 的 Intl.DateTimeFormat 一致', () => {
    // 防回退：将来谁把实现改回 UTC 字面抽取，这条会立刻挂掉。
    const localTZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const cases = [
      '2026-10-13T10:00:00.000Z',
      '2026-10-13T16:00:00.000Z',
      '2026-10-13T23:30:00.000Z',
      '2026-01-15T14:00:00.000Z', // 冬令时
      '2026-07-15T14:00:00.000Z', // 夏令时
    ];
    for (const iso of cases) {
      expect(formatTime(iso), `iso=${iso}`).toBe(expectedHHMM(iso, localTZ));
    }
  });

  it('跟固定 TZ 期望值（Asia/Shanghai）一致', () => {
    // 显式断言 Shanghai TZ 下 UTC 10:00 → 18:00，钉死 +8 的偏移语义。
    //   这条不管进程在哪个 TZ 跑都成立 —— 期望值由 Intl.DateTimeFormat(timeZone)
    //   自带的时区数据库保证，不依赖进程环境。
    const iso = '2026-10-13T10:00:00.000Z';
    expect(expectedHHMM(iso, 'Asia/Shanghai')).toBe('18:00');
    expect(expectedHHMM('2026-10-13T16:00:00.000Z', 'Asia/Shanghai')).toBe('00:00');
    expect(expectedHHMM('2026-10-13T23:30:00.000Z', 'Asia/Shanghai')).toBe('07:30');
    expect(expectedHHMM('2026-01-15T14:00:00.000Z', 'America/New_York')).toBe('09:00');
  });
});

describe('components/chat/UserMessageBubble', () => {
  it('renders role + text + data-streaming', () => {
    const html = renderToStaticMarkup(
      <UserMessageBubble
        id="m1"
        senderRole="user"
        text="hi"
        timestamp="2026-10-13T10:00:00.000Z"
      />,
    );
    expect(html).toContain('user');
    expect(html).toContain('hi');
    expect(html).toContain('data-streaming="false"');
  });
});

describe('components/chat/RunBubble', () => {
  it('渲染主文本 + role avatar + 状态徽章', () => {
    const html = renderToStaticMarkup(
      <RunBubble
        runId="r1"
        status="completed"
        streaming={false}
        text="final answer"
        reasoning=""
        toolCalls={[]}
        startedAt="2026-10-13T10:00:00.000Z"
      />,
    );
    expect(html).toContain('final answer');
    expect(html).toContain('message-run-status');
    expect(html).toContain('data-run-status="completed"');
    // 思考过程折叠块 在 reasoning 为空时不渲染
    expect(html).not.toContain('zh-run-reasoning');
    // 运行过程折叠块 在 toolCalls 为空时不渲染
    expect(html).not.toContain('zh-run-tools');
    // v1.84：主文本会被 Markdown 组件包裹
    expect(html).toContain('zh-md');
  });

  it('reasoning / toolCalls 都存在时同时渲染两个折叠块', () => {
    const html = renderToStaticMarkup(
      <RunBubble
        runId="r1"
        status="completed"
        streaming={false}
        text="answer"
        reasoning="thinking aloud"
        toolCalls={[
          {
            toolCallId: 'tc1',
            name: 'read_file',
            argsSummary: '{}',
            status: 'succeeded',
            isError: false,
            startedAt: '2026-10-13T10:00:00.000Z',
          },
        ]}
        startedAt="2026-10-13T10:00:00.000Z"
      />,
    );
    expect(html).toContain('zh-run-reasoning');
    expect(html).toContain('zh-run-tools');
    expect(html).toContain('read_file');
  });

  it('v1.84：text 内联 <think>…</think> 自动剥离到思考折叠块', () => {
    const raw = '<think>\n内部推理\n</think>\n# 标题\n正文段落';
    const html = renderToStaticMarkup(
      <RunBubble
        runId="r1"
        status="completed"
        streaming={false}
        text={raw}
        reasoning=""
        toolCalls={[]}
        startedAt="2026-10-13T10:00:00.000Z"
      />,
    );
    // 全文仍可能包含 think 字面（折叠块里），但主气泡（.text 元素）里不应出现
    const mainBubble =
      /class="text"[^>]*>([\s\S]*?)<span class="message-seal-end"|class="text"[^>]*>([\s\S]*?)<\/div><span class="message-seal-end"/.exec(
        html,
      );
    const mainBody = mainBubble?.[1] ?? mainBubble?.[2] ?? '';
    expect(mainBody).not.toContain('<think>');
    expect(mainBody).not.toContain('内部推理');
    // 思考过程折叠块出现并包含剥离出来的内容
    expect(html).toContain('zh-run-reasoning');
    expect(html).toContain('内部推理');
    // 正文按 Markdown 渲染
    expect(html).toContain('<h1');
    expect(html).toContain('标题');
    expect(html).toContain('正文段落');
  });

  it('v1.84：provider reasoning 与内联 think 块合并展示', () => {
    const html = renderToStaticMarkup(
      <RunBubble
        runId="r1"
        status="completed"
        streaming={false}
        text={'<think>inline</think>\n# body'}
        reasoning="from-provider"
        toolCalls={[]}
        startedAt="2026-10-13T10:00:00.000Z"
      />,
    );
    // 折叠块中应同时出现两份 reasoning
    const reasonBody = /<pre class="zh-run-reasoning-body">([\s\S]*?)<\/pre>/.exec(html);
    expect(reasonBody?.[1]).toContain('from-provider');
    expect(reasonBody?.[1]).toContain('inline');
  });

  it('v1.84：text 中有 Markdown 链接 / 粗体也能正确渲染', () => {
    const html = renderToStaticMarkup(
      <RunBubble
        runId="r1"
        status="completed"
        streaming={false}
        text={'**粗体** 与 [示例](https://example.com)'}
        toolCalls={[]}
        reasoning=""
        startedAt="2026-10-13T10:00:00.000Z"
      />,
    );
    expect(html).toContain('zh-md-strong');
    expect(html).toContain('href="https://example.com"');
  });
});
