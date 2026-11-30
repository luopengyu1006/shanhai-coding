"""从思源宋体（Noto Serif SC VF）抽出「烛」的字形轮廓，固化成 SVG path。

为什么要有这个脚本
------------------
图标原本用 <text font-family="Source Han Serif SC,..."> 来画「烛」，
但这两个字体在绝大多数开发机上都没装，libvips 会静默回退到某个通用字体，
字形被换掉，图标「烛」就不是设计里的那个「烛」了。

字形一旦固化进 SVG（<path>），就不再需要任何系统字体：
谁构建、哪台机器，产出的图标完全一致。

字体来源
--------
本机 Noto Serif SC 可变字体：
  C:\\Windows\\Fonts\\NotoSerifSC-VF.ttf
若要换字体，改 FONT_PATH 即可；只要是 TrueType/OpenType 变体或静态字体都行。

用法
----
    python packages/desktop/scripts/extract-glyph-paths.py

产物
----
    packages/desktop/resources/icons/glyph-paths.json
        {"<字重>": {"path": "...", "advance": 1000, "upem": 1000}, ...}

只跑一次，产物提交进仓库；日常构建不需要这个脚本，也不需要 fontTools。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

try:
    from fontTools.pens.boundsPen import BoundsPen
    from fontTools.pens.svgPathPen import SVGPathPen
    from fontTools.pens.transformPen import TransformPen
    from fontTools.ttLib import TTFont
    from fontTools.varLib import instancer
except ImportError:  # pragma: no cover
    print("缺少 fontTools：pip install fonttools", file=sys.stderr)
    raise SystemExit(1)

# 可变字体路径（Noto Serif SC，含 wght 轴 200-900）
FONT_PATH = Path(r"C:\Windows\Fonts\NotoSerifSC-VF.ttf")

# 要固化的字与字重
GLYPH = "烛"
WEIGHTS = (500, 600, 700)

# ─── 字在图标 SVG 里的位置（与旧 <text> 版本保持一致） ─────────────────────
#
# 旧的 <text x="0" y="235" font-size="720" text-anchor="middle"> 意味着：
#   * em 方框宽 = font-size = 720，水平居中于 x=0 → em 框左边缘 x = -360
#   * 基线在 y = 235
#
# 字形坐标里 y 向上、SVG 里 y 向下，所以要翻一下：
#   x_svg = 0.72 * x_glyph - 360
#   y_svg = -0.72 * y_glyph + 235
#
# 关键：把变换**烘进路径坐标**而不是写成 SVG transform。
# 那样 stroke-width 就是真正的 SVG 用户单位，不会被 transform 二次缩放，
# 描边粗细在各尺寸档之间才可控。
FONT_SIZE = 720
BASELINE_Y = 235

OUT = (
    Path(__file__).resolve().parents[1]
    / "resources"
    / "icons"
    / "glyph-paths.json"
)


def extract(wght: int, font_path: Path) -> dict:
    """抽出指定字重的字形轮廓（已烘焙到 SVG 最终坐标）。"""
    font = TTFont(str(font_path))
    # 可变字体 → 静态实例；这一步会改写 fvar/gvar，抽出的是真正该字重的骨架
    inst = instancer.instantiateVariableFont(font, {"wght": wght}, updateFontNames=False)
    glyph_set = inst.getGlyphSet()
    glyph_name = inst.getBestCmap()[ord(GLYPH)]

    advance = inst["hmtx"][glyph_name][0]
    upem = inst["head"].unitsPerEm
    scale = FONT_SIZE / upem
    # em 框水平居中于 x=0
    dx = -(advance * scale) / 2

    # x' = xx*x + yx*y + dx ; y' = xy*x + yy*y + dy
    transform = (scale, 0, 0, -scale, dx, BASELINE_Y)

    pen = SVGPathPen(glyph_set)
    glyph_set[glyph_name].draw(TransformPen(pen, transform))

    bounds_pen = BoundsPen(glyph_set)
    glyph_set[glyph_name].draw(TransformPen(bounds_pen, transform))

    return {
        "path": pen.getCommands(),
        "bbox": list(bounds_pen.bounds) if bounds_pen.bounds else None,
        "fontSize": FONT_SIZE,
    }


def main() -> int:
    if not FONT_PATH.exists():
        print(f"找不到字体文件：{FONT_PATH}", file=sys.stderr)
        return 1

    result = {}
    for wght in WEIGHTS:
        data = extract(wght, FONT_PATH)
        result[str(wght)] = data
        print(f"  wght={wght}  bbox={[round(v, 1) for v in data['bbox']]}  pathlen={len(data['path'])}")

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
    print(f"wrote {OUT} ({OUT.stat().st_size / 1024:.1f} KB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
