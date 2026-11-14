import { describe, expect, it } from 'vitest';
import {
  inferResourceKind,
  mimeFromPath,
  normalizeResourcePath,
  parseResourceBlock,
  parseResourceBlocks,
} from './resource.ts';

describe('utils/resource', () => {
  it('按扩展名推断 kind 与 mime', () => {
    expect(inferResourceKind('out/a.png')).toBe('image');
    expect(inferResourceKind('out/a.MP4')).toBe('video');
    expect(inferResourceKind('audio/note.mp3')).toBe('audio');
    expect(inferResourceKind('report.html')).toBe('html');
    expect(inferResourceKind('doc.pdf')).toBe('pdf');
    expect(inferResourceKind('src/main.ts')).toBe('file');
    expect(mimeFromPath('a.webm')).toBe('video/webm');
  });

  it('解析 resource 块；缺 path 返回 null（交给代码块兜底）', () => {
    const ref = parseResourceBlock('kind: image\npath: out/chart.png\ntitle: 趋势');
    expect(ref).toEqual({ kind: 'image', path: 'out/chart.png', title: '趋势' });
    expect(parseResourceBlock('kind: image\ntitle: 无路径')).toBeNull();
  });

  it('kind 缺省 / 未知时按扩展名推断', () => {
    expect(parseResourceBlock('path: out/a.mp4')?.kind).toBe('video');
    expect(parseResourceBlock('kind: weird\npath: out/a.html')?.kind).toBe('html');
  });

  it('从正文中提取所有 resource 块', () => {
    const text = [
      '前面',
      '```resource',
      'kind: file',
      'path: reports/q3.html',
      '```',
      '中间',
      '```resource',
      'path: out/a.png',
      '```',
      '```ts',
      'const x = 1;',
      '```',
    ].join('\n');
    const refs = parseResourceBlocks(text);
    expect(refs).toHaveLength(2);
    expect(refs[0]?.path).toBe('reports/q3.html');
    expect(refs[1]?.kind).toBe('image');
  });

  it('路径归一化不解析 ..（留给主进程 realpath 校验）', () => {
    expect(normalizeResourcePath('.\\out\\a.png')).toBe('out/a.png');
    expect(normalizeResourcePath('./x/../y.png')).toBe('x/../y.png');
  });
});
