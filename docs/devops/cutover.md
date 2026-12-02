# 域名切流计划（jnify → jellit）

## 当前状态

- **当前线上主机**：`https://jnify.plutokeating.beer`（DNS 与 Worker Route 已可用）。
- **切流目标**：`https://jellit.plutokeating.beer`（尚未解析；切流前不要作为默认地址）。
- 仓库根 `site.json` 是 smoke 与官网共用地址的唯一来源；Flutter 的 `AppConfig.prodBackendBaseUrl` / `publicSiteUrl` 与它保持一致（移动端不能直接读仓库 JSON）。

## 切流时改什么

1. **DNS 与 Cloudflare**：把 `jellit.plutokeating.beer` 绑定到同一个 Worker，并确认 `[assets]`、`run_worker_first` 与 `/api/*` 路由生效；`jnify` 暂时保留为别名。
2. **地址常量**：
   - 仓库根 `site.json` 的 `publicSiteUrl` 改为 `https://jellit.plutokeating.beer`；
   - Flutter `frontend/lib/core/config/app_config.dart` 的 `prodBackendBaseUrl` 改为同一地址（`publicSiteUrl` 自动跟随）；
   - 官网测试与 backend smoke 无需改字面量，它们读取上述常量。
3. **Worker 变量**：`ALLOWED_HOSTS` 保持两个域名直到验证完成；`CORS_ORIGINS` 加入 jellit，切流后只保留 jellit。
4. **文档**：README、ARCHITECTURE、API、QUICK_START、frontend docs 里的“当前线上”改为 jellit，并移除 jnify 别名说明。
5. **验证**：`npm run smoke:production`（默认读 `site.json`）、`flutter test`、`website npm test && npm run lint && npm run build`、`git diff --check`。

## 切流完成后

- 从 `ALLOWED_HOSTS`、Cloudflare Route 与文档中删除 `jnify.plutokeating.beer`。
- 保留 `site.json` 作为唯一地址来源；后续换域名只改它和 Flutter 常量两处（语言运行时限制）。
