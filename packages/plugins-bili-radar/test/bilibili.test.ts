// WBI 签名与 raw → 领域模型转换测试
//   WBI 向量：mixKeyTab / sign 流程与 bilibili-API-collect 公开算法一致；
//   这里测的是「我们的实现稳定正确」——算法回归（表抄错/过滤遗漏立即暴露）。

import { describe, expect, it } from 'vitest';
import {
  extractWbiKeys,
  getMixinKey,
  rawItemToContent,
  rawItemToInitialSample,
  rawStatToSample,
  wbiSign,
} from '../src/bilibili.ts';

describe('WBI 签名', () => {
  it('getMixinKey 按 32 位索引表取值（公开算法回归）', () => {
    // 74 + 字符的独特串：每个索引应取到可预测字符
    const orig = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const key = getMixinKey(orig);
    expect(key.length).toBe(32);
    // 表前三位 46,47,18 → orig[46]='K' (0-9=0..9, a..z=10..35, A..Z=36..61)
    expect(orig.charAt(46)).toBe('K');
    expect(key.startsWith('KL')).toBe(true); // 46,47 → K,L
    expect(key.charAt(2)).toBe(orig.charAt(18)); // 18 → 'I'（数字段后的 i? 显式断言）
    expect(key.charAt(2)).toBe('i');
  });

  it('wbiSign：参数排序 + wts + md5；w_rid 稳定且不含被过滤字符', () => {
    const mixinKey = 'ea1db124af3c7062474693fa704abc4de6914456';
    const { query, wRid } = wbiSign(
      { foo: "va!'(*lue", bar: 42, baz: '中文 ok' },
      mixinKey,
      1702204800,
    );
    expect(query.startsWith('bar=42&baz=')).toBe(true); // 字典序：bar < baz < foo
    expect(query).toContain('wts=1702204800');
    expect(query).not.toContain('%21'); // ! 被剔除而非转义
    expect(wRid).toMatch(/^[0-9a-f]{32}$/);
    // 同输入必须全等（签名确定性）
    const again = wbiSign({ baz: '中文 ok', bar: 42, foo: "va!'(*lue" }, mixinKey, 1702204800);
    expect(again).toEqual({ query, wRid });
  });

  it('extractWbiKeys 从 CSS URL 提取文件名 key', () => {
    const { imgKey, subKey } = extractWbiKeys(
      'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
      'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf86b70ac31.png',
    );
    expect(imgKey).toBe('7cd084941338484aae1ad9425b84077c');
    expect(subKey).toBe('4932caff0ff746eab6f01bf86b70ac31');
  });
});

describe('raw → 领域模型转换', () => {
  const nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);

  it('投稿列表项 → Content（unix秒、实体、时长归一化）', () => {
    const content = rawItemToContent(
      {
        bvid: 'BV1xx411c7mD',
        aid: 123456,
        title: '&amp;详解&lt;三国&gt;「赤壁之战」的真相',
        description: '本期讲&amp;周瑜',
        created: 1798112400, // 对应固定时刻
        length: '12:34',
        play: 100,
        video_review: 5,
      },
      '123',
      '2026-12-01T12:00:00.000Z',
    );
    expect(content.bvid).toBe('BV1xx411c7mD');
    expect(content.title).toBe('&详解<三国>「赤壁之战」的真相');
    expect(content.url).toBe('https://www.bilibili.com/video/BV1xx411c7mD');
    expect(content.durationSec).toBe(754);
    expect(content.publishedAt).toBe(new Date(1798112400 * 1000).toISOString());
  });

  it('初始样本：只有当投稿已达到某个年龄档才有意义', () => {
    const fresh = rawItemToInitialSample(
      {
        bvid: 'BV1',
        aid: 1,
        title: 't',
        created: (nowMs - 3 * 3600_000) / 1000,
        length: '1:00',
        play: 50,
      },
      nowMs,
    );
    expect(fresh?.anchor).toBe(2);
    expect(fresh?.views).toBe(50);

    const tooFresh = rawItemToInitialSample(
      {
        bvid: 'BV2',
        aid: 1,
        title: 't',
        created: (nowMs - 30 * 60_000) / 1000,
        length: '1:00',
        play: 50,
      },
      nowMs,
    );
    expect(tooFresh).toBeNull();

    const noPlay = rawItemToInitialSample(
      {
        bvid: 'BV3',
        aid: 1,
        title: 't',
        created: (nowMs - 3 * 3600_000) / 1000,
        length: '1:00',
        play: -1,
      },
      nowMs,
    );
    expect(noPlay).toBeNull();
  });

  it('视频详情 → 样本：anchor 覆盖最高的已达到档', () => {
    const sample = rawStatToSample(
      {
        bvid: 'BV1',
        aid: 1,
        title: 't',
        pubdate: (nowMs - 30 * 3600_000) / 1000,
        view: 1000,
        like: 100,
        coin: 10,
        share: 5,
        reply: 20,
        favorite: 30,
        danmaku: 40,
      },
      nowMs,
    );
    expect(sample?.anchor).toBe(24);
    expect(sample?.views).toBe(1000);
    expect(sample?.ageHours).toBeCloseTo(30, 0);
  });
});
