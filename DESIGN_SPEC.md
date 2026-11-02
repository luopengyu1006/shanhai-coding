# 山海烛龙 · 烛照篇 · 界面设计风格与要求

> 本文档是当前项目（`shanhai-coding` / 山海烛龙）界面设计系统的**结构化交付文档**，
> 目标读者：**负责将本套设计迁移/改造到另一个项目的 Agent**。
>
> 阅读完本文档后，Agent 应当能够：
> 1. 重现整套品牌调性、色彩、字体、节奏；
> 2. 用 token + CSS class 双轨实现「同一套视觉、不依赖任何 React 状态」；
> 3. 在新项目里复用这些 className / token 命名（不需要重新造一套）。

---

## 0. 一句话总览

**「山海烛龙 · 烛照篇」**——一套以**玄夜（深色）**为底、以**朱砂为瞳**、以**铜金为器缘**、以**米黄（素宣）为字**、以**青玉为辅**的东方古器风格深色 UI。它拒绝"赛博未来 / 玻璃拟态 / 紫粉渐变"等通用 AI 美学，刻意带有**印章、篆刻、雷纹、山纹、云纹**的纹饰。

项目代号：**zh**（烛 ZHU 龙），所有 CSS 变量与 class 前缀为 `zh-` 或 `--zh-*`。

---

## 1. 设计语言四大基石

| 基石 | 角色 | 体现位置 |
|---|---|---|
| **玄夜** | 背景层（夜身） | 主背景、卡片层、凹陷层 |
| **烛瞳（朱砂）** | 强调 / 行动 / 焦点 | 主按钮、激活态、选中、流光、品牌色 |
| **铜金** | 古器口沿 / 描边 / 描角 / 装饰 | 边框亮线、印章边、面板顶线、雷纹 |
| **素宣（米黄）** | 文字 | 主要文字、Code；禁用纯白 |

辅助：
- **青玉**——次强调（成功 / 完成 / 选中态背景）
- **墨痕**——弱文字 / 占位 / 工具卡
- **山形纹、云纹、雷纹**——SVG data-url 背景，叠加在容器边缘

---

## 2. 主题与色板

### 2.1 双主题

项目以**深色主题为绝对主导**（"夜息"），浅色（"素宣"）仅作**骨架占位**，未来要再扩展。
变量挂在 `:root` 与 `:root[data-theme="dark"]`；浅色骨架挂在 `:root[data-theme="light"]`。

```css
:root,
:root[data-theme="dark"] {
  /* ═══ 玄夜 · 夜身层 ═══ */
  --zh-bg: #0b0c10;            /* 主背景：烛龙夜身 */
  --zh-bg-canvas: #0e1015;     /* 略亮半档：左右栏容器 */
  --zh-bg-elevated: #14171f;   /* 卡片层 */
  --zh-bg-raised: #1c1f29;     /* 悬浮层 */
  --zh-bg-overlay: #232633;    /* hover/active */
  --zh-bg-inset: #08090c;      /* 凹陷层（输入框、terminal 内壁） */
  --zh-bg-sunken: #06070a;     /* dialog 底部动作栏 */

  /* ═══ 烛瞳 · 朱砂强调 ═══ */
  --zh-vermilion: #e23b2b;             /* 朱砂原色 */
  --zh-vermilion-strong: #ff4d36;      /* hover / 印章亮面 */
  --zh-vermilion-deep: #a8291d;        /* 印章深面 */
  --zh-vermilion-soft: rgba(226, 59, 43, 0.14);
  --zh-vermilion-glow: rgba(226, 59, 43, 0.42);
  --zh-vermilion-tint: rgba(226, 59, 43, 0.06);

  /* ═══ 山气 · 青玉 ═══ */
  --zh-jade: #5fa49c;
  --zh-jade-strong: #7ec5bc;
  --zh-jade-soft: rgba(95, 164, 156, 0.16);

  /* ═══ 铜金 · 古器光泽 ═══ */
  --zh-bronze: #b08a55;
  --zh-bronze-strong: #d4af7a;
  --zh-bronze-soft: rgba(176, 138, 85, 0.32);
  --zh-bronze-deep: #6b4f2c;
  --zh-bronze-glow: rgba(232, 192, 122, 0.32);

  /* ═══ 素宣 · 文字 ═══ */
  --zh-ink: #ece4d2;          /* 主文字：米黄，而非死白 */
  --zh-ink-strong: #fffaeb;   /* 标题用更亮的「润白」 */
  --zh-ink-soft: #b6ad9a;     /* 次要 */
  --zh-ink-mute: #7a7466;     /* 三级 / 占位 */
  --zh-ink-dim: #3a352d;      /* 弱边框 */
  --zh-ink-faint: #25221d;    /* 更弱分隔 */

  /* ═══ 状态色（与朱砂同源但语义不同） ═══ */
  --zh-ok: #7ec27a;
  --zh-warn: #e0a23a;
  --zh-err: #e57a6b;
}
```

### 2.2 浅色骨架（仅基础层）

```css
:root[data-theme="light"] {
  --zh-bg: #f4ede0;
  --zh-bg-canvas: #fbf6eb;
  --zh-bg-elevated: #ffffff;
  --zh-bg-raised: #f0e8d8;
  --zh-bg-overlay: #e7dfcd;
  --zh-bg-inset: #ebe2cf;
  --zh-ink: #1f1c16;
  --zh-ink-strong: #0f0d09;     /* 标题用更深的墨色 */
  --zh-ink-soft: #4a4742;
  --zh-ink-mute: #75716a;
  --zh-ink-dim: #c5bfb2;
  --zh-ink-faint: #e3dccd;
}
```

### 2.3 配色要点（迁移时严守）

| 要点 | 说明 |
|---|---|
| **主文字用米黄 `#ece4d2`，不要纯白** | 死白在深底上反差过强、显得"廉价发光"；米黄与朱砂、铜金同源，更协调 |
| **品牌色只一个：朱砂 `#e23b2b`** | 不要让状态色（ok/warn/err）抢朱砂的戏；朱砂 = 强调与行动的唯一来源 |
| **成功用青玉 `#7ec5bc`** | 不要用绿色；同时青玉还承担「选中态背景」 |
| **浅色主题用更深的墨色做标题** | 不是把深色 `#fffaeb` 套浅底，而是反过来用 `#0f0d09`，避免在浅底上发灰 |
| **`color-mix(in srgb, var(--zh-X) N%, transparent)`** | 大量"半透明度 / 蒙版" 派生色都用 `color-mix`，不要写死 rgba |

---

## 3. 排版与字体

### 3.1 字体三族

```css
--zh-font-serif: "Source Han Serif SC", "Noto Serif CJK SC", "Songti SC",
                 "STSong", "SimSun", "Source Han Serif", "Noto Serif", serif;
--zh-font-sans:  "Source Han Sans SC", "Noto Sans CJK SC", "PingFang SC",
                 "Microsoft YaHei", -apple-system, BlinkMacSystemFont,
                 "Segoe UI", sans-serif;
--zh-font-mono:  "Source Han Mono SC", "JetBrains Mono", "Cascadia Code",
                 Consolas, "Source Code Pro", monospace;
```

### 3.2 使用规则

| 用途 | 字体 |
|---|---|
| 标题、品牌名、徽章字、按钮字、印章内的单字 | `--zh-font-serif` |
| 正文、列表、按钮正文（11–14px 中文小字） | `--zh-font-sans`（11px 中文小字号下宋体笔画偏细、衬线对不齐，黑体更稳） |
| 代码、参数、token、token 数、时间、keybind | `--zh-font-mono` |

### 3.3 字号 / 字距 / 字色 节奏

| token | px | 用途 |
|---|---|---|
| 大数字 | 28px serif | 命中率、计刻盘 |
| H1（页面/抽屉标题） | 17–18px serif letter-spacing 0.18–0.4em | "山海" / "篆刻芯片" / "任务"等 |
| eyebrow（小标） | 10–11px serif letter-spacing 0.32em | 状态小字、面板小标、徽章 |
| 正文 | 14px | 消息、列表项 |
| 元信息 | 11–12px | 角色名、时间、参数摘要 |
| 时码/keybind | 10px mono tabular-nums | 时间、token 数、`<kbd>` |

**重要排版密码：所有状态文字、徽章、按钮文字都加 `letter-spacing`（0.12em–0.32em）**——这是"印章刻字感"的核心，不要用紧凑字距。

数字（时间、token、计数器）一律 `font-variant-numeric: tabular-nums`。

---

## 4. 几何与节奏 Token

### 4.1 圆角

```css
--zh-r-1: 4px;   /* 小元素：chip、tab、徽章 */
--zh-r-2: 6px;   /* 中：工具卡、按钮 */
--zh-r-3: 10px;  /* 大：卡片、对话框 */
--zh-r-4: 14px;  /* 特大：抽屉、设置弹窗 */
```

**古器几何：偶数为主、避免过大**——所以没有 8、12，也不上 16+。>14px 就不再"古器"，会显得"圆滑可爱"。

### 4.2 间距

```css
--zh-s-1: 4px;
--zh-s-2: 8px;
--zh-s-3: 12px;
--zh-s-4: 16px;
--zh-s-5: 20px;
--zh-s-6: 24px;
--zh-s-8: 32px;
```

### 4.3 三栏宽度与顶栏

```css
--zh-col-left: 216px;
--zh-col-right: 260px;
--zh-col-collapsed: 52px;
--zh-topbar-h: 56px;
```

### 4.4 动效

```css
--zh-motion-fast: 120ms;
--zh-motion-medium: 220ms;
--zh-motion-slow: 360ms;
--zh-ease: cubic-bezier(0.2, 0.6, 0.2, 1);                /* 默认 ease */
--zh-ease-seal: cubic-bezier(0.34, 1.56, 0.64, 1);         /* 印章/按钮：轻微回弹 */

/* 减少动效：所有时长压到 0 */
@media (prefers-reduced-motion: reduce) {
  :root {
    --zh-motion-fast: 0ms;
    --zh-motion-medium: 0ms;
    --zh-motion-slow: 0ms;
  }
}
```

**回弹曲线 (`--zh-ease-seal`) 是品牌特征**——所有"印章类元素"（按钮、徽章、印章、chip 切换）都用它，普通过渡才用 `--zh-ease`。

### 4.5 阴影

```css
--zh-shadow-1: 0 1px 2px rgba(0, 0, 0, 0.4);
--zh-shadow-2: 0 6px 18px rgba(0, 0, 0, 0.55);
--zh-shadow-3: 0 18px 48px rgba(0, 0, 0, 0.72);
--zh-shadow-seal: 0 0 0 1px rgba(176, 138, 85, 0.4),
                  0 4px 14px rgba(226, 59, 43, 0.32);
--zh-shadow-glow: 0 0 24px rgba(226, 59, 43, 0.28);
```

### 4.6 z-index

```css
--zh-z-base: 0;
--zh-z-banner: 10;
--zh-z-overlay: 100;
--zh-z-dialog: 200;
--zh-z-toast: 300;
```

---

## 5. 装饰图案（SVG data-url）

```css
--zh-pattern-leiwen: url("data:image/svg+xml;utf8,<svg ...雷纹横条...>");
--zh-pattern-yunwen:  url("data:image/svg+xml;utf8,<svg ...云纹...>");
--zh-pattern-shan:    url("data:image/svg+xml;utf8,<svg ...山形...>");
```

**用法规则**：
- `leiwen`（雷纹）：用于顶栏底缘、sidebar 顶部、抽屉顶部的**横向分隔**（高 6–10px，repeat-x，opacity 0.5–0.6）
- `yunwen`（云纹）：用于 body 最底层背景（60×60 平铺，opacity 0.5）
- `shan`（山形）：用于中栏底部、落地感（height 100px，repeat-x，opacity 0.4）

所有图案**只用铜金描边**（`stroke='%23b08a55'`，stroke-opacity 0.06–0.18），不要给填充色。

---

## 6. 整体布局（App Shell）

### 6.1 顶端楣头

```css
.zh-topbar {
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--zh-s-4);
  padding: 0 12px 0 22px;
  height: var(--zh-topbar-h, 56px);
  background: linear-gradient(180deg, var(--zh-bg-elevated), var(--zh-bg));
  border-bottom: 1px solid var(--zh-ink-dim);
  /* 古器口沿 */
  box-shadow:
    inset 0 1px 0 var(--zh-bronze-soft),     /* 顶部一道铜金亮线 */
    inset 0 -1px 0 rgba(0, 0, 0, 0.5);       /* 底部一道暗影 */
}
/* 中央烛瞳辐射辉光 */
.zh-topbar::before {
  content: "";
  position: absolute; left: 50%; top: 0;
  width: 600px; height: 56px;
  transform: translateX(-50%);
  background: radial-gradient(ellipse 50% 100% at 50% 0%,
              rgba(226, 59, 43, 0.32), transparent 70%);
  pointer-events: none; mix-blend-mode: screen;
}
/* 顶部品牌条底部一道雷纹分隔 */
.zh-topbar::after {
  content: "";
  position: absolute; left: 0; right: 0; bottom: -10px; height: 8px;
  background-image: var(--zh-pattern-leiwen);
  background-repeat: repeat-x; opacity: 0.6;
}
```

### 6.2 三栏网格

```css
.zh-app {
  display: grid;
  grid-template-rows: var(--zh-topbar-h, 56px) 1fr;
  height: 100%; width: 100%;
}
.zh-main {
  display: grid;
  grid-template-columns:
    var(--zh-col-left, 216px)        /* 左：会话 / 卷宗 */
    minmax(0, 1fr)                   /* 中：对话 / 工具 */
    var(--zh-col-right, 260px);      /* 右：仪表盘 / Trace */
  transition: grid-template-columns var(--zh-motion-medium) var(--zh-ease);
}
```

### 6.3 响应式断点（用 `:where()` 让密度 token 永远胜过 @media）

```css
/* 默认：三栏 */
.zh-main { grid-template-columns: var(--zh-col-left) minmax(0,1fr) var(--zh-col-right); }

@media (max-width: 1279px) and (min-width: 1024px) {
  .zh-main { grid-template-columns: 0 minmax(0,1fr) var(--zh-col-right); }
  .zh-sidebar--left { display: none; }
}
@media (max-width: 1023px) and (min-width: 768px) {
  .zh-main { grid-template-columns: 0 minmax(0,1fr) 0; }
  .zh-sidebar--left, .zh-sidebar--right { display: none; }
}
@media (max-width: 767px) {
  .zh-main { grid-template-columns: minmax(0,1fr); }
  .zh-sidebar--left, .zh-sidebar--right { display: none; }
}

/* 密度覆盖：用 :where() 把 specificity 压到 0,1,0 */
:where(:root[data-density="wide"]) .zh-main { grid-template-columns: var(--zh-col-left) minmax(0,1fr) var(--zh-col-right); }
:where(:root[data-density="cozy"]) .zh-main { grid-template-columns: 0 minmax(0,1fr) var(--zh-col-right); }
:where(:root[data-density="compact"]) .zh-main { grid-template-columns: 0 minmax(0,1fr) 0; }
:where(:root[data-density="narrow"]) .zh-main { grid-template-columns: minmax(0,1fr); }
```

### 6.4 Sidebar 通用

- 背景：`var(--zh-bg-canvas)`（略亮半档）
- 顶部 6px **雷纹装饰条**（`::before`，opacity 0.5）
- 左 sidebar 右侧一道"印泥边"：`box-shadow: inset -1px 0 0 rgba(176,138,85,.12), 1px 0 0 rgba(0,0,0,.4);`
- 右 sidebar 左侧镜像
- sidebar 标题前一个**朱砂圆点**（6×6，box-shadow 0 0 8px 朱砂）

### 6.5 楣头组件（品牌条）

```css
.zh-brand-mark {
  /* 32×32 朱砂印章作 logo：rotate(-4deg)，圆角 3px（古器方正） */
  display: inline-flex; align-items: center; justify-content: center;
  width: 32px; height: 32px;
  font-family: var(--zh-font-serif); font-size: 14px; font-weight: 600;
  color: #fff5e8;
  background: radial-gradient(120% 120% at 30% 20%,
    var(--zh-vermilion-strong), var(--zh-vermilion) 60%, var(--zh-vermilion-deep));
  border: 1px solid rgba(0,0,0,.35);
  border-radius: 3px;
  transform: rotate(-4deg);
  box-shadow:
    0 0 0 1px rgba(176, 138, 85, 0.4),
    0 4px 14px rgba(226, 59, 43, 0.32),
    inset 0 1px 0 rgba(255, 220, 200, 0.32);
  text-shadow: 0 1px 0 rgba(0, 0, 0, 0.35);
}

.zh-brand-name-zh {
  font-family: var(--zh-font-serif);
  font-size: 18px; font-weight: 500;
  letter-spacing: 0.4em;          /* 朱砂大字，巨型字距 */
  color: var(--zh-vermilion);
  text-shadow: 0 0 16px var(--zh-vermilion-glow);
}
.zh-brand-name-en {
  font-family: var(--zh-font-sans);
  font-size: 9px; letter-spacing: 0.32em; text-transform: uppercase;
  color: var(--zh-ink-mute); margin-top: 2px;
}
```

---

## 7. 通用语汇 · 徽章 / 按钮 / 印章

### 7.1 朱砂印章（class `.zh-seal`）

最小可识别单元。出现在：logo、按钮、徽章、chip 激活态。

```css
.zh-seal {
  display: inline-flex; align-items: center; justify-content: center;
  min-width: 36px; height: 36px; padding: 0 10px;
  font-family: var(--zh-font-serif);
  font-weight: 600; font-size: 12px; letter-spacing: 0.18em;
  color: #fff5e8;
  background: radial-gradient(120% 120% at 30% 20%,
    var(--zh-vermilion-strong), var(--zh-vermilion) 60%, var(--zh-vermilion-deep));
  border: 1px solid rgba(0,0,0,.35);
  border-radius: 3px;                       /* 古器方正，不圆 */
  box-shadow:
    0 0 0 1px rgba(176, 138, 85, 0.4),     /* 铜金外描边 */
    0 4px 14px rgba(226, 59, 43, 0.32),    /* 朱砂影 */
    inset 0 1px 0 rgba(255, 220, 200, 0.32),   /* 顶部高光 */
    inset 0 -2px 0 rgba(0, 0, 0, 0.28);        /* 底部深面 */
  text-shadow: 0 1px 0 rgba(0, 0, 0, 0.35);
  transform: rotate(-2deg);                 /* 印章微微倾斜 */
  transition:
    transform var(--zh-motion-fast) var(--zh-ease-seal),
    box-shadow var(--zh-motion-medium) var(--zh-ease);
  user-select: none;
}
.zh-seal:hover { transform: rotate(0deg) scale(1.04); box-shadow: 0 0 0 1px rgba(255,200,170,.6), 0 6px 22px rgba(226,59,43,.5), inset 0 1px 0 rgba(255,220,200,.4); }
.zh-seal:active { transform: rotate(0deg) scale(0.98); }
```

### 7.2 主按钮（`button.zh-primary`）

```css
button.zh-primary {
  background: linear-gradient(180deg, var(--zh-vermilion-strong), var(--zh-vermilion));
  border-color: var(--zh-vermilion-deep);
  color: #fff5e8;
  font-family: var(--zh-font-serif);
  font-weight: 500;
  letter-spacing: 0.08em;
  box-shadow:
    0 1px 2px rgba(0, 0, 0, 0.5),
    inset 0 1px 0 rgba(255, 220, 200, 0.32);
}
button.zh-primary:hover { background: linear-gradient(180deg, #ff6a52, var(--zh-vermilion-strong)); border-color: var(--zh-vermilion); box-shadow: 0 4px 14px rgba(226,59,43,.4), inset 0 1px 0 rgba(255,220,200,.4); }
```

### 7.3 Ghost 按钮（`button.zh-ghost`）——无边框、悬停浮起

### 7.4 输入元素通用

```css
textarea, input {
  font: inherit; color: var(--zh-ink);
  background: var(--zh-bg-inset);
  border: 1px solid var(--zh-ink-dim);
  border-radius: var(--zh-r-2);
  padding: 10px 12px;
  outline: none;
  transition:
    border-color var(--zh-motion-fast) var(--zh-ease),
    box-shadow var(--zh-motion-fast) var(--zh-ease),
    background var(--zh-motion-fast) var(--zh-ease);
}
textarea:focus, input:focus {
  border-color: var(--zh-vermilion);                 /* 朱砂聚焦边 */
  box-shadow: 0 0 0 3px var(--zh-vermilion-soft);    /* 朱砂光圈 */
}
::selection { background: var(--zh-vermilion-soft); color: var(--zh-ink); }
```

### 7.5 滚动条

```css
::-webkit-scrollbar { width: 8px; height: 8px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: var(--zh-ink-faint); border-radius: 4px; }
::-webkit-scrollbar-thumb:hover { background: var(--zh-ink-dim); }
/* 在中栏消息区，朱砂化滚动条：scrollbar-color: rgba(226,59,43,.32) transparent; */
```

---

## 8. 中栏雕琢（核心 · 重点迁移区）

### 8.1 中栏容器（顶部朱砂辐射 + 底部山纹）

```css
.zh-center {
  display: flex; flex-direction: column; min-height: 0; min-width: 0;
  position: relative; background: var(--zh-bg);
}
.zh-center::before {                               /* 顶部朱砂辐射（晨光开局） */
  content: ""; position: absolute; top: 0; left: 0; right: 0; height: 160px;
  background: radial-gradient(ellipse 60% 100% at 50% 0%,
              rgba(226, 59, 43, 0.16), transparent 70%);
  pointer-events: none; z-index: 0;
}
.zh-center::after {                                /* 底部山纹落地 */
  content: ""; position: absolute; left: 0; right: 0; bottom: 0; height: 100px;
  background-image: var(--zh-pattern-shan);
  background-position: bottom center;
  background-repeat: repeat-x;
  pointer-events: none; opacity: 0.4; z-index: 0;
}
.zh-messages {
  flex: 1; min-height: 0; overflow-y: auto;
  padding: 28px 24px 24px;
  display: flex; flex-direction: column; gap: 22px;
  position: relative; z-index: 1;
  scrollbar-color: rgba(226, 59, 43, 0.32) transparent;
}
```

### 8.2 消息气泡（角色有别）

```css
.message {
  display: flex; gap: 14px; align-items: flex-start;
  max-width: min(880px, 100%); width: 100%;
  margin: 0 auto; position: relative;
}
.message-assistant { animation: zh-msg-in-left 380ms var(--zh-ease) both; }
.message-user { flex-direction: row-reverse; animation: zh-msg-in-right 380ms var(--zh-ease) both; }
.message-system { max-width: 880px; margin: 6px auto; flex-direction: column; align-items: center; animation: zh-msg-in-fade 320ms var(--zh-ease) both; }
.message-tool { max-width: 100%; flex-direction: column; align-items: stretch; animation: zh-msg-in-tool 280ms var(--zh-ease) both; }

/* 消息之间的分隔线（极淡） */
.zh-messages > .message + .message::before {
  content: ""; position: absolute;
  left: 20%; right: 20%; top: -11px; height: 1px;
  background: linear-gradient(90deg, transparent, var(--zh-ink-faint), transparent);
  pointer-events: none;
}
```

#### 头像（篆体单字印章）

- `sender-avatar` 通用：40×40 圆，bg `--zh-bg-raised`，border `--zh-ink-dim`，内部一道铜金 `::after` 描边
- hover 时 `transform: rotate(-3deg) scale(1.04);`（轻微回弹）
- 用户头像：朱砂径向渐变，圆角不破；字色 `#fff5e8`，text-shadow
- 助手头像：玉环（朱砂描边，bg `--zh-bg-raised`），字色 `--zh-vermilion`
- 工具头像：墨色印章（`linear-gradient(180deg, --zh-ink-soft, #6e695b)`）
- 系统头像：隐藏

#### 气泡（按角色）

- **助手 = 素宣**：`bg = linear-gradient(180deg, rgba(176,138,85,.04), transparent 30%), var(--zh-bg-elevated)`；字色 `--zh-ink`；serif
- **用户 = 朱砂印纸**：`bg = radial-gradient(...)+ linear-gradient(180deg, --zh-vermilion, --zh-vermilion-deep)`；字色 `#fff5e8`；letter-spacing 0.04em；text-shadow
- **工具 = 墨色虚框**：`bg = var(--zh-bg-inset)`；border `1px dashed var(--zh-ink-mute)`；border-radius `var(--zh-r-2)`；mono
- **系统 = 极淡横排**：透明 bg、无 border、italic；左右各加一道铜金短线（`::before / ::after`）；letter-spacing 0.24em

#### Message meta（hover 才浮现）

```css
.message-meta {
  display: flex; align-items: center; gap: 12px;
  font-family: var(--zh-font-serif); font-size: 11px;
  color: var(--zh-ink-mute); letter-spacing: 0.16em;
  padding: 0 4px;
  opacity: 0; transform: translateY(-2px);
  transition: opacity var(--zh-motion-medium) var(--zh-ease), transform var(--zh-motion-medium) var(--zh-ease);
}
.message:hover .message-meta, .message:focus-within .message-meta { opacity: 1; transform: translateY(0); }
```

#### 流式呼吸圆点（三个朱砂点错峰）

```css
.streaming-dots > span {
  width: 5px; height: 5px; border-radius: 50%;
  background: var(--zh-vermilion);
  box-shadow: 0 0 6px var(--zh-vermilion-glow);
  animation: zh-streaming-dot 1.4s var(--zh-ease) infinite;
}
.streaming-dots > span:nth-child(1) { animation-delay: 0ms; }
.streaming-dots > span:nth-child(2) { animation-delay: 160ms; }
.streaming-dots > span:nth-child(3) { animation-delay: 320ms; }
@keyframes zh-streaming-dot {
  0%, 80%, 100% { opacity: 0.2; transform: translateY(0); }
  40%           { opacity: 1;   transform: translateY(-2px); }
}
```

#### 流式消息：顶部一道朱砂流光（`zh-progress-shimmer`）

```css
@keyframes zh-progress-shimmer {
  0%   { transform: translateX(-120%); }
  100% { transform: translateX(120%); }
}
.message-assistant[data-streaming="true"] .text {
  border-color: var(--zh-vermilion);
  box-shadow: 0 0 0 1px var(--zh-vermilion-soft), 0 4px 16px rgba(226, 59, 43, 0.18), inset 0 1px 0 rgba(176, 138, 85, 0.12);
  position: relative; overflow: hidden;
}
.message-assistant[data-streaming="true"] .text::after {
  content: ""; position: absolute; top: 0; left: 0; right: 0; height: 1px;
  background: linear-gradient(90deg, transparent, var(--zh-vermilion), transparent);
  animation: zh-progress-shimmer 2.4s var(--zh-ease) infinite;
}
```

#### 应答完成：右下角朱砂印条

```css
.message-seal-end {
  display: inline-block;
  width: 4px; height: 22px; margin-left: 10px;
  background: radial-gradient(120% 120% at 30% 20%, var(--zh-vermilion-strong), var(--zh-vermilion) 60%, var(--zh-vermilion-deep));
  border-radius: 2px; vertical-align: middle;
  box-shadow: 0 0 6px var(--zh-vermilion-glow);
  transform: rotate(2deg); animation: zh-fade-up-stagger 320ms var(--zh-ease) both;
}
```

### 8.3 输入框（砚台）

```css
.input-box-frame {
  position: relative; padding: 4px;
  border-radius: var(--zh-r-3);
  background: var(--zh-bg-inset);          /* 凹陷感：输入框底比卡片更暗 */
  border: 1px solid var(--zh-ink-dim);
  box-shadow:
    inset 0 2px 10px rgba(0,0,0,.45),      /* 内壁深陷 */
    inset 0 1px 0 rgba(176,138,85,.06),    /* 顶部一道铜金 */
    0 1px 0 rgba(176,138,85,.12);          /* 底部一道铜金 */
}
.input-box-frame:focus-within {                              /* focus = 朱砂光 */
  border-color: var(--zh-vermilion);
  box-shadow:
    inset 0 2px 10px rgba(0,0,0,.4),
    0 0 0 3px var(--zh-vermilion-soft),
    0 0 24px rgba(226, 59, 43, 0.18);
}
/* 四角铜金描角（古器包镶） */
.input-box-corner { position: absolute; width: 10px; height: 10px; border-color: var(--zh-bronze); border-style: solid; pointer-events: none; }
.input-box-corner-tl { top:2px; left:2px; border-width:1px 0 0 1px; border-top-left-radius: var(--zh-r-3); }
.input-box-corner-br { bottom:8px; right:8px; border-width:0 1px 1px 0; border-bottom-right-radius: var(--zh-r-3); }
.input-box-frame:focus-within .input-box-corner { border-color: var(--zh-vermilion-strong); }
```

#### 发送 / 中断按钮（篆体单字印章）

```css
.zh-seal-button, .zh-stop {
  position: relative; display: inline-flex; align-items: center; gap: 8px;
  padding: 4px 14px 4px 6px;
  font-family: var(--zh-font-serif); font-size: 12px; font-weight: 500;
  letter-spacing: 0.18em;
  background: transparent; border: none; cursor: pointer; border-radius: 4px;
}
/* 「御」印章（发送）—— 朱砂 */
.zh-seal-button-mark { width: 36px; height: 36px; ...同 .zh-seal... }
.zh-seal-button:hover .zh-seal-button-mark { transform: rotate(0deg) scale(1.05); ... }
.zh-stop-mark { /* 「止」墨印 —— 墨色 linear-gradient(180deg, --zh-ink-soft, #6e695b) */ }
.zh-stop { animation: zh-pulse-glow 1.6s var(--zh-ease) infinite; }   /* 中断状态：墨印呼吸 */
```

### 8.4 工具卡（折叠 / 状态徽章）

```css
.tool-card {
  position: relative;
  background: var(--zh-bg-elevated);
  border: 1px solid var(--zh-ink-dim);
  border-radius: var(--zh-r-2); font-size: 12px; overflow: hidden;
  box-shadow: var(--zh-shadow-1), inset 0 1px 0 rgba(176,138,85,.1);
  animation: zh-msg-in-tool 320ms var(--zh-ease) both;
  transition: border-color var(--zh-motion-fast) var(--zh-ease),
              transform var(--zh-motion-fast) var(--zh-ease);
}
.tool-card:hover { border-color: var(--zh-ink-mute); transform: translateX(2px); }
/* 顶部铜金描边 */
.tool-card::before {
  content: ""; position: absolute; top: 0; left: 12px; right: 12px; height: 1px;
  background: linear-gradient(90deg, transparent, var(--zh-bronze) 50%, transparent);
  opacity: 0.4;
}
```

#### 状态徽章（22×22 / 颜色 + 字符）

```css
.tool-status-badge {
  display: inline-flex; align-items: center; justify-content: center;
  width: 22px; height: 22px; border-radius: 4px;
  background: var(--zh-bg-raised); border: 1px solid var(--zh-ink-dim);
  font-size: 11px; font-family: var(--zh-font-mono);
}

/* 状态 → 颜色 */
.tool-card[data-status="succeeded"] .tool-status-badge { background: rgba(126,194,122,.16); border-color: var(--zh-ok); color: var(--zh-ok); }
.tool-card[data-status="failed"] .tool-status-badge { background: var(--zh-vermilion-tint); border-color: var(--zh-vermilion); color: var(--zh-vermilion); }
.tool-card[data-status="running"] .tool-status-badge { background: rgba(224,162,58,.16); border-color: var(--zh-warn); color: var(--zh-warn); }
.tool-card[data-status="running"] .tool-status-glyph { animation: zh-spin 1.4s linear infinite; }
.tool-card[data-status="awaiting_permission"] .tool-status-badge { animation: zh-pulse-glow 1.6s var(--zh-ease) infinite; }
.tool-card[data-status="externalized"] .tool-status-badge { background: rgba(95,164,156,.16); border-color: var(--zh-jade); color: var(--zh-jade-strong); }
```

#### 工具名 / 参数 / 时长

```css
.tool-name {    /* 朱砂小药丸 */
  font-family: var(--zh-font-mono); font-weight: 500; color: var(--zh-vermilion);
  font-size: 12px; padding: 2px 8px;
  background: var(--zh-vermilion-tint);
  border: 1px solid rgba(226, 59, 43, 0.24);
  border-radius: 3px;
}
.tool-args { color: var(--zh-ink-mute); font-family: var(--zh-font-mono); font-size: 11px; letter-spacing: 0.02em; text-overflow: ellipsis; }
.tool-status-text { font-family: var(--zh-font-serif); font-size: 11px; letter-spacing: 0.16em; color: var(--zh-ok); }
.tool-duration { font-family: var(--zh-font-mono); font-size: 10px; font-variant-numeric: tabular-nums; padding-left: 6px; border-left: 1px solid var(--zh-ink-faint); }
```

### 8.5 仪表盘（计刻盘）

```css
.dashboard-progress {                           /* 进度条 */
  position: relative; height: 6px;
  background: var(--zh-bg-inset); border-radius: 3px; overflow: hidden;
  box-shadow: inset 0 1px 2px rgba(0,0,0,.5), inset 0 1px 0 rgba(176,138,85,.06);
}
.dashboard-progress-bar {
  height: 100%; border-radius: 3px;
  background: linear-gradient(90deg,
    var(--zh-vermilion-deep), var(--zh-vermilion), var(--zh-vermilion-strong));
  box-shadow: 0 0 8px var(--zh-vermilion-glow),
              inset 0 1px 0 rgba(255, 220, 200, 0.32);
  transition: width 600ms var(--zh-ease); overflow: hidden;
}
.dashboard-progress-bar::after {               /* 流光 */
  content: ""; position: absolute; inset: 0;
  background: linear-gradient(90deg, transparent, rgba(255,220,200,.5), transparent);
  animation: zh-progress-shimmer 2.4s var(--zh-ease) infinite;
}
.dashboard-progress[data-state="critical"] .dashboard-progress-bar { animation: zh-pulse-glow 1.4s var(--zh-ease) infinite; }

.dashboard-stat-big-num {                       /* 命中率：篆体大字 */
  font-family: var(--zh-font-serif); font-size: 28px; font-weight: 500;
  color: var(--zh-vermilion); font-variant-numeric: tabular-nums;
  letter-spacing: 0.04em; text-shadow: 0 0 12px var(--zh-vermilion-glow);
  line-height: 1;
}
```

### 8.6 Markdown 渲染（`.zh-md-*`）

- 字号 14px / line-height 1.78 / serif
- 段距 8–14px
- H1：20px + `border-bottom: 1px solid color-mix(in srgb, --zh-vermilion 50%, transparent)`
- H2：18px + `border-bottom: 1px solid color-mix(in srgb, --zh-bronze-strong 40%, transparent)`
- H3：16px 铜金
- 行内 code：mono / jade 染色 / bg-inset
- pre：墨色虚框 + 等宽 + 淡 jade 描边
- ul/ol：列表符号用 `--zh-bronze-strong`，数字用 `tabular-nums`
- blockquote：左侧 3px 朱砂竖条 + 6% 朱砂底
- hr：铜金渐变横线
- 链接：`--zh-vermilion-strong`，下划线 50% 朱砂
- 表格：表格边框用 bronze，th 用 bronze-strong + serif，偶数行底色用 inset
- 用户气泡内的 Markdown 全部反白（`#fff5e8`）

### 8.7 Run Bubble（v1.83+ assistant 主气泡）

- 主气泡带 `border-left: 2px solid jade`（完成时改 bronze，失败时改 vermilion-strong）
- `data-run-status="running"` 时整段加 jade 6% 顶到底渐变
- 折叠块：思考过程 / 运行过程两个 `<details>`，summary 用 serif + 0.32em letter-spacing + glyph
- 错误块：朱砂左竖条 + 朱砂底

---

## 9. 左栏 · 卷宗（session list）

```css
.zh-session-item {
  position: relative; padding: 12px 42px 12px 16px;
  border-radius: var(--zh-r-2); cursor: pointer;
  background: transparent; border: 1px solid transparent;
}
.zh-session-item::before {                     /* 卷宗脊 */
  content: ""; position: absolute; left: 2px; top: 12px; bottom: 12px;
  width: 2px; background: var(--zh-ink-faint);
  transition: background var(--zh-motion-fast) var(--zh-ease);
}
.zh-session-item:hover { background: rgba(176,138,85,.05); border-color: var(--zh-ink-dim); }
.zh-session-item:hover::before { background: var(--zh-bronze); }
.zh-session-item[data-active="true"] {
  background: linear-gradient(90deg, var(--zh-vermilion-soft), transparent 80%), var(--zh-bg-raised);
  border-color: rgba(226,59,43,.32);
}
```

---

## 10. 抽屉 / 弹窗

### 10.1 抽屉（任务 `.zh-drawer`）

- 默认从左侧滑入（不挡左栏，避免双 sidebar 冲突）
- 宽度 380px（窄屏 100vw）
- 顶部 6px 雷纹
- 标题 serif 14px letter-spacing 0.32em，朱砂 + 朱砂辉光
- 关闭按钮：圆，悬停朱砂化

### 10.2 设置弹窗（`.zh-settings-card`）

- 720px / 96vw，高度 `clamp(560px, 80vh, 760px)`
- `::before` 顶部一道铜金亮线（left/right 12px）
- `::after` 中央上方一道朱砂辐射辉光
- `padding: 18px 24px 14px` head；tabs 上有 6px gap，激活态是**朱砂印 chip**
- 入场：scale(0.98) → scale(1)，220ms

### 10.3 通用 Modal 视觉签名（任何 dialog 都要带）

```css
.modal-card {
  position: relative;
  background: var(--zh-bg-elevated);
  border: 1px solid var(--zh-ink-dim);
  border-radius: var(--zh-r-3);
  box-shadow:
    var(--zh-shadow-3),
    inset 0 1px 0 rgba(176, 138, 85, 0.18);     /* 顶部铜金高光线 */
}
/* 顶部铜金亮线（12px 内缩） */
.modal-card::before {
  content: ""; position: absolute; top: 0; left: 12px; right: 12px; height: 1px;
  background: linear-gradient(90deg, transparent, var(--zh-bronze) 20%, var(--zh-bronze-strong) 50%, var(--zh-bronze) 80%, transparent);
  opacity: 0.8;
}
/* 中央上方烛瞳辉光 */
.modal-card::after {
  content: ""; position: absolute; left: 50%; top: -40px;
  width: 320px; height: 80px; transform: translateX(-50%);
  background: radial-gradient(ellipse 50% 100% at 50% 100%, rgba(226,59,43,.3), transparent 70%);
  pointer-events: none;
}
/* 遮罩 */
.overlay {
  position: fixed; inset: 0;
  background: rgba(0, 0, 0, 0.78);
  backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px);
  animation: zh-overlay-in 220ms var(--zh-ease);
}
```

---

## 11. Panel 通用（task / dashboard-v2 / mcp / skills / trace / permission-rules）

- 入场动画：`zh-panel-in` 320ms（translateY 6 → 0）
- 标题区 eyebrow：10–11px serif / 0.32em letter-spacing / 铜金细线 `::before`（10×1px 渐变）
- 状态徽章：左侧 2px 朱砂条；status 色（ok=jade、warn=琥珀、fail=vermilion）
- 数据 stagger 入场：`nth-child(1/2/3)` 依次 0/60/120ms 延迟

---

## 12. 全局 Reset 关键条款

```css
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body, #root { height: 100%; width: 100%; overflow: hidden; }
html body {
  font-family: var(--zh-font-sans);
  font-size: 14px; line-height: 1.55;
  color: var(--zh-ink); background: var(--zh-bg);
  -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale;
  text-rendering: optimizeLegibility;
  font-feature-settings: "ss01", "ss02";
}

/* ═══ 玄夜 · 全局底纹 ═══
   · 顶部一道朱砂辐射（烛瞳开局）
   · 底部一道山纹装饰
   · 通体极淡的云纹底 */
body::before {
  content: ""; position: fixed; inset: 0;
  background:
    radial-gradient(ellipse 60% 40% at 50% 0%, rgba(226, 59, 43, 0.16), transparent 60%),
    linear-gradient(180deg, rgba(176, 138, 85, 0.04) 0%, transparent 30%),
    var(--zh-bg);
  pointer-events: none; z-index: 0;
}
body::after {
  content: ""; position: fixed; inset: 0;
  background-image: var(--zh-pattern-yunwen);
  background-size: 60px 60px; pointer-events: none; z-index: 0;
  opacity: 0.5;
}
```

---

## 13. 动效库（必备）

| 名称 | 用途 | 时长 / 曲线 |
|---|---|---|
| `zh-msg-in-left / -right` | 消息入场（助理 / 用户） | 380ms ease |
| `zh-msg-in-fade` | 系统消息 / tool 展开 | 320/280ms ease |
| `zh-msg-in-tool` | 工具消息入场 | 280ms ease |
| `zh-streaming-dot` | 三点朱砂流式呼吸 | 1.4s ease infinite，错峰 |
| `zh-progress-shimmer` | 流光 / 进度条光带 | 2.4s ease infinite |
| `zh-pulse-glow` | 朱砂光晕脉冲（focus、警告） | 1.4–1.6s ease infinite |
| `zh-fade-up-stagger` | 行级 stagger 入场（0/60/120ms） | 320–360ms ease |
| `zh-spin` | 旋转（spinner） | 1.4s linear infinite |
| `zh-candle-pulse` | 烛灯脉冲（中栏顶部用） | 2s ease infinite |
| `zh-overlay-in` | overlay/dialog 透明度淡入 | 220ms ease |
| `zh-dialog-in` | dialog 缩放淡入（translateY 12 + scale 0.98 → 1） | 280ms ease |
| `zh-pane-in` | 设置 tab 内 pane 切换 | 220ms ease |
| `zh-spin-yolo` | YOLO 旋转 | 1s linear infinite |

---

## 14. 关键原则 · 一页速查

1. **唯一品牌色是朱砂**——状态色均与它同源但不抢戏；成功用青玉、错误仍可回到朱砂。
2. **文字三色够用**：米黄（主） / 雾米黄（次） / 灰米黄（弱）。**禁止纯白** `#fff`，用 `#fffaeb`（润白）和 `#fff5e8`（朱砂底上的字）。
3. **印章永远倾斜**（`rotate(-2deg)~rotate(-4deg)`），hover 归正 + scale 1.04–1.06，用 `--zh-ease-seal` 回弹曲线。
4. **所有小字都加大字距**（0.12–0.32em letter-spacing），营造"刻字感"。
5. **数字一律 `font-variant-numeric: tabular-nums`**。
6. **慎用阴影**：深色 + 半透明铜金/朱砂描边 + 内嵌高光线 > 阴影。阴影仅出现在 modal/弹窗。
7. **「半透明派生色」永远用 `color-mix(in srgb, var(--zh-X) N%, transparent)`**，不要堆 rgba。
8. **尊重 `prefers-reduced-motion`** —— 所有 motion token 压到 0；过渡直接消失。
9. **所有装饰靠 `::before` / `::after`**：顶部铜金亮线、底部雷纹、烛瞳辉光、朱砂印章——绝不堆 DOM。
10. **z-index 用语义 token**（`--zh-z-banner/overlay/dialog/toast`），不接受任意数字。
11. **class 前缀一律 `zh-`，token 一律 `--zh-*`**—— 迁移到其他项目时直接保留前缀即可。

---

## 15. 迁移作业清单（给接收方 Agent）

> 接收方拿到本文件后，建议按以下顺序落地：

1. **复制 token**：把 §2/§4 整段变量（颜色、字号、圆角、间距、动效、阴影、z-index、字体）放进新项目的 `:root` 和 `tokens.css / tokens.ts`。
2. **复制装饰图案**：把 §5 的 leiwen/yunwen/shan 三个 SVG data-url 放进同一个文件。
3. **复制全局 reset**：把 §12 的 `body::before / body::after` 全局底纹、字体渲染优化、滚动条样式搬过去——上电即可看到"夜身 + 烛瞳辐射 + 云纹底"三件套。
4. **搬 App Shell**：把 §6 的 `.zh-app / .zh-topbar / .zh-brand-mark / .zh-main / .zh-sidebar / .zh-sidebar--left / .zh-sidebar--right` 这套骨架搬过去，包括顶栏中央朱砂辐射、底部雷纹、断点与密度 token。
5. **搬三件套组件**：
   - `.zh-seal`（朱砂印章，最小可识别单元）；
   - `button.zh-primary` / `button.zh-ghost`；
   - `textarea, input` + focus 朱砂光圈。
6. **搬中栏雕琢**：§8.1 容器 + §8.2 气泡（avatar / 文本 / 流式 / 应答完成印条）+ §8.3 输入框（砚台、四角铜金）+ §8.4 工具卡 + §8.5 仪表盘进度条。
7. **搬 Modal 视觉签名**：§10.3 的 `.modal-card` / `.overlay`——任何 dialog/drawer/popover 都要带"顶部铜金亮线 + 中央烛瞳辉光 + 模糊暗化遮罩"。
8. **搬动效库**：把 §13 全部 `@keyframes` 放进 `keyframes.css`。
9. **保留所有 `zh-` 前缀**——这样在做"局部样式覆盖 / 主题切换"时，命名不会撞车。
10. **如需浅色主题**：先把深色跑通，浅色仅基础层覆盖（见 §2.2），其余装饰在浅色上需要重新调透明度和字色——这是后续工作，不在本套迁移内。

---

## 16. 已注册的视觉特征清单（用于 QA / 视觉验收）

迁移完成后，下列"指纹"在新项目里必须被肉眼一眼识别：

| 特征 | 出现位置 |
|---|---|
| **深色背景下印着朱砂印章、刻满铜金描边** | 全局 |
| **印章永远微微倾斜，hover 归正带轻微回弹** | 按钮 / chip / 头像 / logo |
| **焦点环是朱砂色而非蓝色** | 所有输入元素 |
| **顶栏中央一道朱砂辐射辉光，底部一道雷纹** | topbar |
| **中栏顶部一道朱砂辐射、底部一道山形纹** | 消息区 |
| **sidebar 顶部一道雷纹** | 左右 sidebar / 抽屉 |
| **消息气泡：助手 = 米黄素宣；用户 = 朱砂印纸** | 中栏 |
| **输入框是"砚台"：凹陷底 + 四角铜金描角，focus 朱砂光** | 输入区 |
| **三栏布局（216 / 1fr / 260）** | 桌面布局 |
| **状态徽章带左侧 2px 朱砂条** | 工具卡 / 面板 |
| **进度条是朱砂渐变 + 流光** | 仪表盘 |
| **弹窗顶部一道铜金亮线、上方一道朱砂辉光** | 任何 modal |
| **文字极少纯白，多数带米黄；小字大字距；数字等宽** | 全局排版 |
| **`zh-` 前缀、`--zh-*` token、`zh-pattern-*` 装饰** | 命名 |

——以上十六条任一缺失，都视为"山海烛龙"视觉气质丢失，需回头补齐。

---

*——文档结束。给接收方 Agent：直接复制 §2 / §4 / §5 / §12 / §13 五段即可获得 80% 的视觉气质，其余按清单顺序补。*
