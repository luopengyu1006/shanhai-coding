import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { formatTime, RunBubble, type RunToolCallLite, UserMessageBubble } from './ChatMessage.tsx';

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

/** 超过 SHORT_REASONING_CHARS（200）的思考文本，用于验证折叠入口出现 */
const LONG_REASONING = '这是一段足够长的思考内容，用来让折叠入口出现。'.repeat(10);

const TOOL_READ: RunToolCallLite = {
  toolCallId: 'tc1',
  name: 'read_file',
  argsSummary: '{}',
  status: 'succeeded',
  isError: false,
  startedAt: '2026-10-13T10:00:00.000Z',
};

describe('components/chat/RunBubble', () => {
  it('渲染主文本 + role avatar + 状态徽章', () => {
    const html = renderToStaticMarkup(
      <RunBubble
        runId="r1"
        status="completed"
        streaming={false}
        text="final answer"
        reasoning=""
        turns={[]}
        toolCalls={[]}
        startedAt="2026-10-13T10:00:00.000Z"
      />,
    );
    expect(html).toContain('final answer');
    expect(html).toContain('message-run-status');
    expect(html).toContain('data-run-status="completed"');
    // 没有思考 / 工具时不渲染过程折叠块
    expect(html).not.toContain('zh-run-process');
    // v1.84：主文本会被 Markdown 组件包裹
    expect(html).toContain('zh-md');
  });

  it('思考 + 工具合成一条时间线（默认收起、正文懒挂载）', () => {
    const html = renderToStaticMarkup(
      <RunBubble
        runId="r1"
        status="completed"
        streaming={false}
        text="answer"
        reasoning={LONG_REASONING}
        turns={[{ index: 1, reasoning: LONG_REASONING, toolCallIds: ['tc1'] }]}
        toolCalls={[TOOL_READ]}
        startedAt="2026-10-13T10:00:00.000Z"
      />,
    );
    expect(html).toContain('zh-run-process');
    expect(html).toContain('运行过程');
    expect(html).toContain('思考');
    // 折叠态不应挂载整段正文（性能：几万字思维链不进 DOM）
    expect(html).not.toContain('zh-run-reasoning-body');
    expect(html).not.toContain('zh-run-tools-name');
  });

  it('时间线按「思考 → 工具 → 思考 → 工具」的发生顺序渲染', () => {
    const html = renderToStaticMarkup(
      <RunBubble
        runId="r1"
        status="failed"
        streaming={false}
        text=""
        reasoning="第一段思考\n\n第二段思考"
        turns={[
          { index: 1, reasoning: '第一段思考', toolCallIds: ['tc1'] },
          { index: 2, reasoning: '第二段思考', toolCallIds: ['tc2'] },
        ]}
        toolCalls={[
          TOOL_READ,
          {
            toolCallId: 'tc2',
            name: 'edit_file',
            argsSummary: 'a.ts',
            status: 'succeeded',
            isError: false,
            startedAt: '2026-10-13T10:00:01.000Z',
          },
        ]}
        startedAt="2026-10-13T10:00:00.000Z"
      />,
    );
    const first = html.indexOf('第一段思考');
    const read = html.indexOf('read_file');
    const second = html.indexOf('第二段思考');
    const edit = html.indexOf('edit_file');
    expect(first).toBeGreaterThan(-1);
    expect(first).toBeLessThan(read);
    expect(read).toBeLessThan(second);
    expect(second).toBeLessThan(edit);
  });

  it('短思考也必须保留入口（不能因为短就消失）', () => {
    const html = renderToStaticMarkup(
      <RunBubble
        runId="r1"
        status="completed"
        streaming={false}
        text="answer"
        reasoning="嗯"
        turns={[{ index: 1, reasoning: '嗯', toolCallIds: [] }]}
        toolCalls={[]}
        startedAt="2026-10-13T10:00:00.000Z"
      />,
    );
    expect(html).toContain('zh-run-process');
    expect(html).toContain('思考过程');
    expect(html).toContain('1 字');
  });

  it('trace 只有工具时，内联 think 的思考仍会补进时间线（不被吞）', () => {
    const html = renderToStaticMarkup(
      <RunBubble
        runId="r1"
        status="failed"
        streaming={false}
        text={'<think>内联思考内容</think>\n# 回答'}
        reasoning=""
        turns={[{ index: 1, reasoning: '', toolCallIds: ['tc1'] }]}
        toolCalls={[TOOL_READ]}
        startedAt="2026-10-13T10:00:00.000Z"
      />,
    );
    expect(html).toContain('内联思考内容');
    // 思考应排在工具之前
    expect(html.indexOf('内联思考内容')).toBeLessThan(html.indexOf('read_file'));
  });

  it('失败 / 中断时过程时间线自动展开', () => {
    const html = renderToStaticMarkup(
      <RunBubble
        runId="r1"
        status="failed"
        streaming={false}
        text=""
        reasoning="短思考"
        turns={[{ index: 1, reasoning: '短思考', toolCallIds: ['tc1'] }]}
        toolCalls={[
          {
            toolCallId: 'tc1',
            name: 'run_command',
            argsSummary: 'pnpm verify',
            status: 'failed',
            isError: true,
            startedAt: '2026-10-13T10:00:00.000Z',
          },
        ]}
        startedAt="2026-10-13T10:00:00.000Z"
      />,
    );
    expect(html).toContain('zh-run-reasoning-body');
    expect(html).toContain('短思考');
    expect(html).toContain('zh-run-tools-name');
    expect(html).toContain('run_command');
  });

  it('运行中：未闭合 think 不进入正文，只展示状态行 + 思考尾巴', () => {
    const html = renderToStaticMarkup(
      <RunBubble
        runId="r1"
        status="running"
        streaming
        text={'<think>第一行推理\n第二行推理\n第三行推理'}
        reasoning=""
        turns={[]}
        toolCalls={[]}
        startedAt="2026-10-13T10:00:00.000Z"
      />,
    );
    // 正文里不能出现思维链原文
    const mainBubble = /class="text"[^>]*>([\s\S]*?)<\/div>/.exec(html);
    expect(mainBubble?.[1] ?? '').not.toContain('第一行推理');
    // 状态行 + 尾巴
    expect(html).toContain('zh-run-progress');
    expect(html).toContain('正在思考');
    expect(html).toContain('zh-run-think-tail');
    // 尾巴只保留最后两行
    expect(html).not.toContain('第一行推理');
    expect(html).toContain('第二行推理');
    expect(html).toContain('第三行推理');
    // 运行中也保留过程入口，用户可随时点开看实时全文
    expect(html).toContain('zh-run-process');
    expect(html).toContain('思考过程');
  });

  it('v1.84：text 内联 <think>…</think> 自动剥离到过程折叠块', () => {
    const raw = '<think>\n内部推理\n</think>\n# 标题\n正文段落';
    const html = renderToStaticMarkup(
      <RunBubble
        runId="r1"
        status="failed"
        streaming={false}
        text={raw}
        reasoning=""
        turns={[]}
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
    expect(html).toContain('zh-run-process');
    expect(html).toContain('思考过程');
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
        status="failed"
        streaming={false}
        text={'<think>inline</think>\n# body'}
        reasoning="from-provider"
        turns={[]}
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
        turns={[]}
        toolCalls={[]}
        reasoning=""
        startedAt="2026-10-13T10:00:00.000Z"
      />,
    );
    expect(html).toContain('zh-md-strong');
    expect(html).toContain('href="https://example.com"');
  });
});

// ─── §branch — 分支按钮 ──────────────────────────────────────────────────────
describe('components/chat/RunBubble — §branch 分支按钮', () => {
  it('不传 onBranch → 不渲染分支按钮', () => {
    const html = renderToStaticMarkup(
      <RunBubble
        runId="r1"
        status="completed"
        streaming={false}
        text="final answer"
        reasoning=""
        turns={[]}
        toolCalls={[]}
        startedAt="2026-10-13T10:00:00.000Z"
      />,
    );
    expect(html).not.toContain('run-branch-button');
  });

  it('传 onBranch → 渲染分支按钮且可用', () => {
    const html = renderToStaticMarkup(
      <RunBubble
        runId="r1"
        status="completed"
        streaming={false}
        text="final answer"
        reasoning=""
        turns={[]}
        toolCalls={[]}
        startedAt="2026-10-13T10:00:00.000Z"
        onBranch={() => undefined}
      />,
    );
    expect(html).toContain('run-branch-button');
    expect(html).toContain('data-branchable="true"');
    expect(html).not.toContain('disabled');
  });

  it('branchable=false → 按钮禁用（运行中的 run 不可分支）', () => {
    const html = renderToStaticMarkup(
      <RunBubble
        runId="r1"
        status="running"
        streaming
        text=""
        reasoning=""
        turns={[]}
        toolCalls={[]}
        startedAt="2026-10-13T10:00:00.000Z"
        onBranch={() => undefined}
        branchable={false}
      />,
    );
    expect(html).toContain('run-branch-button');
    expect(html).toContain('data-branchable="false"');
    expect(html).toContain('disabled');
  });
});
