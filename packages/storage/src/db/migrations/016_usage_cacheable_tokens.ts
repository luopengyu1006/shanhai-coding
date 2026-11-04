// §Cache-diag / P1 — Migration 016
//   usage_record 加 cacheable_tokens 列 —— 记录"本次请求里**理论可进缓存前缀**"的 token 数。
//
//   落地动机（修正度量口径）：
//     现有「本会话缓存命中率」= Σcached_tokens / Σprompt_tokens，把**结构上不可能被缓存**
//     的部分（本轮 user 消息、dynamic 段、tool schema）也算进分母，数字天然偏低，
//     且偏低幅度取决于内容长度而不是缓存策略 —— 改完策略也看不出效果。
//     新增本列后可算第二个指标：
//         前缀命中率 = cached_tokens / cacheable_tokens
//     它衡量的是"本该缓存的部分缓存得怎么样"，才是策略有效性的度量。
//
//   字段语义：
//     cacheable_tokens  本次请求的**稳定 system 段**（cache 断点之前的 messages）估算 token 数。
//                      由 kernel 在 assembleLlmRequest 阶段算出（req.cacheControl.breakpoints[0]+1
//                      条 message 的 token 估算），随 usage chunk 落库。
//                      0 = 未知（老数据 / 无断点 / 未上报）—— 前缀命中率按 null 处理，不参与计算。
//
//   §0.1 hard rule 10：migration 失败不阻塞启动；runner 会跳过失败版本继续跑。

export const MIGRATION_016_USAGE_CACHEABLE_TOKENS_SQL = `
ALTER TABLE usage_record ADD COLUMN cacheable_tokens INTEGER NOT NULL DEFAULT 0;
`;
