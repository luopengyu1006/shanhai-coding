import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Markdown } from './markdown.tsx';

describe('lib/Markdown', () => {
  it('渲染空字符串不抛错', () => {
    const html = renderToStaticMarkup(<Markdown source="" />);
    expect(html).toContain('zh-md');
  });

  it('标题 + 段落 + 行内代码', () => {
    const html = renderToStaticMarkup(
      <Markdown source={'# 标题\n\n`inline`\n\n段落 **粗体** *斜体*'} />,
    );
    expect(html).toContain('<h1');
    expect(html).toContain('zh-md-h1');
    expect(html).toContain('zh-md-code');
    expect(html).toContain('zh-md-strong');
    expect(html).toContain('zh-md-em');
  });

  it('围栏代码块 + 语言标签', () => {
    const html = renderToStaticMarkup(
      <Markdown source={'```ts\nconst x = 1;\n```'} />,
    );
    expect(html).toContain('<pre');
    expect(html).toContain('language-ts');
    expect(html).toContain('const x = 1;');
  });

  it('无序列表与有序列表', () => {
    const html = renderToStaticMarkup(
      <Markdown source={'- a\n- b\n\n1. x\n2. y'} />,
    );
    expect(html).toContain('<ul');
    expect(html).toContain('<ol');
    expect(html).toContain('zh-md-li');
  });

  it('引用与分隔线', () => {
    const html = renderToStaticMarkup(
      <Markdown source={'> 引用内容\n\n---\n\nafter'} />,
    );
    expect(html).toContain('<blockquote');
    expect(html).toContain('<hr');
  });

  it('链接 href 正确输出并加上 noreferrer', () => {
    const html = renderToStaticMarkup(
      <Markdown source={'[示例](https://example.com)'} />,
    );
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('rel="noreferrer noopener"');
  });

  it('javascript: 链接不被识别为 anchor（不渲染 <a>）', () => {
    const html = renderToStaticMarkup(
      <Markdown source={'[点我](javascript:alert(1))'} />,
    );
    // 不应渲染成 <a href> 标签
    expect(html).not.toContain('<a');
  });

  it('表格 head/row 渲染', () => {
    const html = renderToStaticMarkup(
      <Markdown source={'| A | B |\n| --- | --- |\n| 1 | 2 |'} />,
    );
    expect(html).toContain('<table');
    expect(html).toContain('<th');
    expect(html).toContain('<td');
    expect(html).toContain('zh-md-table');
  });

  it('HTML 注入被转义（XSS 防护）', () => {
    const html = renderToStaticMarkup(
      <Markdown source={'<script>alert(1)</script>'} />,
    );
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
  });
});