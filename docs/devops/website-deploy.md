# 官网部署

正式官网 **https://jellit.plutokeating.beer** 已由 Cloudflare Git Pages `jellit-site` 托管。旧 **https://jnify.plutokeating.beer** 的 Worker 仍服务旧客户端与静态资源，勿移除其 `[assets]`。同源发行接口转给 `jellit-api` 须独立授权；不能从正式域已绑定 Pages 推断 API 已切流。

## Pages（`jellit-site`）

- 构建：`cd website && npm ci && npm run build:pages`，产物在 `website/dist`。Pages 从域名根路径提供资源；直接打开 `/auth/verify` 时也应请求 `/assets/` 下的 JS 和 CSS。
- SPA 回退：产物没有顶层 `404.html`，由 [Pages 的内置 SPA 回退](https://developers.cloudflare.com/pages/configuration/serving-pages/#single-page-application-spa-rendering) 将 `/auth/verify` 等深链交给前端路由。不要添加 `/* /index.html 200`；Wrangler 会将该规则作为可能的循环忽略。
- 部署使用 Git 连接的 `feature/edge`；旧 Direct Upload 项目 `jellit-web` 已删除，不执行旧 `deploy:pages` 脚本。集成提交在 API 与渠道通过验收后再晋升到 Pages 分支，见[上线顺序](official-android.md#同一提交上线的授权顺序)。
- `/auth/verify` 是 Pages 静态页；不要给 Worker 配这个路由。

## Worker（`jellit-api`）与路由

- 动态路径：`/api/*`、`/v1/*`、`/admin*`、`/health`。
- Worker Route 优先于 Pages 静态资源；`_routes.json` 只约束 Pages Functions，不能代替 Route。
- 当前 `backend/wrangler.toml` 仍有 `[assets] directory = "../website/dist"`，用于切流前的线上官网。切流完成、Pages 域名验证通过后，才移除 `[assets]` 并改由 Route 只接动态路径。
- 域名是 Worker 的自定义域名/Route，在 Cloudflare 上绑定（不写进本地 `wrangler.toml`，避免部署令牌需要区域权限）。

## 发布

- 官网：旧 Worker 继续提供既有版本；Pages 单独构建，不随 API 发布。
- 接口：[Workers Builds](jellit-api-builds.md) 使用显式候选配置；不接流、不迁移远端 D1、不挂静态资源。
- 本地看合并效果：`cd website && npm run build`，然后 `cd ../backend && npx wrangler dev`，打开 http://localhost:8787（官网）与 http://localhost:8787/health（接口）。Pages 预览可用 `npx wrangler pages dev dist`。

## 历史

Pages 专用的 `website/functions/`、`public/_headers`、`.nojekyll`、`scripts/postbuild.mjs`，以及给 App Link 用的 `.well-known/assetlinks.json` / `apple-app-site-association` 已移除。
