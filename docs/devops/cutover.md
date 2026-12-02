# 域名切流计划（jnify → jellit）

## 当前状态

- **当前线上主机**：`https://jnify.plutokeating.beer`（DNS 与 Worker Route 已可用）。
- **切流目标**：`https://jellit.plutokeating.beer`（尚未解析；切流前不要作为默认地址）。
- 仓库根 `site.json` 是 smoke 与官网共用地址的唯一来源；Flutter 的 `AppConfig.prodBackendBaseUrl` / `publicSiteUrl` 与它保持一致（移动端不能直接读仓库 JSON）。

## 切流时改什么

1. **DNS 与 Cloudflare**：把 `jellit.plutokeating.beer` 绑定到同一个 Worker，并确认 `[assets]`、`run_worker_first` 与 `/api/*` 路由生效；`jnify` 暂时保留为别名。
2. **地址常量与重新部署**：
   - 仓库根 `site.json` 的 `publicSiteUrl` 改为 `https://jellit.plutokeating.beer`；
   - Flutter `frontend/lib/core/config/app_config.dart` 的 `prodBackendBaseUrl` 改为同一地址（`publicSiteUrl` 自动跟随）；
   - 官网测试与 backend smoke 无需改字面量，它们读取上述常量；
   - `site.json` 已列入 `.github/workflows/deploy-backend.yml` 的 `paths`，改它会触发官网重建；若只想手动发布，运行 Actions → Deploy Backend → Run workflow，确认构建产物里是新地址。
3. **Worker 变量**：`ALLOWED_HOSTS` 保持两个域名直到验证完成。`CORS_ORIGINS` 在切流前就保留两个来源（当前线上 jnify + 目标 jellit）；切流验证完成后再只保留 jellit。
4. **文档**：README、ARCHITECTURE、API、QUICK_START、frontend docs 里的“当前线上”改为 jellit，并移除 jnify 别名说明。
5. **验证（不能只看 HTTP 200）**：
   - `npm run smoke:production` 会拉取线上官网 HTML 与同源 script bundle，断言其中真的包含 `site.json` 的当前 `publicSiteUrl`；这一步同时验证官网确实重新部署了；
   - 用浏览器打开 `https://jellit.plutokeating.beer/`，检查页脚官网链接与 App「关于」页的链接都是 jellit；
   - `flutter test`、`website npm test && npm run lint && npm run build`、`git diff --check`。

## 例外

`site.json` 只覆盖**用户可见的站点/API 地址**与 smoke/页脚链接。以下两处是有意不跟随它的固定值，各自在代码与密钥台账中写明：

- 天地图逆地理编码的 Referer：`backend/src/routes/geo.ts`（需与天地图控制台白名单一致）；
- CausallyID 账号删除回调：`backend/src/routes/auth-events.ts` 与平台登记（回调地址由平台侧固定，不是网页链接）。

## 切流完成后

- 从 `ALLOWED_HOSTS`、`CORS_ORIGINS`、Cloudflare Route 与文档中删除 `jnify.plutokeating.beer`。
- 保留 `site.json` 作为唯一地址来源；后续换域名只改它和 Flutter 常量两处（语言运行时限制）。
