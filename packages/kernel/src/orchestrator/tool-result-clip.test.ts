import { describe, expect, it } from 'vitest';

// 2026-11-18（附件实测回归）：artifact_read 结果进 LLM 前的裁剪必须「保留完整头部」。
//   旧行为：8KB 头30%+尾70%，中间整段丢弃 → 模型按 endLine 续读会跳过丢弃区间，
//   实测落库 14012 字符只在模型侧看到 8268（truncated at 5820 chars），
//   4592 行的附件读了 7-12 次仍不完整。这里直接断言裁剪函数的行为。
import { clipArtifactReadTextForTest, truncateToolResultTextForTest } from './orchestrator.ts';

function payloadOf(opts: { lines: number; charsPerLine: number; startLine?: number }) {
  const rows = Array.from(
    { length: opts.lines },
    (_, i) => `第${i + 1}行 ${'题'.repeat(opts.charsPerLine)}`,
  );
  return JSON.stringify({
    content: rows.join('\n'),
    startLine: opts.startLine ?? 1,
    endLine: (opts.startLine ?? 1) + opts.lines - 1,
    totalLines: opts.lines,
    digestOk: true,
    hasMore: false,
    meta: { truncated: false },
  });
}

describe('artifact_read 结果裁剪（不丢中间内容）', () => {
  it('未超上限 → 原样返回', () => {
    const text = payloadOf({ lines: 100, charsPerLine: 10 });
    expect(clipArtifactReadTextForTest(text)).toBe(text);
  });

  it('超上限 → 保留连续头部（不是头尾拼接），并给出准确续读 offset', () => {
    // 约 30 万字符，远超 32k 单次上限
    const text = payloadOf({ lines: 5000, charsPerLine: 50 });
    const clipped = clipArtifactReadTextForTest(text);
    // 单次预算 32k 字符（≈8k tokens；实测 90k 时单次 +16k，膨胀过快）
    expect(clipped.length).toBeLessThanOrEqual(33_000);
    expect(clipped.length).toBeGreaterThan(20_000);

    const obj = JSON.parse(clipped) as {
      content: string;
      startLine: number;
      endLine: number;
      hasMore: boolean;
      meta: { truncated: boolean; nextAction?: string };
    };
    // 关键：内容是「完整头部」，第一行在、行号连续
    expect(obj.content.startsWith('第1行')).toBe(true);
    expect(obj.content).toContain('第2行');
    expect(obj.content).not.toContain('truncated at');
    // 行号与实际返回内容一致（模型据此续读不会跳行）
    const keptLines = obj.content.split('\n').filter((l) => l.startsWith('第')).length;
    expect(obj.endLine).toBe(obj.startLine + keptLines - 1);
    expect(obj.hasMore).toBe(true);
    expect(obj.meta.truncated).toBe(true);
    expect(String(obj.meta.nextAction)).toContain(`Pass offset=${obj.endLine}`);
    // 明确告知省略了多少行
    expect(obj.content).toContain('省略后续');
  });

  it('续读 offset 指向的下一行确实是「第一行未返回的内容」', () => {
    const text = payloadOf({ lines: 5000, charsPerLine: 50 });
    const obj = JSON.parse(clipArtifactReadTextForTest(text)) as { endLine: number };
    // 模拟模型按提示续读：从 endLine 开始取（artifact_read 的 offset 是 0-based）
    const allRows = JSON.parse(text).content.split('\n');
    const nextRow = allRows[obj.endLine];
    expect(nextRow).toBeDefined();
    expect(nextRow.startsWith(`第${obj.endLine + 1}行`)).toBe(true);
  });

  it('非 JSON 形态 → 退化为纯头部保留，不拼尾部', () => {
    const raw = `${'甲'.repeat(200_000)}TAIL_MARKER`;
    const clipped = clipArtifactReadTextForTest(raw);
    expect(clipped.length).toBeLessThanOrEqual(90_100);
    expect(clipped).not.toContain('TAIL_MARKER');
    expect(clipped).toContain('本次返回达到字符上限');
  });

  it('对比：通用截断（read_file 等）仍是头 30% + 尾 70%（尾部信息重要）', () => {
    const text = `${'头'.repeat(5000)}${'中'.repeat(5000)}${'尾'.repeat(5000)}`;
    const out = truncateToolResultTextForTest(text);
    expect(out).toContain('头');
    expect(out).toContain('尾');
    expect(out).toContain('truncated at');
  });
});
