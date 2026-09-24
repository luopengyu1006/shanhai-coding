// SPEC §5.6.3 / §8.4 向量相似度基础算法
//   L2 归一化（编码侧做一次，查询侧再 normalize 一次）后点积 = 余弦相似度
//   sqlite-vec 默认用 L2；调用方按 §5.6.3 强制 L2 归一化后两种度量等价
//
// 注意：归一化在 @shanhai/providers 端的 EmbeddingBackend 完成（M3-02 落地）。
// 本文件只提供 raw 工具，便于 cosine-js 后端与单元测试直接调用。

export function l2norm(v: readonly number[]): number {
  let s = 0;
  for (const x of v) s += x * x;
  return Math.sqrt(s);
}

// 原地归一化；返回同一引用（调用方若需不可变可先拷贝）
export function l2normalizeInPlace(v: number[]): number[] {
  const n = l2norm(v);
  if (n === 0) return v;
  for (let i = 0; i < v.length; i += 1) {
    v[i] = (v[i] ?? 0) / n;
  }
  return v;
}

// 余弦相似度（仅在已 L2 归一化的输入上有意义 = 点积）
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  let s = 0;
  for (let i = 0; i < n; i += 1) {
    s += (a[i] ?? 0) * (b[i] ?? 0);
  }
  return s;
}

// L2 距离（sqlite-vec 默认）
export function l2Distance(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  let s = 0;
  for (let i = 0; i < n; i += 1) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    s += d * d;
  }
  return Math.sqrt(s);
}
