// SPEC §19 M3-01 / ADR-0056 — Channel 状态条 renderer 单测
//
//   覆盖：
//     1) status 缺省 → ChannelStatusBar 不渲染
//     2) status=null → 不渲染
//     3) 健康三件套（embeddingKind=local-onnx, vectorKind=sqlite-vec, semanticEnabled=true）→ 不 degraded
//     4) degraded=true + reason 透传到 pill 的 data-hint + title
//     5) embedding=mock → pill.data-healthy=false（即便 degraded=false 顶层）
//     6) vector=cosine-js → pill.data-healthy=false（即便顶层 degraded=false）
//     7) reason > 32 字符截断 + …
//     8) semantic off → 第三个 pill data-healthy=false + data-label="off"
//
//   测试技巧：renderToStaticMarkup + data-* 属性断言（避免嵌套 span regex）。
//   ChannelStatusPill 把 channel / healthy / label / hint 都暴露为 data-*，
//   便于 jsdom / 单测断言（§0.1 hard rule 5）。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { type ChannelStatus, ChannelStatusBar, ChannelStatusPill } from './channel-status.tsx';

const baseStatus: ChannelStatus = {
  embeddingKind: 'local-onnx',
  vectorKind: 'sqlite-vec',
  semanticEnabled: true,
  degraded: false,
  reason: null,
};

// 解析外层 pill 的 data-* 属性 + 提取嵌套 hint text
// 深度匹配找外层 span 的关闭位置（处理嵌套 span）
function findMatchingSpanEnd(markup: string, spanStart: number): number {
  let depth = 0;
  let i = spanStart;
  while (i < markup.length) {
    const openIdx = markup.indexOf('<span', i);
    const closeIdx = markup.indexOf('</span>', i);
    if (closeIdx < 0) return -1;
    if (openIdx >= 0 && openIdx < closeIdx) {
      depth++;
      i = openIdx + '<span'.length;
    } else {
      depth--;
      if (depth === 0) return closeIdx + '</span>'.length;
      i = closeIdx + '</span>'.length;
    }
  }
  return -1;
}

function parsePill(
  markup: string,
  channel: 'embedding' | 'vector' | 'semantic',
): {
  healthy: boolean;
  label: string;
  hint: string;
} {
  const startToken = `data-testid="channel-status-pill-${channel}"`;
  const startIdx = markup.indexOf(startToken);
  if (startIdx < 0) throw new Error(`pill ${channel} not found`);
  const spanStart = markup.lastIndexOf('<span', startIdx);
  const spanEnd = findMatchingSpanEnd(markup, spanStart);
  if (spanEnd < 0) throw new Error(`pill ${channel} end not found`);
  const openingTag = markup.slice(spanStart, startIdx);
  const healthy = openingTag.includes('data-healthy="true"');
  const labelMatch = openingTag.match(/data-label="([^"]*)"/);
  const label = labelMatch?.[1] ?? '';
  const pillBody = markup.slice(spanStart, spanEnd);
  const hintMatch = pillBody.match(
    /<span class="channel-status-pill-hint"[^>]*title="([^"]*)"[^>]*>([^<]*)<\/span>/,
  );
  const hint = hintMatch?.[2] ?? '';
  return { healthy, label, hint };
}

describe('ChannelStatusBar', () => {
  it('1) status 缺省 → 不渲染（向后兼容）', () => {
    const out = renderToStaticMarkup(<ChannelStatusBar />);
    expect(out).toBe('');
  });

  it('2) status=null → 不渲染', () => {
    const out = renderToStaticMarkup(<ChannelStatusBar status={null} />);
    expect(out).toBe('');
  });

  it('3) 全健康（local-onnx + sqlite-vec + semantic on）→ degraded=false', () => {
    const out = renderToStaticMarkup(<ChannelStatusBar status={baseStatus} />);
    expect(out).toContain('data-testid="channel-status-bar"');
    expect(out).toContain('data-degraded="false"');
    const embedding = parsePill(out, 'embedding');
    expect(embedding.healthy).toBe(true);
    expect(embedding.label).toBe('ONNX');
    expect(embedding.hint).toBe('');
    const vector = parsePill(out, 'vector');
    expect(vector.healthy).toBe(true);
    expect(vector.label).toBe('sqlite-vec');
    expect(vector.hint).toBe('');
    const semantic = parsePill(out, 'semantic');
    expect(semantic.healthy).toBe(true);
    expect(semantic.label).toBe('on');
    expect(semantic.hint).toBe('');
  });

  it('4) degraded=true + reason 透传（作为 pill data-hint + title）', () => {
    const status: ChannelStatus = {
      ...baseStatus,
      embeddingKind: 'mock',
      degraded: true,
      reason: 'embedding fell back to mock',
    };
    const out = renderToStaticMarkup(<ChannelStatusBar status={status} />);
    expect(out).toContain('data-degraded="true"');
    const embedding = parsePill(out, 'embedding');
    expect(embedding.healthy).toBe(false);
    expect(embedding.hint).toBe('embedding fell back to mock');
  });

  it('5) embeddingKind=mock 即便 degraded=false 也是 pill unhealthy', () => {
    const status: ChannelStatus = {
      ...baseStatus,
      embeddingKind: 'mock',
    };
    const out = renderToStaticMarkup(<ChannelStatusBar status={status} />);
    const embedding = parsePill(out, 'embedding');
    expect(embedding.healthy).toBe(false);
    expect(embedding.label).toBe('mock');
  });

  it('6) vectorKind=cosine-js → pill unhealthy', () => {
    const status: ChannelStatus = {
      ...baseStatus,
      vectorKind: 'cosine-js',
    };
    const out = renderToStaticMarkup(<ChannelStatusBar status={status} />);
    const vector = parsePill(out, 'vector');
    expect(vector.healthy).toBe(false);
    expect(vector.label).toBe('cosine-js');
  });

  it('7) reason > 32 字符截断 + …（embeddingKind=mock → unhealthy → 渲染 hint）', () => {
    const longReason = 'a'.repeat(50);
    const status: ChannelStatus = {
      ...baseStatus,
      embeddingKind: 'mock',
      degraded: true,
      reason: longReason,
    };
    const out = renderToStaticMarkup(<ChannelStatusBar status={status} />);
    const embedding = parsePill(out, 'embedding');
    expect(embedding.hint).toBe(`${'a'.repeat(32)}…`);
    expect(embedding.hint.length).toBe(33); // 32 + 1 ellipsis char
  });

  it('8) semanticEnabled=false → semantic pill off + unhealthy', () => {
    const status: ChannelStatus = {
      ...baseStatus,
      semanticEnabled: false,
    };
    const out = renderToStaticMarkup(<ChannelStatusBar status={status} />);
    const semantic = parsePill(out, 'semantic');
    expect(semantic.healthy).toBe(false);
    expect(semantic.label).toBe('off');
  });
});

describe('ChannelStatusPill', () => {
  it('healthy=true 时不渲染 hint', () => {
    const out = renderToStaticMarkup(
      <ChannelStatusPill channel="embedding" label="ONNX" healthy={true} />,
    );
    expect(out).not.toContain('channel-status-pill-hint');
    expect(out).toContain('data-hint=""');
  });

  it('healthy=false + degradedHint → 渲染 hint + data-hint', () => {
    const out = renderToStaticMarkup(
      <ChannelStatusPill
        channel="vector"
        label="cosine-js"
        healthy={false}
        degradedHint="sqlite-vec load failed"
      />,
    );
    expect(out).toContain('data-hint="sqlite-vec load failed"');
    expect(out).toContain('title="sqlite-vec load failed"');
    expect(out).toContain('sqlite-vec load failed');
  });

  it('healthy=false + degradedHint=null → 不渲染 hint span（但 data-hint=""）', () => {
    const out = renderToStaticMarkup(
      <ChannelStatusPill channel="vector" label="cosine-js" healthy={false} degradedHint={null} />,
    );
    expect(out).not.toContain('channel-status-pill-hint');
    expect(out).toContain('data-hint=""');
  });
});
