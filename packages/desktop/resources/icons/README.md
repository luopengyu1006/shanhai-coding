# Icons

`packages/desktop/scripts/build-icon.mjs` 是唯一的生成入口
（`pnpm --filter @shanhai/desktop run build:icon`）：
SVG 源 → sharp 光栅化 → PNG-in-ICO 组装。

## v9：小尺寸重做（照 shanhai-bestiary 的「兽」字印章）

v8 的图标是一张「大图缩小」：外层还有双层铜金回纹框、四角角饰、
印面微纹理、内描素宣细线。这些装饰件在 24px 的任务栏格子里全部糊成一团灰边，
字反而被挤小 —— 这是任务栏 / 托盘图标不清晰的直接原因。

v9 改成（形制对齐 shanhai-bestiary）：

- 只保留「印面 + 字」两层，去掉所有小尺寸必糊的装饰；
- 印面几乎占满画布（`SEAL_FILL 0.995`），字按每档尺寸**填满印面**；
- 每个输出尺寸一档（16 / 20 / 24 / 28 / 32 / 40 / 48 / 56 / 64 / 128 / 256 / 512
  完整梯），各自独立的留白比例 / 笔画加粗量 / 字重 —— 大图粗、小图细，小图不糊；
- 每档先在 4× 分辨率渲染矢量再降采样（lanczos3），小档明显更锐。

## 运行时怎么取图标（关键）

| 场景 | 取哪个 | 为什么 |
| --- | --- | --- |
| 窗口 / 任务栏 / Alt-Tab | `icon.ico` **路径** | Electron 把 ICO 读成位图只会取最大一档（256×256），交给 Windows 自己按任务栏尺寸挑分辨率才够清晰 |
| 托盘 | `icon-32.png` 位图 | 托盘格子只有 16~24px，位图比 ICO 路径更好控 |
| 安装包 / 快捷方式 | `icon.ico` | electron-builder `build.win.icon` |

打包后图标在 `process.resourcesPath/icons`（`extraResources` 拷过去的），
`main.ts` 的 `resolveWindowIcon` / `resolveTrayIcon` 会依次尝试
打包路径 → dev 路径 → 通用 `icon.png`。

### glyph-paths.json —— 固化的字形轮廓

图标上的「烛」字**不是 `<text>`，而是固化下来的字形轮廓 `<path>`**。

原因：`<text font-family="Source Han Serif SC, ...">` 依赖系统字体，
而这个字体在绝大多数开发机上都没装，libvips 会**静默回退**到某个通用字体
（实测：`'Arial'` 和一个不存在的字体名渲染出的像素哈希完全相同），
字形被换掉，图标看着糊、不清晰。

现在字形从 Noto Serif SC（可变字体，wght 200–900）抽出轮廓，
坐标已烘焙到 SVG 最终坐标系，写进 `glyph-paths.json`（约 15 KB）。
**构建时不再需要任何系统字体**，哪台机器产出的图标完全一致。

字重仍是真正的可变字体实例化（wght 500 / 600 / 700），不是描边模拟。

重新生成（只在换字体或改字时才需要）：

```bash
pip install fonttools
python packages/desktop/scripts/extract-glyph-paths.py
```

该脚本依赖本机的 `C:\Windows\Fonts\NotoSerifSC-VF.ttf`；
换字体改脚本顶部的 `FONT_PATH` 即可。
