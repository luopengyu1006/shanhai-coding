---
name: skin-design
description: 设计山海烛龙皮肤配色方案的指南——何时用 generate_skin、配色规则、token 约束、迭代调整流程
whenToUse: 用户要求"设计皮肤"、"换个配色风格"、"生成主题"时加载本 skill
whenNotToUse: 不需要设计新皮肤时；直接操作已有皮肤用 save_skin / list_skins
---

# 皮肤设计指南

## 工作流

1. 用户描述想要的风格 → 调用 `generate_skin(description="...")`
2. 工具返回配色 prompt → 你据此生成 token JSON（只输出 JSON，不要其他文字）
3. 调用 `save_skin(name="皮肤名", tokens={...})` 保存
4. 告诉用户"皮肤已保存，可在设置→皮肤中预览和应用"

## 迭代调整

用户对预览不满意时：
1. 调用 `generate_skin(description="...", current_tokens={当前预览值}, feedback="用户反馈")`
2. 工具返回调整 prompt → 你生成调整后的完整 token JSON
3. 调用 `save_skin` 保存调整后的皮肤

## 可用 CSS 变量

只修改以下颜色变量，圆角/间距/动效/阴影/字体保持默认：

| 变量 | 说明 |
|------|------|
| `--zh-bg` | 主背景 |
| `--zh-bg-canvas` | 左右栏容器 |
| `--zh-bg-elevated` | 卡片层 |
| `--zh-bg-raised` | 悬浮层 |
| `--zh-bg-overlay` | hover/active |
| `--zh-bg-inset` | 凹陷层（输入框） |
| `--zh-bg-sunken` | dialog 底部 |
| `--zh-vermilion` | 朱砂品牌色（唯一强调色） |
| `--zh-vermilion-strong` | hover/亮面 |
| `--zh-vermilion-deep` | 深面 |
| `--zh-jade` | 青玉（成功/选中） |
| `--zh-jade-strong` | 青玉亮面 |
| `--zh-bronze` | 铜金（描边/装饰） |
| `--zh-bronze-strong` | 铜金亮面 |
| `--zh-ink` | 主文字（米黄，非纯白） |
| `--zh-ink-strong` | 标题文字 |
| `--zh-ink-soft` | 次要文字 |
| `--zh-ink-mute` | 三级/占位 |
| `--zh-ink-dim` | 弱边框 |
| `--zh-ink-faint` | 更弱分隔 |
| `--zh-ok` | 成功色 |
| `--zh-warn` | 警告色 |
| `--zh-err` | 错误色 |

## 设计约束

1. **朱砂是唯一品牌强调色**——不要用其他颜色做按钮/焦点/激活态
2. **文字用米黄调**——不要用纯白 `#fff`，用 `#ece4d2` 或更暗的米黄
3. **背景层次**——`--zh-bg` 到 `--zh-sunken` 应从亮到暗递进
4. **成功色用青玉调**——不要用绿色
5. **rgba 派生色**——soft/glow/tint 可由基础色推导，只需输出基础色值
6. **颜色格式**——只用 hex（`#0b0c10`）或 rgb/rgba（`rgba(226,59,43,0.14)`）

## 输出格式

只输出 JSON，不要其他文字：

```json
{
  "--zh-bg": "#0b0c10",
  "--zh-vermilion": "#e23b2b",
  "--zh-ink": "#ece4d2"
}
```
