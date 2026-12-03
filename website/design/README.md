# JellIt 外观制品 · bee7e7b

来源：[PlutoKeating/PlutoKeating `bee7e7bd17dbdf5f2da674034c3d5265c735d0a2`](https://github.com/PlutoKeating/PlutoKeating/tree/bee7e7bd17dbdf5f2da674034c3d5265c735d0a2/Quetzalcoatl%20design%20system)。`design/bee7e7b/` 保留原始 CSS 引用链、光效脚本、字体与 OFL 许可证；`upstream.sha256` 锁定逐文件摘要。官网使用静态暮光，不加载滚动脚本。管理页把同版样式、字体和主题脚本嵌进 HTML，因此不依赖 Pages 或新增 Worker 路由。Flutter 调用从同版色值生成的 Material 语义映射，保留系统字体和平台控件。

从仓库根目录重建，无需上游工作区、网络或 Node 依赖：

```sh
(cd website/design/bee7e7b && sha256sum -c ../upstream.sha256)
python3 website/design/build.py
git diff --exit-code -- backend/src/routes/admin-theme.generated.json frontend/lib/core/theme/palette.g.dart
```

官网默认 `dark`。日月按钮在当前文档切换 `dark` / `light`，在首屏渲染前恢复 `jellit.theme.v1`；旧浅色偏好会写回 `light`。无法使用本地存储时，本页仍可切换。无主题专页。管理页和原生客户端沿用独立的已锁定制品。

官网 CSS 入口是 `src/family.css`，只引入上游的共同样式，跳过上游的另一套排版。`src/light.css` 只设置根节点的颜色值与 `color-scheme`；字型、渐变位置、遮罩、透明度、滤镜和间距均取深色基准。完整上游套件仍用于重建管理页和客户端，不整包放入 Pages。

## 官网排版

官网用随库固定版本的 `.qz-nav`、`.qz-container`、`.qz-display`、`.qz-lead`、`.qz-section` 和 `.qz-rail`。Tailwind reset 在 family 层之前，避免取消标题字号、容器内边距和段间距。单行导航高 80px；桌面根字号 17.5px，≤720px 为 16px；深色首页标题在 390 / 1440px 视口为 48 / 86.4px、字重 500。演示横向两栏，在 ≤900px 堆叠。首页唯一实心主入口通往 `/app`，次链接进入功能说明；导航保留下载入口。

公开页面共享 1320px 导航与页脚容器。导航依次为亮点、下载、语言切换、明暗切换；320px 宽时整组移至品牌下方。页脚的三个英文链接分别指向 `/about`、`/terms` 和 `/privacy`。条款页引用仓库 `LICENSE`，链接到固定版本的 AGPL-3.0 原文。`/app` 使用独立外壳。

下载页只从同源公开发行清单选择 `purpose=install` 的 APK；稳定版缺 APK 时明确回退预览版。AAB 是归档/Play 上传资产，不显示商店分发区，也不生成公共下载链接。

## 官网验收

从 `website/` 运行 `npm ci && npm test && npm run lint && npm run build:pages`，再启动 `npm run preview -- --port 4173`。另一个终端运行：

```sh
npx playwright install chromium
npm run test:theme
```

`SITE_URL` 可指定正式域或其他预览地址；`SCREENSHOTS` 可指定截图目录。浏览器测试在 390px 和 1440px、中英文下覆盖七个公开页面，核对编译后的 CSS、切换前后同一 DOM 节点的字体、几何与伪元素，检查鼠标/键盘焦点、滚动位置、跨页和刷新持久性。首页与功能页各输出深浅两色截图。下载页的发行接口在测试浏览器中固定返回 503，不访问发行数据。
