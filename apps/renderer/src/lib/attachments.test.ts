import { describe, expect, it } from 'vitest';
import {
  composeTextWithAttachments,
  estimateDataUrlBytes,
  formatAttachmentBytes,
  type ImageAttachment,
  isTextLikeFile,
  makePastedTextAttachment,
  PASTE_TEXT_ATTACH_THRESHOLD,
  type TextAttachment,
  toSendImagePayload,
} from './attachments.ts';

function img(dataUrl: string): ImageAttachment {
  return {
    id: 'img-1',
    kind: 'image',
    name: 'shot.png',
    mimeType: 'image/png',
    size: 123,
    dataUrl,
  };
}

function txt(text: string): TextAttachment {
  return {
    id: 'txt-1',
    kind: 'text',
    name: 'notes.md',
    mimeType: 'text/markdown',
    size: text.length,
    text,
  };
}

describe('lib/attachments', () => {
  it('粘贴阈值是 2000 字', () => {
    expect(PASTE_TEXT_ATTACH_THRESHOLD).toBe(2000);
  });

  it('makePastedTextAttachment 带上序号与文本长度', () => {
    const a = makePastedTextAttachment('hello', 2);
    expect(a.kind).toBe('text');
    expect(a.name).toBe('粘贴文本 2.txt');
    expect(a.size).toBe(5);
    expect(a.text).toBe('hello');
  });

  it('文本附件内联进发送文本，图片不内联', () => {
    const out = composeTextWithAttachments('看下这个', [
      txt('line1\nline2'),
      img('data:image/png;base64,AAAA'),
    ]);
    expect(out.startsWith('看下这个')).toBe(true);
    expect(out).toContain('【附件 1：notes.md】');
    expect(out).toContain('<<<');
    expect(out).toContain('line1\nline2');
    expect(out).not.toContain('base64');
  });

  it('只有图片 / 只有文本附件时不产生多余空行', () => {
    expect(composeTextWithAttachments('', [img('data:image/png;base64,AAAA')])).toBe('');
    expect(composeTextWithAttachments('  ', [])).toBe('');
    expect(composeTextWithAttachments('hi', [])).toBe('hi');
  });

  it('toSendImagePayload 去掉 dataURL 前缀且跳过非图片', () => {
    const payload = toSendImagePayload([img('data:image/png;base64,QUJD'), txt('x')]);
    expect(payload).toEqual([
      { kind: 'image', name: 'shot.png', mimeType: 'image/png', data: 'QUJD' },
    ]);
  });

  it('estimateDataUrlBytes 计算 base64 原始字节数', () => {
    // "QUJD" → "ABC" 3 bytes
    expect(estimateDataUrlBytes('data:text/plain;base64,QUJD')).toBe(3);
    expect(estimateDataUrlBytes('no-comma')).toBe(0);
  });

  it('formatAttachmentBytes 分档', () => {
    expect(formatAttachmentBytes(0)).toBe('0 B');
    expect(formatAttachmentBytes(512)).toBe('512 B');
    expect(formatAttachmentBytes(2048)).toBe('2.0 KB');
    expect(formatAttachmentBytes(3 * 1024 * 1024)).toBe('3.0 MB');
  });

  it('isTextLikeFile 识别 text/* 与常见代码后缀，排除图片', () => {
    expect(isTextLikeFile({ type: 'text/plain', name: 'a.txt' })).toBe(true);
    expect(isTextLikeFile({ type: '', name: 'src/main.ts' })).toBe(true);
    expect(isTextLikeFile({ type: '', name: 'config.yaml' })).toBe(true);
    expect(isTextLikeFile({ type: 'image/png', name: 'a.png' })).toBe(false);
    expect(isTextLikeFile({ type: 'application/zip', name: 'a.zip' })).toBe(false);
  });
});
