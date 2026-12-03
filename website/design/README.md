# JellIt 外观制品 · bee7e7b

来源：[PlutoKeating/PlutoKeating `bee7e7bd17dbdf5f2da674034c3d5265c735d0a2`](https://github.com/PlutoKeating/PlutoKeating/tree/bee7e7bd17dbdf5f2da674034c3d5265c735d0a2/Quetzalcoatl%20design%20system)。`public/design/bee7e7b/` 保留原始 CSS 引用链、光效脚本、字体与 OFL 许可证；`upstream.sha256` 锁定逐文件摘要。官网使用静态暮光，不加载滚动脚本。管理页把同版样式、字体和主题脚本嵌进 HTML，因此不依赖 Pages 或新增 Worker 路由。Flutter 调用从同版色值生成的 Material 语义映射，保留系统字体和平台控件。

从仓库根目录重建，无需上游工作区、网络或 Node 依赖：

```sh
(cd website/public/design/bee7e7b && sha256sum -c ../../../design/upstream.sha256)
python3 website/design/build.py
git diff --exit-code -- backend/src/routes/admin-theme.generated.json frontend/lib/core/theme/palette.g.dart
```

默认深色，晨光为显式选择。网页在渲染前读取同源 `localStorage`，Flutter 用本机 SharedPreferences。设置键 `jellit.theme.v1` 不进账号或服务器。任一展示面可从父版本 `192d530d110bd050f99c2f5c0f456d88b886a224` 重建其旧制品，保留其他面的版本，无需回滚数据库或发行桶。

## 官网排版

官网用随库固定版本的 `.qz-nav`、`.qz-container`、`.qz-display`、`.qz-lead`、`.qz-section` 和 `.qz-rail`。Tailwind reset 在 family 层之前，避免取消标题字号、容器内边距和段间距。单行导航高 80px；桌面根字号 17.5px，≤720px 为 16px；深色首页标题在 390 / 1440px 视口为 48 / 86.4px、字重 500。演示横向两栏，在 ≤900px 堆叠。首页唯一实心主入口通往 `/app`，次链接进入功能说明；导航保留下载入口。

公开页面共享 1320px 导航与页脚容器。导航依次为亮点、下载、语言切换、明暗切换；320px 宽时整组移至品牌下方。页脚的三个英文链接分别指向 `/about`、`/terms` 和 `/privacy`。条款页引用仓库 `LICENSE`，链接到固定版本的 AGPL-3.0 原文。`/app` 使用独立外壳。

## 集中验收（本地，不发布）

```sh
(cd website && npm ci && npm test && npm run lint && npm run build:pages)
(cd backend && npm ci && npm run typecheck && npm test -- test/admin-ui.test.ts)
(cd frontend && flutter pub get && flutter analyze && flutter test)
# 使用已构建的官网及本地 Worker；不连接远端 D1 / R2。
(cd backend && npx wrangler dev --local --var APP_ENV:development)
# 已配置本地测试环境的 Flutter 设备
(cd frontend && flutter run -d "$DEVICE_ID")
```

- 浏览器系统设浅色，在清空偏好的同一 origin 打开 `/`，检查深色首屏；选择晨光，刷新 `/features`、`/download`、`/privacy`、`/auth/verify`、`/admin`；切回深色并重开。试非法值及禁用存储。每个入口保存两色截图；320 px 无页面横向滚动，键盘可见焦点，普通正文 ≥4.5:1，减少动态效果生效。
- 下载使用已有渠道测试夹具或本地测试数据，核对 stable/preview、回退标识、实际文件链接、空/出错/重试。静态 `/auth/verify` 仍显示旧链接提示和下载入口，不交换令牌。管理页同时核验登录前后样式、键盘选择和现有管理操作。
- 在现有 Flutter 客户端登录前或设置页切换外观，重启并改变系统外观；检查 Jennifer 托付、决定与反馈的文字、控件及状态可辨认。只记录已运行的设备。canonical Web App、`/app/auth` 换票、新原生 Android/iOS 客户端均不计入此变更的验收。
