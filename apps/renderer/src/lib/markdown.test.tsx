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
    const html = renderToStaticMarkup(<Markdown source={'```ts\nconst x = 1;\n```'} />);
    expect(html).toContain('<pre');
    expect(html).toContain('language-ts');
    expect(html).toContain('const x = 1;');
  });

  it('无序列表与有序列表', () => {
    const html = renderToStaticMarkup(<Markdown source={'- a\n- b\n\n1. x\n2. y'} />);
    expect(html).toContain('<ul');
    expect(html).toContain('<ol');
    expect(html).toContain('zh-md-li');
  });

  it('引用与分隔线', () => {
    const html = renderToStaticMarkup(<Markdown source={'> 引用内容\n\n---\n\nafter'} />);
    expect(html).toContain('<blockquote');
    expect(html).toContain('<hr');
  });

  it('链接 href 正确输出并加上 noreferrer', () => {
    const html = renderToStaticMarkup(<Markdown source={'[示例](https://example.com)'} />);
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('rel="noreferrer noopener"');
  });

  it('javascript: 链接不被识别为 anchor（不渲染 <a>）', () => {
    const html = renderToStaticMarkup(<Markdown source={'[点我](javascript:alert(1))'} />);
    // 不应渲染成 <a href> 标签
    expect(html).not.toContain('<a');
  });

  it('表格 head/row 渲染', () => {
    const html = renderToStaticMarkup(<Markdown source={'| A | B |\n| --- | --- |\n| 1 | 2 |'} />);
    expect(html).toContain('<table');
    expect(html).toContain('<th');
    expect(html).toContain('<td');
    expect(html).toContain('zh-md-table');
  });

  it('HTML 注入被转义（XSS 防护）', () => {
    const html = renderToStaticMarkup(<Markdown source={'<script>alert(1)</script>'} />);
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('代码块带语言标签与复制按钮', () => {
    const html = renderToStaticMarkup(<Markdown source={'```ts\nconst x = 1;\n```'} />);
    expect(html).toContain('zh-code-block');
    expect(html).toContain('zh-code-copy');
    expect(html).toContain('复制');
  });

  it('resource 围栏块渲染为资源卡片（而不是代码块）', () => {
    const html = renderToStaticMarkup(
      <Markdown source={'```resource\nkind: image\npath: out/a.png\ntitle: 趋势图\n```'} />,
    );
    expect(html).toContain('zh-resource-card');
    expect(html).toContain('趋势图');
    expect(html).not.toContain('zh-code-block');
  });

  it('resource 块缺 path 时降级为代码块，不空白', () => {
    const html = renderToStaticMarkup(
      <Markdown source={'```resource\nkind: image\ntitle: 无路径\n```'} />,
    );
    expect(html).toContain('zh-code-block');
    expect(html).toContain('无路径');
  });

  it('本地图片路径交给资源卡片，data 图片直接渲染 img', () => {
    const local = renderToStaticMarkup(<Markdown source={'![图](out/a.png)'} />);
    expect(local).toContain('zh-resource-card');
    const data = renderToStaticMarkup(<Markdown source={'![点](data:image/png;base64,AAAA)'} />);
    expect(data).toContain('<img');
    expect(data).toContain('data:image/png;base64,AAAA');
  });

  it('远端图片不直接加载，降级为外链', () => {
    const html = renderToStaticMarkup(<Markdown source={'![远端](https://example.com/a.png)'} />);
    expect(html).not.toContain('<img');
    expect(html).toContain('href="https://example.com/a.png"');
  });
});
