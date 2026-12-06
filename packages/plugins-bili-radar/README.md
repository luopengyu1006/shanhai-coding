# bili-radar —— B站雷达插件

订阅对标 UP 主 → 定时采集投稿与播放曲线 → 按「播放量相对 UP 主自身基线的倍数」发现爆款候选，为视频选题提供素材依据。

## 工具（6 个，会话内可用）

| 工具 | 权限档 | 作用 |
| --- | --- | --- |
| `bili_creator_add` | write | 订阅 UP 主（mid 从 `space.bilibili.com/<mid>` 取） |
| `bili_creator_list` | read | 查看当前订阅（垂类/层级/采集量/最近信号） |
| `bili_creator_discover` | network | **按方向发现博主**：关键词搜索 → 中位流量/活跃度/粉丝打分 → 分层推荐（只读不订阅） |
| `bili_sync` | network | 触发一轮采集（默认后台返回；`wait: true` 阻塞等统计） |
| `bili_trending_scan` | read | 爆款候选：`hours` 回看窗口内，倍数 ≥ `min_multiple` 的投稿（纯本地） |
| `bili_content_search` | read | 关键词检索已采集投稿（标题+简介，带数据曲线；纯本地） |

### 方向驱动的使用流（你只定方向）

1. 在 `config.json` 的 `plugins["bili-radar"].directions` 配置方向（示例）：

```json
"directions": [
  { "name": "history", "keywords": ["历史人物", "中国古代史", "历史科普"], "category": "history" },
  { "name": "zhiguai", "keywords": ["志怪", "民间故事", "怪谈"], "category": "zhiguai" },
  { "name": "ai-story", "keywords": ["AI 动画", "AI 短片"], "category": "ai-story", "aiContent": true }
]
```

> 关键词设计提示（实测教训）：避免「三国」这类宽词——会把"三国杀"游戏区UP主召回进推荐；
> 用「中国古代史 / 历史科普」这类内容向词，推荐命中质量高得多。

2. 会话里对 agent 说*"历史方向给我推荐一批可以跟踪的UP主"* → agent 调
   `bili_creator_discover { direction: "history" }`，返回推荐清单（粉丝/中位播放/活跃度/建议分层）
3. 你回复"前 5 个都加上"（或挑编号）→ agent 逐个 `bili_creator_add`
4. 之后进入自动循环：定时采集 + `bili_trending_scan` 查爆款

推荐口径：`median_play`（该 UP 主在关键词搜索结果中的中位播放）是方向内真实流量证据；
不活跃（近 90 天无更新）与纯噪声（中位 <300 播放）会被过滤；发现链路匿名可用（搜索 +
粉丝数接口），不依赖 cookie——但**订阅后的数据采集**仍需 cookie（见下节）。

## 部署（dev）

```powershell
pnpm --filter @shanhai/plugins-bili-radar build
node scripts/deploy-plugin-bili-radar.mjs --seed "123456789,示例UP主名,history,mid"
pnpm --filter @shanhai/desktop dev
```

部署脚本做三件事：构建 → 拷贝 `dist + plugin.json` 到 `<dataDir>/plugins/bili-radar/` →
合并 `<dataDir>/plugins/config.json`（dev 的 dataDir 默认 `<repo>/.shanhai-dev`，可用 `--dataDir` 覆盖）。

## 必须配置：登录 Cookie（用于数据采集）

B站风控边界（实测 2026-12，匿名 + buvid3）：

| 链路 | 接口 | 匿名 |
| --- | --- | --- |
| 爆款/回访采样 | `view` | ✅ |
| 博主发现 | `search/type` + `relation/stat` | ✅ |
| 投稿列表（采集主链路） | `arc/search` | ❌ -352 风控，必须登录 |

即发现推荐匿名可用，但**订阅后的定时采集**必须配 cookie：

1. 浏览器登录 B站，打开任意 bilibili 页面，F12 → Network → 任意请求 → 复制完整 Cookie 头
   （必须含 `SESSDATA=...`，通常也带 `buvid3` / `bili_jct`）
2. 粘贴到 `<dataDir>/plugins/config.json`：

```json
{
  "enabled": ["bili-radar"],
  "plugins": {
    "bili-radar": { "cookie": "SESSDATA=xxx; buvid3=xxx", "...": "..." }
  }
}
```

Cookie 只存本地 dataDir，仅随插件请求发往 bilibili.com 域；过期（约每几个月）重新复制即可。
不建议用主力账号，注册一个小号更稳。

## 数据模型与爆款口径

```
creators        订阅（category 垂类 × tier 层级：heads/mid/peers）
contents        发现的投稿（arc/search 最新一页）
metric_samples  采样点（2h/6h/24h/48h/72h 五档年龄锚点；78h 后停止回访）
burst_signals   爆款信号（multiple = views@anchor / 该UP主近 N 条投稿同 anchor 播放中位数）
```

关键口径（为什么是倍数不是绝对量）：千万粉 UP 主随便破百万是基线，50 万粉 UP 主 24h
30 万可能就是爆了。倍数口径在头部/腰部之间可比。

**基线严格同年龄档**：不允许跨档借基线（小档借给大档会虚高误报）。代价是「冷启动期」：
订阅后前 2~3 天，24/48h 档基线未养成时不会产生信号；**72h 档当轮即可出**（存量投稿的
现行播放作为 72 档初始样本）。冷启动期建议多订阅几位，数据养几天再看 `bili_trending_scan`。

## 调度与风控

- 自动采集 timer：`syncIntervalMinutes`（默认 30，≤0 关闭只留手动 `bili_sync`）
- 单轮预算 `requestBudget`（默认 240）耗尽即收口，绝不硬顶
- 请求间隔 1.2~2.2s 随机抖动；-352 / 412 / 429 → 指数退避（60s × 2ⁿ 封顶 15min），
  连续两次风控本轮硬收口
- 数据落 `<dataDir>/plugins/data/bili-radar/`（JSONL，随插件目录走，与内核库隔离）

## 参考：垂类与博主分层（订阅建议）

| tier | 含义 | 建议数量 |
| --- | --- | --- |
| `heads` 头部 | 垂类爆款长什么样的上限参照 | 每垂类 2–3 |
| `mid` 腰部 | 流量真相：单人玩家能分到的流量 | 每垂类 8–12 |
| `peers` 同行 | 已在用 AI 生成内容的账号，观察容纳度与风评 | 每垂类 2–3 |

category 建议值：`history`（历史人物）/ `zhiguai`（志怪故事）/ `ai-story`（AI 内容），可自定义。

> AI生成
