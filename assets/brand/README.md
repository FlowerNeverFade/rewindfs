# RewindFS 品牌资产

所有交付物（网页、PPT、文档、视频）共用这一套，不要各画各的。规范见 `docs/BRAND.md`。

图形：一条**逆时针的圆弧箭头**（时间回溯）包住两个向左的实心三角 **◀◀**（倒带键）；
右侧那个三角半透明，表示“叠在后面的旧版本层”。几何的唯一来源是 `web/src/brand/logo.ts`，
本目录由 `web/scripts/make-brand.mjs` 生成（`cd web && npm run brand`），请勿手改。

## 文件

| 文件 | 内容 | 用在哪里 |
|---|---|---|
| `logo.svg` | 彩色徽标：深色圆角底 + 渐变图形 | 头像、封面角标、任意底色都能用 |
| `logo-mark.svg` | 仅图形，主渐变（#FF7A3D → #FFB86B），透明底 | **深色**背景（网页、PPT、视频） |
| `logo-mark-light.svg` | 仅图形，浅色主题主色 #E85D1F，透明底 | **白色**背景（Word 文档、打印） |
| `logo-mono.svg` | 单色（#111827），透明底 | 黑白打印、水印 |
| `logo-mono-white.svg` | 单色（白），透明底 | 深色底上的单色场合 |
| `wordmark.svg` | 图形 + “RewindFS”字标（Rewind 正文字重，FS 主色加粗） | 深色背景 |
| `wordmark-light.svg` | 同上，深色文字 | 白色背景 |
| `lockup-cn.svg` / `lockup-cn-light.svg` | 图形 + RewindFS + “溯时文件系统” | 封面、片头、文档首页 |
| `favicon.svg` / `favicon.ico` | 小尺寸专用（弧线更粗，16px 可辨认） | 浏览器标签 |
| `png/*.png` | 以上各项的位图（透明底；图形 512px，字标 1200px 宽） | 不支持 SVG 的场合（python-pptx、视频剪辑） |

字标里的文字都已转成轮廓（Inter Medium / ExtraBold、Noto Sans SC Medium），不依赖任何已安装字体。

## 使用约定

- 留白：四周至少留出图形宽度的 1/4。最小尺寸：图形 16px，字标高度 20px。
- 不要拉伸、旋转、改色、加阴影或描边；深色底用彩色 / 白色版本，浅色底用 `-light` 或 `-mono` 版本。
- 颜色、字体、视觉母题（时间轴、版本叠层、数据块、逆时针弧线）见 `docs/BRAND.md` 第 3–5 节。
