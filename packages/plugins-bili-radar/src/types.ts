// bili-radar 插件 — 领域模型（三张表 + 派生信号）
//
//   creators        订阅的 UP 主（人筛选的「准确性」来源）
//   contents        发现到的投稿（发现任务增量入库）
//   metric_samples  数据采样点（回访任务按年龄档多次采样，构成增长曲线）
//   burst_signals   派生信号（views@T 相对该 UP 主自身基线的倍数偏离）
//
// 设计要点：
//   * 全部时间戳统一 ISO 8601（毫秒），B站接口的 unix 秒在 bilibili.ts 归一化
//   * 爆款判定不用绝对播放量，用「相对本人基线的倍数」——头部/腰部同台可比
//   * 存储层见 store.ts；对外工具见 tools.ts

/** 垂类（人选的订阅分组；决定选题卡的归因维度）。 */
export type BiliCategory = 'history' | 'zhiguai' | 'ai-story' | (string & {});

/** 博主层级：heads=头部（垂类上限参照）/ mid=腰部（流量真相）/ peers=同行（AI 内容容纳度）。 */
export type CreatorTier = 'heads' | 'mid' | 'peers';

export interface Creator {
  /** B站空间 mid（数字）。 */
  mid: string;
  name: string;
  category: BiliCategory;
  tier: CreatorTier;
  addedAt: string;
  /** 末次成功发现时间（ISO），用于故障诊断。 */
  lastDiscoverAt: string | null;
}

export interface Content {
  bvid: string;
  aid: string;
  creatorMid: string;
  title: string;
  description: string;
  url: string;
  /** 发布时刻（ISO，由 B站 created/unix 秒归一化）。 */
  publishedAt: string;
  /** 本插件首次发现该投稿的时刻（ISO）。 */
  firstSeenAt: string;
  /** 时长秒（"MM:SS" 在采集层解析）。 */
  durationSec: number;
}

export interface MetricSample {
  bvid: string;
  /** 采样时刻（ISO）。 */
  sampledAt: string;
  /** 采样时内容年龄（小时；publishedAt → sampledAt）。 */
  ageHours: number;
  /** 归属年龄档（AGE_ANCHOR_HOURS 中最近且不超过的上界）。 */
  anchor: AgeAnchor;
  views: number;
  likes: number;
  coins: number;
  shares: number;
  replies: number;
  favorites: number;
  danmakus: number;
}

/** 曲线采样年龄档（小时）。回访任务只为缺档内容补样，超过 72h+6h 停止回访。 */
export const AGE_ANCHOR_HOURS = [2, 6, 24, 48, 72] as const;
export type AgeAnchor = (typeof AGE_ANCHOR_HOURS)[number];

/** 回访上限：发布 78h 后不再采样（72h 档留 6h 完成窗口）。 */
export const MAX_REVISIT_AGE_HOURS = 78;

export interface BurstSignal {
  bvid: string;
  creatorMid: string;
  creatorName: string;
  category: BiliCategory;
  tier: CreatorTier;
  title: string;
  url: string;
  publishedAt: string;
  /** 判定时刻。 */
  computedAt: string;
  /** 信号年龄档 = 取样档。 */
  anchor: AgeAnchor;
  /** 该档实测播放。 */
  views: number;
  /** 基线：该 UP 主近 baselineWindow 条投稿在同一档的播放中位数。 */
  baselineViews: number;
  /** 倍数 = views / max(baseline, 1)。 */
  multiple: number;
}

/** 同步执行摘要（bili_sync 返回 + 状态文件记录）。 */
export interface SyncStat {
  startedAt: string;
  finishedAt: string;
  creatorsScanned: number;
  contentsDiscovered: number;
  samplesTaken: number;
  failures: Array<{ mid: string; stage: string; message: string }>;
  /** true = 因限流预算耗尽提前结束。 */
  throttled: boolean;
}

/** 内容方向（长期偏好；供 bili_creator_discover 按方向自动推荐博主）。 */
export interface BiliDirectionConfig {
  name: string;
  /** 搜索关键词（最多取前 3 个）。 */
  keywords: string[];
  /** 推荐条目建议归入的垂类。 */
  category: BiliCategory;
  /** AI 内容同行方向（推荐结果建议归 peers 层）。 */
  aiContent?: boolean;
}

/** 插件宿主配置（mountPlugins 注入的 config.plugins['bili-radar']）。 */
export interface BiliRadarPluginConfig {
  /** 数据目录（装配层注入，缺省时插件无法工作 → activate 报错）。 */
  dataDir: string;
  /**
   * 登录态 cookie（从已登录浏览器复制，如 "SESSDATA=xxx; buvid3=xxx"）。
   * 实测（2026-12）：匿名下 view（回访采样）/ search（发现）/ relation/stat（粉丝数）可用；
   * arc/search（投稿列表）被 -352 风控（JS 挑战），必须带登录 SESSDATA 才稳定。
   */
  cookie?: string;
  /** 种子博主（首次启动写入库）。 */
  seedCreators?: Array<{
    mid: string;
    name: string;
    category: BiliCategory;
    tier: CreatorTier;
  }>;
  /** 内容方向（发现推荐用）。 */
  directions?: BiliDirectionConfig[];
  /** 发现循环间隔（分钟，缺省 30；<=0 关闭自动采集，仅手动 sync）。 */
  syncIntervalMinutes?: number;
  /** 爆款判定阈值（缺省 3.0）。 */
  burstMultipleThreshold?: number;
  /** 基线样本数：近 N 条投稿（缺省 10，最少 3）。 */
  baselineWindow?: number;
  /** 单次 sync 的请求预算（缺省 240）。 */
  requestBudget?: number;
}
