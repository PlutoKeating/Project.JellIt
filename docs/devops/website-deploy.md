# 官网部署

目标拓扑（ADR-019）：官网由 Cloudflare Pages 项目 `jellit-web` 托管，接口由同域 Worker `jellit-api` 通过 Worker Route 接管。当前线上仍是 **https://jnify.plutokeating.beer** 的 Worker 静态托管；切流目标是 **https://jellit.plutokeating.beer**，DNS/Route 就绪后按 [`cutover.md`](cutover.md) 切换。切换前不得移除 Worker 的 `[assets]`，否则官网会 404。

## Pages（`jellit-web`）

- 构建：`cd website && npm ci && npm run build:pages`，产物在 `website/dist`。Pages 从域名根路径提供资源；直接打开 `/auth/verify` 时也应请求 `/assets/` 下的 JS 和 CSS。
- SPA 回退：产物没有顶层 `404.html`，由 [Pages 的内置 SPA 回退](https://developers.cloudflare.com/pages/configuration/serving-pages/#single-page-application-spa-rendering) 将 `/auth/verify` 等深链交给前端路由。不要添加 `/* /index.html 200`；Wrangler 会将该规则作为可能的循环忽略。
- 部署：`npm run deploy:pages`（内部执行 `wrangler pages deploy dist --project-name jellit-web`）。首次部署在控制台创建项目并绑定自定义域 `jellit.plutokeating.beer`。
- `/auth/verify` 是 Pages 静态页；不要给 Worker 配这个路由。

## Worker（`jellit-api`）与路由

- 动态路径：`/api/*`、`/v1/*`、`/admin*`、`/health`。
- Worker Route 优先于 Pages 静态资源；`_routes.json` 只约束 Pages Functions，不能代替 Route。
- 当前 `backend/wrangler.toml` 仍有 `[assets] directory = "../website/dist"`，用于切流前的线上官网。切流完成、Pages 域名验证通过后，才移除 `[assets]` 并改由 Route 只接动态路径。
- 域名是 Worker 的自定义域名/Route，在 Cloudflare 上绑定（不写进本地 `wrangler.toml`，避免部署令牌需要区域权限）。

## 发布

- 官网：Pages 部署（上）。切流后 push `website/**` 应触发 Pages 构建；当前仓库仍由 `.github/workflows/deploy-backend.yml` 构建并随 Worker 发布。
- 接口：push `main` 且改动在 `backend/**` 或 `website/**` → `.github/workflows/deploy-backend.yml`，先跑 D1 迁移，再 `wrangler deploy`。
- 本地看合并效果：`cd website && npm run build`，然后 `cd ../backend && npx wrangler dev`，打开 http://localhost:8787（官网）与 http://localhost:8787/health（接口）。Pages 预览可用 `npx wrangler pages dev dist`。

## 历史

Pages 专用的 `website/functions/`、`public/_headers`、`.nojekyll`、`scripts/postbuild.mjs`，以及给 App Link 用的 `.well-known/assetlinks.json` / `apple-app-site-association` 已移除。
