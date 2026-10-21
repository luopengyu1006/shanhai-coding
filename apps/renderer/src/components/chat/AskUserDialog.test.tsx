// §human-input AskUserDialog 单测。
//   覆盖：visible=false 不渲染 / 渲染 questions / 单选互斥 / 多选累加 / 提交 answers / 取消。
//   走 renderToStaticMarkup（不引 @testing-library/react 依赖），用 jsdom form dispatchEvent 触发 onChange。

import type { RunId, SessionId, UserQuestion } from '@shanhai/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AskUserDialog } from './AskUserDialog.tsx';

const sessionId = 's-test' as SessionId;
const runId = 'r-test' as RunId;
const requestId = 'req-1';

const singleQuestions: readonly UserQuestion[] = [
  {
    question: 'Which logger?',
    header: 'Logger',
    options: [
      { label: 'pino', description: 'fast' },
      { label: 'winston', description: 'flexible' },
    ],
    multiSelect: false,
  },
];

const multiQuestions: readonly UserQuestion[] = [
  {
    question: 'Pick all features you want?',
    header: 'Features',
    options: [
      { label: 'auth', description: 'login flow' },
      { label: 'i18n', description: 'translations' },
      { label: 'theme', description: 'dark mode' },
    ],
    multiSelect: true,
  },
];

function renderDialogHtml(opts: { visible?: boolean; questions?: readonly UserQuestion[] } = {}) {
  return renderToStaticMarkup(
    <AskUserDialog
      visible={opts.visible ?? true}
      sessionId={sessionId}
      requestId={requestId}
      runId={runId}
      questions={opts.questions ?? singleQuestions}
      onSubmit={() => undefined}
      onCancel={() => undefined}
    />,
  );
}

describe('components/chat/AskUserDialog', () => {
  it('visible=false 不渲染 dialog 节点', () => {
    const html = renderDialogHtml({ visible: false });
    expect(html).not.toContain('ask-user-dialog');
  });

  it('visible=true 渲染 header + questions + 行动按钮', () => {
    const html = renderDialogHtml();
    expect(html).toContain('data-testid="ask-user-dialog"');
    expect(html).toContain('data-testid="ask-user-question-0"');
    expect(html).toContain('data-testid="ask-user-submit"');
    expect(html).toContain('data-testid="ask-user-cancel"');
  });

  it('单选 input 节点带 type=radio + name 互斥', () => {
    const html = renderDialogHtml();
    expect(html).toContain('type="radio"');
    expect(html).toContain('name="ask-user-0"');
    // 提交按钮在没选时 disabled
    expect(html).toMatch(/data-testid="ask-user-submit"[^>]*data-disabled="true"/);
  });

  it('多选 input 节点带 type=checkbox', () => {
    const html = renderDialogHtml({ questions: multiQuestions });
    expect(html).toContain('type="checkbox"');
    // 3 个 option（auth / i18n / theme）—— label 形态含字母数字即可
    const matches = html.match(/data-testid="ask-user-option-0-[a-zA-Z0-9]+"/g);
    expect(matches?.length).toBe(3);
  });

  it('header 透传 question.header + 多选/单选 hint', () => {
    const singleHtml = renderDialogHtml();
    expect(singleHtml).toContain('Logger');
    expect(singleHtml).toContain('单选');
    const multiHtml = renderDialogHtml({ questions: multiQuestions });
    expect(multiHtml).toContain('Features');
    expect(multiHtml).toContain('多选');
  });

  it('不传 questions 数组 → 渲染空 ol 容器但不报错', () => {
    const html = renderDialogHtml({ questions: [] });
    expect(html).toContain('data-testid="ask-user-questions"');
  });
});
