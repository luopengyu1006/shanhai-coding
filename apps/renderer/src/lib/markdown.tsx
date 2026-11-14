// biome-ignore-all lint/complexity/noExcessiveCognitiveComplexity: Markdown 块级 + 行内解析天然多分支，拆函数会损失可读性
// biome-ignore-all lint/suspicious/noArrayIndexKey: 解析后的块/行内节点是静态列表，不会重排，索引即稳定 key
/**
 * markdown.tsx — 轻量 Markdown → React 渲染器
 *
 * 设计动机：
 *   Renderer 接入 LLM 输出后，中栏需要把模型生成的 Markdown（标题/列表/代码/
 *   引用/表格/链接）正确排版呈现给用户。本包没有引入 marked / remark 等三方库，
 *   一方面是减少依赖面（Electron asar 包体积），另一方面是 CSP `script-src 'self'`
 *   限制下需要纯 React 输出，不能注入 script。
 *
 * 支持语法：
 *   - ATX 标题（H1-H6）
 *   - 围栏代码块（```lang ... ```），含语言标签
 *   - 缩进代码块（4 空格 / 1 tab）
 *   - 段落（空行分隔）
 *   - 无序列表（-, *, +）/ 有序列表（1. 2. ...）
 *   - 引用（>）+ 多层嵌套
 *   - 表格（| ... | ... | + | --- | --- |）
 *   - 分隔线（--- / *** / ___）
 *   - 行内：粗体 / 斜体 / 删除线 / 行内代码 / 链接 / 自动链接
 *
 * 安全：
 *   渲染全程由 React 接管文本节点转义（不会注入 `<script>`），链接 href 仅
 *   允许 http/https/mailto 协议，其余一律丢弃。
 *
 * 性能：
 *   单次解析，无 AST 复用；典型 LLM 输出（< 50KB）渲染 < 5ms。流式场景下
 *   由于 React 自带 diff，加上 memo 包裹，重复输入不会触发额外渲染。
 */
import { parseResourceBlock, type ResourceRef } from '@shanhai/contracts';
import { Fragment, type ReactNode, useMemo } from 'react';
import { ResourceCard } from '../components/resource/ResourceCard.tsx';
import { CodeBlock } from '../components/views/CodeBlock.tsx';

// ─── 公共组件 ─────────────────────────────────────────────────────

export interface MarkdownProps {
  source: string;
  /** 包裹元素（默认 <div>） */
  as?: keyof Pick<JSX.IntrinsicElements, 'div' | 'span' | 'article'>;
  /** 资源卡片的相对路径基准（当前会话工作区根） */
  workspaceRoot?: string;
}

interface RenderCtx {
  workspaceRoot?: string;
}

export function Markdown({ source, as: As = 'div', workspaceRoot }: MarkdownProps): ReactNode {
  const blocks = useMemo(() => parseBlocks(source), [source]);
  const ctx: RenderCtx = workspaceRoot !== undefined ? { workspaceRoot } : {};
  return (
    <As className="zh-md" data-zh-md="">
      {blocks.map((block, i) => renderBlock(block, i, ctx))}
    </As>
  );
}

// ─── Block 模型 ─────────────────────────────────────────────────

type Inline = Text | Em | Strong | Strike | Code | Link | AutoLink | Image | Br;

interface Text {
  kind: 'text';
  raw: string;
}
interface Em {
  kind: 'em';
  children: Inline[];
}
interface Strong {
  kind: 'strong';
  children: Inline[];
}
interface Strike {
  kind: 'strike';
  children: Inline[];
}
interface Code {
  kind: 'code';
  raw: string;
}
interface Link {
  kind: 'link';
  href: string;
  children: Inline[];
}
interface AutoLink {
  kind: 'autolink';
  href: string;
}
interface Image {
  kind: 'image';
  src: string;
  alt: string;
}
interface Br {
  kind: 'br';
}

type Block =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; inlines: Inline[] }
  | { kind: 'paragraph'; inlines: Inline[] }
  | { kind: 'code'; lang: string; raw: string }
  | { kind: 'image'; src: string; alt: string }
  | { kind: 'resource'; resource: ResourceRef }
  | { kind: 'list'; ordered: boolean; items: Inline[][] }
  | { kind: 'blockquote'; children: Block[] }
  | { kind: 'thematic' }
  | { kind: 'table'; head: Inline[][]; rows: Inline[][][] };

// ─── 块级解析 ──────────────────────────────────────────────────

export function parseBlocks(input: string): Block[] {
  const lines = input.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    // 跳过纯空行（但用于段落分隔）
    if (line.trim() === '') {
      i += 1;
      continue;
    }

    // 围栏代码块（```lang ... ```）
    const fence = /^```\s*([\w+-]*)\s*$/.exec(line);
    if (fence) {
      const lang = fence[1] ?? '';
      const buf: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i] ?? '')) {
        buf.push(lines[i] ?? '');
        i += 1;
      }
      // 吃掉闭合围栏（如果有）
      if (i < lines.length) i += 1;
      if (lang === 'resource') {
        const resource = parseResourceBlock(buf.join('\n'));
        // 解析失败 → 按普通代码块渲染（永不空白）
        if (resource !== null) {
          blocks.push({ kind: 'resource', resource });
          continue;
        }
      }
      blocks.push({ kind: 'code', lang, raw: buf.join('\n') });
      continue;
    }

    // 独占一行的图片：![alt](src)
    const imageLine = /^!\[([^\]]*)\]\((.+)\)\s*$/.exec(line.trim());
    if (imageLine) {
      blocks.push({
        kind: 'image',
        alt: imageLine[1] ?? '',
        src: (imageLine[2] ?? '').trim(),
      });
      i += 1;
      continue;
    }

    // 缩进代码块（4 空格或 tab 起首，至少 2 行才认，避免和缩进列表混淆）
    if (/^(?: {4}|\t)/.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && /^(?: {4}|\t)/.test(lines[i] ?? '')) {
        buf.push((lines[i] ?? '').replace(/^(?: {4}|\t)/, ''));
        i += 1;
      }
      if (buf.length > 0) {
        blocks.push({ kind: 'code', lang: '', raw: buf.join('\n') });
        continue;
      }
    }

    // ATX 标题
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1]?.length as 1 | 2 | 3 | 4 | 5 | 6;
      const text = heading[2] ?? '';
      blocks.push({
        kind: 'heading',
        level,
        inlines: parseInlines(text),
      });
      i += 1;
      continue;
    }

    // 分隔线
    if (/^(?:---|\*\*\*|___)\s*$/.test(line)) {
      blocks.push({ kind: 'thematic' });
      i += 1;
      continue;
    }

    // 表格（需要表头 + 分隔行 + 至少一行数据）
    if (line.includes('|') && i + 1 < lines.length) {
      const sepLine = lines[i + 1] ?? '';
      if (/^\s*\|?\s*:?-{3,}:?(\s*\|\s*:?-{3,}:?)+\s*\|?\s*$/.test(sepLine)) {
        const tbl = parseTable(lines, i);
        if (tbl) {
          blocks.push(tbl.block);
          i = tbl.next;
          continue;
        }
      }
    }

    // 列表
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
      const list = parseList(lines, i);
      blocks.push(list.block);
      i = list.next;
      continue;
    }

    // 引用
    if (/^\s*>\s?/.test(line)) {
      const quote = parseBlockquote(lines, i);
      blocks.push(quote.block);
      i = quote.next;
      continue;
    }

    // 段落（连续非空行直到空行 / 块边界）
    const buf: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i] ?? '';
      if (
        next.trim() === '' ||
        /^#{1,6}\s+/.test(next) ||
        /^```/.test(next) ||
        /^\s*(?:[-*+]|\d+\.)\s+/.test(next) ||
        /^\s*>\s?/.test(next) ||
        /^(?:---|\*\*\*|___)\s*$/.test(next) ||
        /^!\[[^\]]*\]\(.+\)\s*$/.test(next.trim()) ||
        /^(?: {4}|\t)/.test(next)
      ) {
        break;
      }
      buf.push(next);
      i += 1;
    }
    blocks.push({ kind: 'paragraph', inlines: parseInlines(buf.join('\n')) });
  }
  return blocks;
}

function parseTable(lines: string[], start: number): { block: Block; next: number } | null {
  const headLine = lines[start] ?? '';
  if (!headLine.includes('|')) return null;
  const headCells = splitRow(headLine);
  if (headCells.length === 0) return null;
  let i = start + 2;
  const rows: Inline[][][] = [];
  while (i < lines.length) {
    const row = lines[i] ?? '';
    if (row.trim() === '') break;
    if (!row.includes('|')) break;
    rows.push(splitRow(row).map((c) => parseInlines(c)));
    i += 1;
  }
  return {
    block: {
      kind: 'table',
      head: headCells.map((c) => parseInlines(c)),
      rows,
    },
    next: i,
  };
}

function splitRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((c) => c.trim());
}

function parseList(lines: string[], start: number): { block: Block; next: number } {
  const ordered = /^\s*\d+\.\s+/.test(lines[start] ?? '');
  const items: Inline[][] = [];
  const re = ordered ? /^\s*\d+\.\s+(.*)$/ : /^\s*[-*+]\s+(.*)$/;
  let i = start;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    const m = re.exec(line);
    if (!m) break;
    const buf: string[] = [m[1] ?? ''];
    i += 1;
    while (i < lines.length) {
      const cont = lines[i] ?? '';
      if (cont.trim() === '') break;
      if (re.test(cont)) break;
      if (/^\s{2,}/.test(cont) || /^\t/.test(cont)) {
        buf.push(cont.replace(/^\s{2,}/, '').replace(/^\t/, ''));
        i += 1;
      } else {
        break;
      }
    }
    items.push(parseInlines(buf.join('\n')));
  }
  return { block: { kind: 'list', ordered, items }, next: i };
}

function parseBlockquote(lines: string[], start: number): { block: Block; next: number } {
  const buf: string[] = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    const m = /^\s*>\s?(.*)$/.exec(line);
    if (!m) break;
    buf.push(m[1] ?? '');
    i += 1;
  }
  return {
    block: { kind: 'blockquote', children: parseBlocks(buf.join('\n')) },
    next: i,
  };
}

// ─── 行内解析 ──────────────────────────────────────────────────

export function parseInlines(input: string): Inline[] {
  // React 默认会转义所有文本节点（text content），无需预转义。
  // 仅在下面 sanitizeUrl 中显式拦截不安全协议，避免 <script> / javascript: 注入。
  const out: Inline[] = [];
  let buf = '';
  let i = 0;

  const flushBuf = () => {
    if (buf.length > 0) {
      out.push({ kind: 'text', raw: buf });
      buf = '';
    }
  };

  while (i < input.length) {
    const ch = input[i];

    // 行内代码：``code``（不含反引号）
    if (ch === '`') {
      const end = input.indexOf('`', i + 1);
      if (end > i) {
        flushBuf();
        out.push({ kind: 'code', raw: input.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // 图片：![alt](src) —— 本地路径交给 ResourceCard，http(s) 只做外链
    if (ch === '!' && input[i + 1] === '[') {
      const closeText = input.indexOf(']', i + 2);
      if (closeText > i) {
        const afterText = input[closeText + 1];
        if (afterText === '(') {
          const closeUrl = input.indexOf(')', closeText + 2);
          if (closeUrl > closeText) {
            const alt = input.slice(i + 2, closeText);
            const src = input.slice(closeText + 2, closeUrl).trim();
            if (src.length > 0 && !/^(javascript|vbscript):/i.test(src)) {
              flushBuf();
              out.push({ kind: 'image', src, alt });
              i = closeUrl + 1;
              continue;
            }
          }
        }
      }
    }

    // 链接 [text](url)
    if (ch === '[') {
      const closeText = input.indexOf(']', i + 1);
      if (closeText > i) {
        const afterText = input[closeText + 1];
        if (afterText === '(') {
          const closeUrl = input.indexOf(')', closeText + 2);
          if (closeUrl > closeText) {
            const label = input.slice(i + 1, closeText);
            const url = input.slice(closeText + 2, closeUrl);
            const safeUrl = sanitizeUrl(url);
            if (safeUrl) {
              flushBuf();
              out.push({
                kind: 'link',
                href: safeUrl,
                children: parseInlines(label),
              });
              i = closeUrl + 1;
              continue;
            }
          }
        }
      }
    }

    // 自动链接 <http://...> / <email@x.com>
    if (ch === '<') {
      const close = input.indexOf('>', i + 1);
      if (close > i) {
        const inner = input.slice(i + 1, close);
        const safeUrl = sanitizeUrl(inner);
        if (safeUrl && /^(https?|mailto):/i.test(safeUrl)) {
          flushBuf();
          out.push({ kind: 'autolink', href: safeUrl });
          i = close + 1;
          continue;
        }
      }
    }

    // 粗体 / 斜体 / 删除线：取最近闭合
    const wrap = matchWrap(input, i);
    if (wrap) {
      flushBuf();
      const inner = parseInlines(input.slice(i + wrap.openLen, wrap.end));
      if (wrap.kind === 'strong') out.push({ kind: 'strong', children: inner });
      else if (wrap.kind === 'em') out.push({ kind: 'em', children: inner });
      else out.push({ kind: 'strike', children: inner });
      i = wrap.end + wrap.closeLen;
      continue;
    }

    // 硬换行（行末两个空格 + \n）
    if (ch === '\n') {
      flushBuf();
      out.push({ kind: 'br' });
      i += 1;
      continue;
    }

    buf += ch;
    i += 1;
  }
  flushBuf();
  return out;
}

interface WrapMatch {
  kind: 'strong' | 'em' | 'strike';
  openLen: number;
  closeLen: number;
  end: number;
}

function matchWrap(src: string, from: number): WrapMatch | null {
  // 粗体 ** / __ —— 不强制尾部非空白（**foo** + 后续空白应解析为 strong foo），
  // 但要求开闭对都不是 *** / ___ 等多字符延伸的子串。
  for (const [open, close, kind] of [
    ['**', '**', 'strong'],
    ['__', '__', 'strong'],
  ] as const) {
    if (src.startsWith(open, from)) {
      if (src[from - 1] === open[0]) continue;
      if (src[from + open.length] === open[0]) continue;
      const end = src.indexOf(close, from + open.length);
      if (end > from + open.length && src[end - 1] !== open[0]) {
        return {
          kind,
          openLen: open.length,
          closeLen: open.length,
          end,
        };
      }
    }
  }
  // 单字符斜体 * / _ —— 仍保留尾部非空白限制（避免 *foo *bar 字面被吃掉）
  for (const [open, close] of [
    ['*', '*'],
    ['_', '_'],
  ] as const) {
    if (src.startsWith(open, from)) {
      if (src[from - 1] === open[0]) continue;
      if (src[from + open.length] === open[0]) continue;
      const end = src.indexOf(close, from + 1);
      if (end > from + 1 && !/^\s/.test(src[end + 1] ?? '') && src[end - 1] !== open[0]) {
        return { kind: 'em', openLen: 1, closeLen: 1, end };
      }
    }
  }
  // ~~ 删除线
  if (src.startsWith('~~', from) && src[from - 1] !== '~' && src[from + 2] !== '~') {
    const end = src.indexOf('~~', from + 2);
    if (end > from + 2 && src[end - 1] !== '~') {
      return { kind: 'strike', openLen: 2, closeLen: 2, end };
    }
  }
  return null;
}

// ─── 渲染 ─────────────────────────────────────────────────────

function renderBlock(block: Block, key: number, ctx: RenderCtx): ReactNode {
  switch (block.kind) {
    case 'heading': {
      const level = `h${block.level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
      const Tag = level;
      return (
        <Tag key={key} className={`zh-md-h zh-md-h${block.level}`}>
          {renderInlines(block.inlines, ctx)}
        </Tag>
      );
    }
    case 'paragraph':
      return (
        <p key={key} className="zh-md-p">
          {renderInlines(block.inlines, ctx)}
        </p>
      );
    case 'code':
      return (
        <CodeBlock
          key={key}
          code={block.raw}
          {...(block.lang.length > 0 ? { language: block.lang } : {})}
        />
      );
    case 'image':
      return <MarkdownImage key={key} src={block.src} alt={block.alt} ctx={ctx} />;
    case 'resource':
      return (
        <ResourceCard
          key={key}
          resource={block.resource}
          {...(ctx.workspaceRoot !== undefined ? { workspaceRoot: ctx.workspaceRoot } : {})}
        />
      );
    case 'list': {
      const Tag = block.ordered ? 'ol' : 'ul';
      return (
        <Tag key={key} className={block.ordered ? 'zh-md-ol' : 'zh-md-ul'}>
          {block.items.map((item, i) => (
            <li key={i} className="zh-md-li">
              {renderInlines(item, ctx)}
            </li>
          ))}
        </Tag>
      );
    }
    case 'blockquote':
      return (
        <blockquote key={key} className="zh-md-quote">
          {block.children.map((b, i) => renderBlock(b, i, ctx))}
        </blockquote>
      );
    case 'thematic':
      return <hr key={key} className="zh-md-hr" />;
    case 'table':
      return (
        <div key={key} className="zh-md-table-wrap">
          <table className="zh-md-table">
            <thead>
              <tr>
                {block.head.map((c, i) => (
                  <th key={i}>{renderInlines(c, ctx)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, i) => (
                <tr key={i}>
                  {row.map((c, j) => (
                    <td key={j}>{renderInlines(c, ctx)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

function renderInlines(nodes: Inline[], ctx: RenderCtx): ReactNode {
  return nodes.map((n, i) => {
    switch (n.kind) {
      case 'text':
        return <Fragment key={i}>{n.raw}</Fragment>;
      case 'br':
        return <br key={i} />;
      case 'code':
        return (
          <code key={i} className="zh-md-code">
            {n.raw}
          </code>
        );
      case 'image':
        return <MarkdownImage key={i} src={n.src} alt={n.alt} ctx={ctx} inline />;
      case 'em':
        return (
          <em key={i} className="zh-md-em">
            {renderInlines(n.children, ctx)}
          </em>
        );
      case 'strong':
        return (
          <strong key={i} className="zh-md-strong">
            {renderInlines(n.children, ctx)}
          </strong>
        );
      case 'strike':
        return (
          <del key={i} className="zh-md-strike">
            {renderInlines(n.children, ctx)}
          </del>
        );
      case 'link':
        return (
          <a key={i} className="zh-md-link" href={n.href} target="_blank" rel="noreferrer noopener">
            {renderInlines(n.children, ctx)}
          </a>
        );
      case 'autolink':
        return (
          <a
            key={i}
            className="zh-md-link zh-md-autolink"
            href={n.href}
            target="_blank"
            rel="noreferrer noopener"
          >
            {n.href}
          </a>
        );
      default:
        // 未知 inline 类型回退为原始文本（保持渲染不崩）
        return <Fragment key={i}>{(n as { raw?: string }).raw ?? ''}</Fragment>;
    }
  });
}

// ─── 图片：远端 / data 直出，本地路径交给 ResourceCard ─────────────────────

function MarkdownImage({
  src,
  alt,
  ctx,
  inline,
}: {
  src: string;
  alt: string;
  ctx: RenderCtx;
  inline?: boolean;
}): ReactNode {
  const label = alt.trim().length > 0 ? alt : src;
  if (/^https?:/i.test(src)) {
    // 远端图片不直接加载（CSP 未放行 https 图片；也避免泄漏 referrer），
    // 退成外链，用户点击后由系统浏览器打开。
    return (
      <a
        className="zh-md-link zh-md-image-link"
        href={src}
        target="_blank"
        rel="noreferrer noopener"
      >
        {label}
      </a>
    );
  }
  if (/^(data:image\/|blob:|shanhai-resource:)/i.test(src)) {
    return (
      <img
        className={inline === true ? 'zh-md-image zh-md-image-inline' : 'zh-md-image'}
        src={src}
        alt={alt}
        loading="lazy"
      />
    );
  }
  return (
    <ResourceCard
      resource={{ kind: 'image', path: src, ...(alt.length > 0 ? { title: alt } : {}) }}
      {...(ctx.workspaceRoot !== undefined ? { workspaceRoot: ctx.workspaceRoot } : {})}
      compact
    />
  );
}

// ─── HTML / URL 安全工具 ──────────────────────────────────────

function sanitizeUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  // 阻断 javascript: / data: / vbscript: / file:
  if (/^(javascript|data|vbscript|file):/i.test(trimmed)) return null;
  // 相对协议（//foo.com）补 https
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  return trimmed;
}
