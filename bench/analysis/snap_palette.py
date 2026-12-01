#!/usr/bin/env python3
"""把 BRAND.md 的品牌色“吸附”成图表可用的标记色（一次性工具，结果写死在 theme.py 里）。

dataviz 方法要求图表里承担“身份”的颜色落在一个明度带内（OKLCH L：浅色 0.43–0.77，
深色 0.48–0.67），太亮的颜色在深色底上会发光、彼此难分。BRAND 的深色主题强调色是给
UI 用的，普遍比这个带更亮。做法（dataviz 的 snap-to-passing）：**保持色相与色度不变，
只把明度收进带内**，再用校验器验证。

用法：python snap_palette.py     （打印吸附后的十六进制值，供人工写入 theme.py）
"""
import math

BRAND_DARK = {"orange": "#FF7A3D", "cyan": "#4FD8EB", "violet": "#9B8CFF", "green": "#3DDC97", "yellow": "#FFC857", "red": "#FF4D6A"}
BRAND_LIGHT = {"orange": "#E85D1F", "cyan": "#0E9FB5", "violet": "#6D5AE6", "green": "#12A66A", "yellow": "#D99A00", "red": "#E11D48"}


def s2lin(c):
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def lin2s(c):
    c = max(0.0, min(1.0, c))
    return 12.92 * c if c <= 0.0031308 else 1.055 * c ** (1 / 2.4) - 0.055


def hex2lin(h):
    h = h.lstrip("#")
    return [s2lin(int(h[i:i + 2], 16) / 255) for i in (0, 2, 4)]


def lin2oklab(r, g, b):
    l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b
    m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b
    s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b
    l, m, s = l ** (1 / 3), m ** (1 / 3), s ** (1 / 3)
    return (0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
            1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
            0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s)


def oklab2lin(L, a, b):
    l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
    m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
    s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3
    return (4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
            -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
            -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s)


def oklch(h):
    L, a, b = lin2oklab(*hex2lin(h))
    return L, math.hypot(a, b), math.degrees(math.atan2(b, a)) % 360


def from_oklch(L, C, H):
    # 色度超出 sRGB 色域时逐步收缩色度（保持色相与明度）
    for _ in range(200):
        a, b = C * math.cos(math.radians(H)), C * math.sin(math.radians(H))
        rgb = oklab2lin(L, a, b)
        if all(-1e-4 <= c <= 1 + 1e-4 for c in rgb):
            return "#" + "".join(f"{round(lin2s(c) * 255):02X}" for c in rgb)
        C *= 0.985
    raise ValueError("out of gamut")


def snap(hexv, lo, hi):
    L, C, H = oklch(hexv)
    L2 = min(max(L, lo), hi)
    return hexv.upper() if abs(L2 - L) < 1e-9 else from_oklch(L2, C, H)


if __name__ == "__main__":
    print("dark  (band 0.48–0.67, target ceiling 0.665):")
    for k, v in BRAND_DARK.items():
        L, C, H = oklch(v)
        s = snap(v, 0.50, 0.665)
        print(f"  {k:7s} brand {v}  L={L:.3f} C={C:.3f} H={H:5.1f}  ->  {s}  L={oklch(s)[0]:.3f} C={oklch(s)[1]:.3f}")
    print("light (band 0.43–0.77):")
    for k, v in BRAND_LIGHT.items():
        L, C, H = oklch(v)
        s = snap(v, 0.45, 0.76)
        print(f"  {k:7s} brand {v}  L={L:.3f} C={C:.3f} H={H:5.1f}  ->  {s}")
