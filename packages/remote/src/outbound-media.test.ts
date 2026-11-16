import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { collectMediaDeliverables, MAX_MEDIA_ITEMS } from './outbound-media.ts';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const MP4 = Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]);

function makeWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'shanhai-media-'));
  mkdirSync(join(root, 'image-out/assets/images'), { recursive: true });
  mkdirSync(join(root, 'video-out'), { recursive: true });
  writeFileSync(join(root, 'image-out/assets/images/a.png'), PNG);
  writeFileSync(join(root, 'image-out/assets/images/loop.svg'), '<svg/>');
  writeFileSync(join(root, 'video-out/a.mp4'), MP4);
  writeFileSync(join(root, 'video-out/b.webm'), Buffer.alloc(8));
  writeFileSync(join(root, 'memo.md'), 'note');
  return root;
}

function fence(body: string): string {
  return ['```resource', body, '```'].join('\n');
}

describe('collectMediaDeliverables', () => {
  it('剥离 image / video fence，并把其它 kind 原样保留', () => {
    const root = makeWorkspace();
    const text = [
      '两张产物已生成。',
      '',
      fence('kind: image\npath: image-out/assets/images/a.png\ntitle: 图一'),
      '',
      fence('kind: video\npath: video-out/a.mp4\ntitle: 视频一'),
      '',
      fence('kind: file\npath: memo.md\ntitle: 笔记'),
    ].join('\n');

    const result = collectMediaDeliverables(text, root);

    expect(result.items.map((item) => [item.deliverAs, item.fileName])).toEqual([
      ['image', 'a.png'],
      ['video', 'a.mp4'],
    ]);
    expect(result.skipped).toBe(0);
    expect(result.text).toContain('两张产物已生成。');
    expect(result.text).toContain('memo.md'); // file fence 保持改造前行为
    expect(result.text).not.toContain('path: image-out/assets/images/a.png');
    expect(result.text).not.toContain('path: video-out/a.mp4');
  });

  it('非 mp4 视频 / 非位图图片降级为文件发送', () => {
    const root = makeWorkspace();
    const text = [
      fence('kind: video\npath: video-out/b.webm'),
      fence('kind: image\npath: image-out/assets/images/loop.svg'),
    ].join('\n');

    const result = collectMediaDeliverables(text, root);

    expect(result.items.map((item) => item.deliverAs)).toEqual(['file', 'file']);
  });

  it('越界 / 不存在的路径不剥离 fence，并计入 skipped', () => {
    const root = makeWorkspace();
    const text = [
      fence('kind: image\npath: ../outside.png'),
      fence('kind: image\npath: image-out/assets/images/missing.png'),
    ].join('\n');

    const result = collectMediaDeliverables(text, root);

    expect(result.items).toHaveLength(0);
    expect(result.skipped).toBe(2);
    expect(result.text).toBe(text);
  });

  it('同一文件重复声明只发一次，重复 fence 被剥离', () => {
    const root = makeWorkspace();
    const block = fence('kind: image\npath: image-out/assets/images/a.png');
    const result = collectMediaDeliverables(`${block}\n\n${block}`, root);

    expect(result.items).toHaveLength(1);
    expect(result.skipped).toBe(0);
    expect(result.text).not.toContain('```resource');
  });

  it('没有工作区时完全不动正文', () => {
    const text = '正文\n\n```resource\nkind: image\npath: a.png\n```';
    expect(collectMediaDeliverables(text, '')).toEqual({ text, items: [], skipped: 0 });
  });

  it('整段只有媒体 fence 时保留占位文案，避免空卡片', () => {
    const root = makeWorkspace();
    const result = collectMediaDeliverables(
      fence('kind: image\npath: image-out/assets/images/a.png'),
      root,
    );
    expect(result.items).toHaveLength(1);
    expect(result.text.length).toBeGreaterThan(0);
  });

  it('最多只下发 MAX_MEDIA_ITEMS 条，超出的 fence 保留', () => {
    const root = makeWorkspace();
    const blocks = Array.from({ length: MAX_MEDIA_ITEMS + 2 }, (_, i) => {
      const rel = `image-out/assets/images/m${i}.png`;
      writeFileSync(join(root, rel), PNG);
      return fence(`kind: image\npath: ${rel}`);
    });
    const result = collectMediaDeliverables(blocks.join('\n'), root);
    expect(result.items).toHaveLength(MAX_MEDIA_ITEMS);
    expect(result.skipped).toBe(2);
    expect(result.text).toContain('```resource');
  });
});
